package com.niefeng712.windmovie;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(name = "WindExport")
public class WindExportPlugin extends Plugin {
    @PluginMethod
    public void save(PluginCall call) {
        String kind = call.getString("kind");
        if (!("sources".equals(kind) || "backup".equals(kind)) || call.getString("content") == null) {
            call.reject("无效的导出请求");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, "wind-movie-" + kind + ".json");
        try {
            startActivityForResult(call, intent, "documentChosen");
        } catch (RuntimeException error) {
            call.reject("无法打开文件选择器");
        }
    }

    @ActivityCallback
    private void documentChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject response = new JSObject();
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            response.put("cancelled", true);
            call.resolve(response);
            return;
        }
        Uri uri = result.getData() == null ? null : result.getData().getData();
        if (result.getResultCode() != Activity.RESULT_OK || uri == null || !"content".equals(uri.getScheme())) {
            call.reject("无效的保存位置");
            return;
        }
        getBridge().execute(() -> {
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                if (out == null) throw new java.io.IOException();
                out.write(call.getString("content").getBytes(StandardCharsets.UTF_8));
            } catch (Exception error) {
                call.reject("写入文件失败");
                return;
            }
            response.put("cancelled", false);
            call.resolve(response);
        });
    }
}
