// Prevents additional console window on Windows in release builds
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::error::Error;
use std::sync::OnceLock;
use std::time::Duration;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

fn format_error_chain(err: &(dyn Error + 'static)) -> String {
    let mut parts = vec![err.to_string()];
    let mut source = err.source();
    while let Some(s) = source {
        let msg = s.to_string();
        if !msg.is_empty() && !parts.contains(&msg) {
            parts.push(msg);
        }
        source = s.source();
    }
    parts.join(" -> ")
}

fn build_client(disable_proxy: bool) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(BROWSER_UA);

    if disable_proxy {
        builder = builder.no_proxy();
    }

    builder
        .build()
        .map_err(|e| format!("初始化请求客户端失败: {}", format_error_chain(&e)))
}

fn proxy_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_client(false))
        .as_ref()
        .map_err(|e| e.clone())
}

fn direct_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_client(true))
        .as_ref()
        .map_err(|e| e.clone())
}

async fn send_get(client: &reqwest::Client, target: &str) -> Result<String, (bool, String)> {
    let mut req = client
        .get(target)
        .header("Accept", "application/json, text/plain, */*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");

    if let Ok(parsed) = reqwest::Url::parse(target) {
        if let Some(host) = parsed.host_str() {
            let referer = match parsed.port() {
                Some(port) => format!("{}://{host}:{port}/", parsed.scheme()),
                None => format!("{}://{host}/", parsed.scheme()),
            };
            req = req.header("Referer", referer);
        }
    }

    let resp = req
        .send()
        .await
        .map_err(|e| (true, format_error_chain(&e)))?;

    let status = resp.status();
    if !status.is_success() {
        let retryable_proxy_status = matches!(status.as_u16(), 502 | 504);
        return Err((retryable_proxy_status, format!("HTTP {status}")));
    }

    resp.text()
        .await
        .map_err(|e| (false, format!("读取响应内容失败: {}", format_error_chain(&e))))
}

#[tauri::command]
async fn native_fetch_text(url: String) -> Result<String, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("仅支持 http 或 https 协议".to_string());
    }

    let primary = proxy_client()?;
    match send_get(primary, trimmed).await {
        Ok(text) => Ok(text),
        Err((can_retry_direct, first_err)) => {
            if !can_retry_direct {
                return Err(first_err);
            }
            let fallback = direct_client()?;
            match send_get(fallback, trimmed).await {
                Ok(text) => Ok(text),
                Err((_, direct_err)) => {
                    if first_err == direct_err {
                        Err(format!("请求失败: {first_err}"))
                    } else {
                        Err(format!("代理请求失败({first_err})；直连重试也失败({direct_err})"))
                    }
                }
            }
        }
    }
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![native_fetch_text])
        .run(tauri::generate_context!())
        .expect("error while running wind-movie desktop app");
}
