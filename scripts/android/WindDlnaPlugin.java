package com.niefeng712.windmovie;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.MulticastSocket;
import java.net.Proxy;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "WindDlna")
public class WindDlnaPlugin extends Plugin {
    private final Map<String, DlnaRenderer> devices = new HashMap<>();
    private Network network;

    private Network lan() throws IOException {
        ConnectivityManager cm = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
        Network wired = null;
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            if (c == null || c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return n;
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) wired = n;
        }
        if (wired == null) throw new IOException();
        return wired;
    }

    private Map<String, URL> search(Network net) throws IOException {
        Map<String, URL> locations = new LinkedHashMap<>();
        try (MulticastSocket socket = new MulticastSocket()) {
            net.bindSocket(socket);
            socket.setTimeToLive(2);
            socket.setSoTimeout(250);
            for (String target : new String[]{"device:MediaRenderer:1", "service:AVTransport:1"}) {
                String request = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n"
                    + "MAN: \"ssdp:discover\"\r\nMX: 2\r\nST: urn:schemas-upnp-org:" + target + "\r\n\r\n";
                byte[] data = request.getBytes(StandardCharsets.US_ASCII);
                socket.send(new DatagramPacket(data, data.length, InetAddress.getByName("239.255.255.250"), 1900));
            }
            long until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(2350);
            byte[] data = new byte[4096];
            while (System.nanoTime() < until && locations.size() < 16) {
                DatagramPacket response = new DatagramPacket(data, data.length);
                try { socket.receive(response); } catch (SocketTimeoutException timeout) { continue; }
                try {
                    URL url = DlnaRenderer.location(new String(data, 0, response.getLength(), StandardCharsets.UTF_8),
                        response.getAddress());
                    if (url != null) locations.put(url.toString(), url);
                } catch (Exception ignored) { /* Ignore malformed announcements. */ }
            }
        }
        return locations;
    }

    private static HttpURLConnection open(Network net, URL url) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) net.openConnection(url, Proxy.NO_PROXY);
        conn.setConnectTimeout(1500);
        conn.setReadTimeout(2500);
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        return conn;
    }

    private static DlnaRenderer describe(Network net, URL url) throws Exception {
        HttpURLConnection conn = open(net, url);
        try {
            if (conn.getResponseCode() != 200) return null;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
                while ((n = in.read(buf)) != -1) {
                    if (bytes.size() + n > 262144 || System.nanoTime() > until) return null;
                    bytes.write(buf, 0, n);
                }
                return DlnaRenderer.describe(url, bytes.toString("UTF-8").replaceFirst("^\uFEFF", ""));
            }
        } finally { conn.disconnect(); }
    }

    @PluginMethod
    public void discover(PluginCall call) {
        getBridge().execute(() -> {
            ExecutorService pool = Executors.newFixedThreadPool(4);
            try {
                Network net = lan();
                WifiManager wifi = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                WifiManager.MulticastLock lock = wifi == null ? null : wifi.createMulticastLock("wind-dlna");
                Map<String, URL> locations;
                try {
                    if (lock != null) lock.acquire();
                    locations = search(net);
                } finally {
                    if (lock != null && lock.isHeld()) lock.release();
                }
                ArrayList<Callable<DlnaRenderer>> tasks = new ArrayList<>();
                for (URL location : locations.values()) tasks.add(() -> describe(net, location));
                JSArray list = new JSArray();
                devices.clear();
                network = net;
                for (Future<DlnaRenderer> result : pool.invokeAll(tasks, 4, TimeUnit.SECONDS)) {
                    try {
                        DlnaRenderer d = result.get();
                        if (d == null) continue;
                        String id = d.control.toString();
                        if (devices.containsKey(id)) continue;
                        devices.put(id, d);
                        JSObject item = new JSObject();
                        item.put("id", id);
                        item.put("name", d.name);
                        item.put("host", d.control.getHost());
                        item.put("service", d.service);
                        list.put(item);
                    } catch (Exception ignored) { /* A faulty TV must not hide other renderers. */ }
                }
                JSObject reply = new JSObject();
                reply.put("devices", list);
                call.resolve(reply);
            } catch (Exception error) {
                call.reject("请连接局域网 Wi-Fi，检查网络权限后重试");
            } finally { pool.shutdownNow(); }
        });
    }

    @PluginMethod
    public void command(PluginCall call) {
        getBridge().execute(() -> {
            DlnaRenderer d = devices.get(call.getString("id"));
            String action = call.getString("action"), body = call.getString("body");
            if (d == null || action == null || !action.matches("SetAVTransportURI|Play|Pause|Stop|Seek")
                || body == null || body.length() > 65536) {
                call.reject("请重新搜索投屏设备");
                return;
            }
            try {
                HttpURLConnection conn = open(network, d.control);
                try {
                    conn.setRequestMethod("POST");
                    conn.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"");
                    conn.setRequestProperty("SOAPACTION", "\"" + d.service + "#" + action + "\"");
                    conn.setDoOutput(true);
                    byte[] data = body.getBytes(StandardCharsets.UTF_8);
                    conn.setFixedLengthStreamingMode(data.length);
                    try (OutputStream out = conn.getOutputStream()) { out.write(data); }
                    int status = conn.getResponseCode();
                    JSObject reply = new JSObject();
                    reply.put("status", status);
                    call.resolve(reply);
                } finally { conn.disconnect(); }
            } catch (Exception error) { call.reject("投屏设备连接失败"); }
        });
    }
}
