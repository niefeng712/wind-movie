package com.niefeng712.windmovie;

import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.util.concurrent.*;

/** Bounded direct GET for feed text and HLS only. Never buffer a whole movie. */
@CapacitorPlugin(name = "WindTransport")
public class WindTransportPlugin extends Plugin {
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(4, 4, 15, TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(24));
    private final ConcurrentHashMap<String, Transfer> active = new ConcurrentHashMap<>();

    private static final class Transfer {
        volatile HttpURLConnection connection;
        volatile boolean cancelled;
        void stop() {
            cancelled = true;
            HttpURLConnection current = connection;
            if (current != null) current.disconnect();
        }
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        Transfer transfer = active.get(call.getString("id", ""));
        if (transfer != null) transfer.stop();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        workers.shutdownNow();
        for (Transfer transfer : active.values()) transfer.stop();
        active.clear();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void get(PluginCall call) {
        String id = call.getString("id", "");
        Transfer transfer = new Transfer();
        if (id.isEmpty() || active.putIfAbsent(id, transfer) != null) {
            call.reject("重复请求");
            return;
        }
        try {
            workers.execute(() -> {
                try { call.resolve(read(call, transfer)); }
                catch (Exception error) { call.reject(transfer.cancelled ? "请求已取消" : "直连请求失败"); }
                finally { active.remove(id, transfer); }
            });
        } catch (RejectedExecutionException busy) {
            active.remove(id, transfer);
            call.reject("直连请求繁忙");
        }
    }

    private JSObject read(PluginCall call, Transfer transfer) throws IOException {
        URL url = new URL(call.getString("url", ""));
        boolean binary = call.getBoolean("binary", false);
        String range = call.getString("range", "");
        int limit = (binary ? 12 : 4) * 1024 * 1024;
        if (!range.isEmpty() && !range.matches("bytes=[0-9]+-[0-9]+")) throw new IOException();
        for (int hop = 0; hop < 6; hop++) {
            if (transfer.cancelled || url.getUserInfo() != null || url.getHost().isEmpty()
                    || !("http".equals(url.getProtocol()) || "https".equals(url.getProtocol()))) throw new IOException();
            HttpURLConnection http = (HttpURLConnection)url.openConnection(Proxy.NO_PROXY);
            transfer.connection = http;
            try {
                if (transfer.cancelled) throw new IOException();
                http.setInstanceFollowRedirects(false);
                http.setUseCaches(false);
                http.setConnectTimeout(5000);
                http.setReadTimeout(8000);
                http.setRequestProperty("Accept-Encoding", "identity");
                if (!range.isEmpty()) http.setRequestProperty("Range", range);
                int status = http.getResponseCode();
                if (status >= 300 && status < 400) {
                    URL next = new URL(url, http.getHeaderField("Location"));
                    if ("https".equals(url.getProtocol()) && !"https".equals(next.getProtocol())) throw new IOException();
                    url = next;
                    continue;
                }
                JSObject result = new JSObject();
                result.put("status", status);
                result.put("url", url.toString());
                if (status != 200 && status != 206) return result;
                if ((!range.isEmpty() && status != 206) || http.getContentLength() > limit) throw new IOException();
                try (InputStream in = http.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[32768];
                    for (int count; (count = in.read(buf)) >= 0;) {
                        if (transfer.cancelled || bytes.size() + count > limit) throw new IOException();
                        bytes.write(buf, 0, count);
                    }
                    if (http.getContentLength() >= 0 && bytes.size() != http.getContentLength()) throw new IOException();
                    result.put("data", binary ? Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP) : bytes.toString("UTF-8"));
                    return result;
                }
            } finally { http.disconnect(); }
        }
        throw new IOException();
    }
}
