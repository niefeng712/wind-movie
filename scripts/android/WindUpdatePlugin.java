package com.niefeng712.windmovie;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.HttpsURLConnection;

@CapacitorPlugin(name = "WindUpdate")
public class WindUpdatePlugin extends Plugin {
    private final AtomicBoolean busy = new AtomicBoolean();
    private File apk() { return new File(getContext().getCacheDir(), "wind-update.apk"); }

    @PluginMethod
    public void install(PluginCall call) {
        String version = call.getString("version", "");
        String sha = call.getString("sha256", "");
        if (!version.matches("[0-9]{1,4}\\.[0-9]{1,3}\\.[0-9]{1,3}") || !sha.matches("[a-f0-9]{64}")) {
            call.reject("更新信息不完整，请重新检查更新。");
            return;
        }
        if (!busy.compareAndSet(false, true)) { call.reject("正在处理更新。"); return; }
        if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
            try {
                getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getContext().getPackageName())));
            } catch (RuntimeException ignored) { /* Some TV devices require opening Settings manually. */ }
            fail(call, "请在系统设置允许本应用安装更新，返回后重新点击安装。");
            return;
        }
        new Thread(() -> {
            try {
                download(version, sha);
                PackageManager manager = getContext().getPackageManager();
                PackageInfo current = manager.getPackageInfo(getContext().getPackageName(), PackageManager.GET_SIGNATURES);
                PackageInfo next = manager.getPackageArchiveInfo(apk().getAbsolutePath(), PackageManager.GET_SIGNATURES);
                if (next == null || !current.packageName.equals(next.packageName) || !version.equals(next.versionName)
                        || next.versionCode <= current.versionCode || current.signatures == null || current.signatures.length == 0
                        || !Arrays.equals(current.signatures, next.signatures)) {
                    fail(call, "APK 包名、版本或签名不符，已停止安装。请保留旧版。");
                    return;
                }
                getActivity().runOnUiThread(() -> {
                    try {
                        Uri uri = FileProvider.getUriForFile(getContext(), current.packageName + ".fileprovider", apk());
                        Intent intent = new Intent(Intent.ACTION_INSTALL_PACKAGE, uri)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            .putExtra(Intent.EXTRA_RETURN_RESULT, true);
                        startActivityForResult(call, intent, "installed");
                    } catch (RuntimeException error) { fail(call, "无法打开系统安装界面。"); }
                });
            } catch (Exception ex) { fail(call, "更新下载或校验失败，请检查网络后重试。"); }
        }, "wind-update").start();
    }

    private void download(String version, String sha) throws Exception {
        URL url = new URL("https://github.com/niefeng712/wind-movie/releases/download/v" + version
            + "/wind-movie-v" + version + "-android.apk");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (int hop = 0; hop < 5; hop++) {
            if (!"https".equals(url.getProtocol()) || url.getUserInfo() != null ||
                    !("github.com".equals(url.getHost()) || url.getHost().endsWith(".githubusercontent.com"))) throw new IOException();
            HttpsURLConnection http = (HttpsURLConnection)url.openConnection();
            try {
                http.setInstanceFollowRedirects(false);
                http.setConnectTimeout(15000);
                http.setReadTimeout(30000);
                http.setRequestProperty("Accept-Encoding", "identity");
                int status = http.getResponseCode();
                if (status >= 300 && status < 400) {
                    url = new URL(url, http.getHeaderField("Location"));
                    continue;
                }
                if (status != 200) throw new IOException();
                try (InputStream in = http.getInputStream(); FileOutputStream out = new FileOutputStream(apk())) {
                    byte[] buf = new byte[65536];
                    int total = 0;
                    for (int n; (n = in.read(buf)) != -1;) {
                        if ((total += n) > 200 * 1024 * 1024) throw new IOException();
                        digest.update(buf, 0, n);
                        out.write(buf, 0, n);
                    }
                }
                StringBuilder actual = new StringBuilder();
                for (byte b : digest.digest()) actual.append(String.format("%02x", b & 255));
                if (!sha.contentEquals(actual)) throw new IOException();
                return;
            } finally { http.disconnect(); }
        }
        throw new IOException();
    }

    private void fail(PluginCall call, String message) {
        apk().delete();
        busy.set(false);
        call.reject(message);
    }

    @ActivityCallback
    private void installed(PluginCall call, ActivityResult result) {
        apk().delete();
        busy.set(false);
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_OK) call.resolve();
        else call.reject("系统安装已取消或未完成，请重试。");
    }
}
