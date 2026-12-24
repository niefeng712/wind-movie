// Prevents additional console window on Windows in release builds
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::time::Duration;

#[tauri::command]
async fn native_fetch_text(url: String) -> Result<String, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("仅支持 http 或 https 协议".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
        .map_err(|e| format!("初始化请求客户端失败: {e}"))?;

    let mut req = client
        .get(trimmed)
        .header("Accept", "application/json, text/plain, */*");

    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        if let Some(origin) = parsed.host_str() {
            let referer = format!("{}://{}/", parsed.scheme(), origin);
            req = req.header("Referer", referer);
        }
    }

    let resp = req.send().await.map_err(|e| format!("请求失败: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }

    resp.text()
        .await
        .map_err(|e| format!("读取响应内容失败: {e}"))
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![native_fetch_text])
        .run(tauri::generate_context!())
        .expect("error while running wind-movie desktop app");
}
