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

fn validate_github_release_url(raw: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw.trim()).map_err(|_| "无效的更新链接".to_string())?;
    if parsed.scheme() != "https" {
        return Err("更新链接必须使用 https:// 协议".to_string());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host != "github.com" || !parsed.path().starts_with("/niefeng712/wind-movie/releases/") {
        return Err("仅允许打开或下载 wind-movie 官方 GitHub Release 资源".to_string());
    }
    Ok(parsed)
}

fn sanitize_installer_name(url: &reqwest::Url) -> Result<String, String> {
    let raw = url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .unwrap_or("");
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if cleaned.is_empty() || (!cleaned.ends_with(".exe") && !cleaned.ends_with(".dmg")) {
        return Err("仅支持直接下载 .exe 或 .dmg 安装包".to_string());
    }
    Ok(cleaned)
}

fn build_download_client(disable_proxy: bool) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::limited(10))
        .user_agent(BROWSER_UA);

    if disable_proxy {
        builder = builder.no_proxy();
    }

    builder
        .build()
        .map_err(|e| format!("初始化下载客户端失败: {}", format_error_chain(&e)))
}

async fn download_bytes(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, (bool, String)> {
    let resp = client
        .get(url)
        .header("Accept", "application/octet-stream, */*")
        .send()
        .await
        .map_err(|e| (true, format_error_chain(&e)))?;

    let status = resp.status();
    if !status.is_success() {
        let retryable = matches!(status.as_u16(), 502 | 504);
        return Err((retryable, format!("HTTP {status}")));
    }

    let data = resp
        .bytes()
        .await
        .map_err(|e| (false, format!("读取安装包失败: {}", format_error_chain(&e))))?;
    Ok(data.to_vec())
}

#[tauri::command]
async fn download_and_open_installer(url: String) -> Result<String, String> {
    let parsed = validate_github_release_url(&url)?;
    let filename = sanitize_installer_name(&parsed)?;
    let target = parsed.as_str();

    let primary = build_download_client(false)?;
    let bytes = match download_bytes(&primary, target).await {
        Ok(data) => data,
        Err((can_retry_direct, first_err)) => {
            if !can_retry_direct {
                return Err(first_err);
            }
            let fallback = build_download_client(true)?;
            download_bytes(&fallback, target)
                .await
                .map_err(|(_, direct_err)| {
                    format!("代理下载失败({first_err})；直连下载也失败({direct_err})")
                })?
        }
    };

    let dest = std::env::temp_dir().join(&filename);
    std::fs::write(&dest, &bytes).map_err(|e| format!("写入安装包失败: {e}"))?;

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(&dest)
            .spawn()
            .map_err(|e| format!("启动安装程序失败: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dest)
            .spawn()
            .map_err(|e| format!("打开安装包失败: {e}"))?;
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        return Err("当前桌面平台暂不支持自动启动安装程序".to_string());
    }

    Ok(dest.display().to_string())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let parsed = validate_github_release_url(&url)?;

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", parsed.as_str()])
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(parsed.as_str())
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {e}"))?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Err("当前系统暂不支持直接打开外部链接".to_string())
    }
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            native_fetch_text,
            download_and_open_installer,
            open_external_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running wind-movie desktop app");
}
