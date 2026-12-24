// Prevents additional console window on Windows in release builds
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::error::Error;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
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

fn build_client(disable_proxy: bool, timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::limited(6))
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
        .get_or_init(|| build_client(false, 15))
        .as_ref()
        .map_err(|e| e.clone())
}

fn direct_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_client(true, 15))
        .as_ref()
        .map_err(|e| e.clone())
}

fn media_proxy_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_client(false, 25))
        .as_ref()
        .map_err(|e| e.clone())
}

fn media_direct_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_client(true, 25))
        .as_ref()
        .map_err(|e| e.clone())
}

fn origin_referer(target: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(target).ok()?;
    let host = parsed.host_str()?;
    Some(match parsed.port() {
        Some(port) => format!("{}://{host}:{port}/", parsed.scheme()),
        None => format!("{}://{host}/", parsed.scheme()),
    })
}

async fn send_get(client: &reqwest::Client, target: &str) -> Result<String, (bool, String)> {
    let mut req = client
        .get(target)
        .header("Accept", "application/json, text/plain, */*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");

    if let Some(referer) = origin_referer(target) {
        req = req.header("Referer", referer);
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

    // API endpoints (e.g. Cloudflare-fronted MacCMS sites): try system proxy first, then direct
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

// ---------------------------------------------------------------------------
// Local loopback media relay (127.0.0.1:<ephemeral>)
//
// Video CDNs used by MacCMS sites (e.g. feifan / baofeng) often geo-block
// overseas proxy IPs with 403/404, while API domains require the proxy.
// Fetching media through Rust lets us call reqwest with .no_proxy() FIRST so
// China CDNs see the user's real home IP even when a global VPN/proxy is on,
// then automatically fall back to system proxy for overseas streams, with
// Access-Control-Allow-Origin: * on every response.
// ---------------------------------------------------------------------------

fn local_proxy_base_store() -> &'static OnceLock<String> {
    static BASE: OnceLock<String> = OnceLock::new();
    &BASE
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        let is_unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(b as char);
        } else {
            out.push('%');
            let hex = b"0123456789ABCDEF";
            out.push(hex[(b >> 4) as usize] as char);
            out.push(hex[(b & 0x0F) as usize] as char);
        }
    }
    out
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn extract_query_param(query: &str, name: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == name {
                return Some(percent_decode(v));
            }
        }
    }
    None
}

fn rewrite_uri_attrs(line: &str, base_url: &reqwest::Url, proxy_base: &str) -> String {
    let marker = "URI=\"";
    let mut result = String::with_capacity(line.len() + 64);
    let mut rest = line;
    while let Some(pos) = rest.find(marker) {
        let start = pos + marker.len();
        result.push_str(&rest[..start]);
        let after = &rest[start..];
        if let Some(end) = after.find('"') {
            let raw_uri = &after[..end];
            if let Ok(resolved) = base_url.join(raw_uri) {
                let s = resolved.as_str();
                if s.starts_with("http://") || s.starts_with("https://") {
                    result.push_str(proxy_base);
                    result.push_str("/media?url=");
                    result.push_str(&percent_encode(s));
                } else {
                    result.push_str(raw_uri);
                }
            } else {
                result.push_str(raw_uri);
            }
            result.push('"');
            rest = &after[end + 1..];
        } else {
            result.push_str(after);
            return result;
        }
    }
    result.push_str(rest);
    result
}

fn rewrite_m3u8_playlist(body: &str, base_url: &reqwest::Url, proxy_base: &str) -> String {
    let mut out = String::with_capacity(body.len() * 2);
    for raw_line in body.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.contains("URI=\"") {
                out.push_str(&rewrite_uri_attrs(trimmed, base_url, proxy_base));
            } else {
                out.push_str(trimmed);
            }
            out.push('\n');
        } else if let Ok(resolved) = base_url.join(trimmed) {
            let s = resolved.as_str();
            if s.starts_with("http://") || s.starts_with("https://") {
                out.push_str(proxy_base);
                out.push_str("/media?url=");
                out.push_str(&percent_encode(s));
            } else {
                out.push_str(trimmed);
            }
            out.push('\n');
        } else {
            out.push_str(trimmed);
            out.push('\n');
        }
    }
    out
}

struct MediaUpstreamResponse {
    status_code: u16,
    reason: &'static str,
    final_url: reqwest::Url,
    content_type: String,
    content_range: Option<String>,
    body: Vec<u8>,
}

async fn send_media_get(
    client: &reqwest::Client,
    target: &str,
    range_header: Option<&str>,
) -> Result<MediaUpstreamResponse, String> {
    let mut req = client
        .get(target)
        .header("Accept", "*/*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");

    if let Some(referer) = origin_referer(target) {
        req = req.header("Referer", referer);
    }
    if let Some(range) = range_header {
        req = req.header("Range", range);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format_error_chain(&e))?;

    let status = resp.status();
    let final_url = resp.url().clone();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let content_range = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format_error_chain(&e))?;

    Ok(MediaUpstreamResponse {
        status_code: status.as_u16(),
        reason: status.canonical_reason().unwrap_or("OK"),
        final_url,
        content_type,
        content_range,
        body: bytes.to_vec(),
    })
}

fn should_retry_via_proxy(status_code: u16) -> bool {
    matches!(status_code, 403 | 404 | 451 | 502 | 503 | 504)
}

async fn fetch_media_direct_first(
    target: &str,
    range_header: Option<&str>,
) -> Result<MediaUpstreamResponse, String> {
    let direct = media_direct_client()?;
    match send_media_get(direct, target, range_header).await {
        Ok(res) if !should_retry_via_proxy(res.status_code) => Ok(res),
        direct_outcome => {
            // Try system proxy as fallback (for overseas streams blocked directly)
            if let Ok(proxied) = media_proxy_client() {
                if let Ok(proxy_res) = send_media_get(proxied, target, range_header).await {
                    if (200..300).contains(&proxy_res.status_code) || proxy_res.status_code == 206 {
                        return Ok(proxy_res);
                    }
                    if direct_outcome.is_err() {
                        return Ok(proxy_res);
                    }
                }
            }
            direct_outcome
        }
    }
}

fn write_http_response(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &str,
    content_type: &str,
    content_range: Option<&str>,
    body: &[u8],
) {
    let mut header = format!(
        "HTTP/1.1 {status_code} {reason}\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, OPTIONS\r\n\
Access-Control-Allow-Headers: Range, Content-Type\r\n\
Access-Control-Expose-Headers: Content-Length, Content-Range\r\n\
Accept-Ranges: bytes\r\n\
Content-Type: {content_type}\r\n\
Content-Length: {}\r\n",
        body.len()
    );
    if let Some(cr) = content_range {
        header.push_str(&format!("Content-Range: {cr}\r\n"));
    }
    header.push_str("Connection: close\r\n\r\n");

    let _ = stream.write_all(header.as_bytes());
    if !body.is_empty() {
        let _ = stream.write_all(body);
    }
    let _ = stream.flush();
}

fn read_request_head(stream: &mut TcpStream) -> Option<String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 32_768 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    if buf.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn handle_media_connection(mut stream: TcpStream, proxy_base: String) {
    let Some(head) = read_request_head(&mut stream) else {
        return;
    };
    let mut lines = head.split("\r\n");
    let Some(request_line) = lines.next() else {
        return;
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("");

    if method.eq_ignore_ascii_case("OPTIONS") {
        write_http_response(&mut stream, 204, "No Content", "text/plain", None, b"");
        return;
    }

    if !method.eq_ignore_ascii_case("GET") {
        write_http_response(
            &mut stream,
            405,
            "Method Not Allowed",
            "text/plain; charset=utf-8",
            None,
            b"Method not allowed",
        );
        return;
    }

    let (path, query) = raw_path.split_once('?').unwrap_or((raw_path, ""));
    if path != "/media" {
        write_http_response(
            &mut stream,
            404,
            "Not Found",
            "text/plain; charset=utf-8",
            None,
            b"Not found",
        );
        return;
    }

    let Some(target_url) = extract_query_param(query, "url") else {
        write_http_response(
            &mut stream,
            400,
            "Bad Request",
            "text/plain; charset=utf-8",
            None,
            b"Missing url parameter",
        );
        return;
    };

    if !target_url.starts_with("http://") && !target_url.starts_with("https://") {
        write_http_response(
            &mut stream,
            400,
            "Bad Request",
            "text/plain; charset=utf-8",
            None,
            b"Only http/https URLs are supported",
        );
        return;
    }

    let mut range_header: Option<String> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_string());
                break;
            }
        }
    }

    let result = tauri::async_runtime::block_on(fetch_media_direct_first(
        &target_url,
        range_header.as_deref(),
    ));

    match result {
        Ok(res) => {
            let trimmed_text = std::str::from_utf8(&res.body)
                .ok()
                .map(|s| s.trim_start_matches('\u{feff}').trim_start());
            let lower_ct = res.content_type.to_ascii_lowercase();
            let lower_path = res.final_url.path().to_ascii_lowercase();
            let is_m3u8 = (res.status_code == 200 || res.status_code == 206)
                && trimmed_text.map_or(false, |t| {
                    t.starts_with("#EXTM3U")
                        || ((lower_ct.contains("mpegurl") || lower_path.ends_with(".m3u8"))
                            && t.starts_with('#'))
                });

            if is_m3u8 {
                if let Some(text) = trimmed_text {
                    let rewritten = rewrite_m3u8_playlist(text, &res.final_url, &proxy_base);
                    write_http_response(
                        &mut stream,
                        200,
                        "OK",
                        "application/vnd.apple.mpegurl; charset=utf-8",
                        None,
                        rewritten.as_bytes(),
                    );
                    return;
                }
            }

            write_http_response(
                &mut stream,
                res.status_code,
                res.reason,
                &res.content_type,
                res.content_range.as_deref(),
                &res.body,
            );
        }
        Err(err) => {
            let msg = format!("Media relay error: {err}");
            write_http_response(
                &mut stream,
                502,
                "Bad Gateway",
                "text/plain; charset=utf-8",
                None,
                msg.as_bytes(),
            );
        }
    }
}

fn start_local_media_proxy() {
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(_) => return,
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(_) => return,
    };
    let base = format!("http://127.0.0.1:{port}");
    let _ = local_proxy_base_store().set(base.clone());

    std::thread::spawn(move || {
        for incoming in listener.incoming() {
            if let Ok(stream) = incoming {
                let base_clone = base.clone();
                std::thread::spawn(move || {
                    handle_media_connection(stream, base_clone);
                });
            }
        }
    });
}

#[tauri::command]
fn get_local_media_proxy_base() -> Result<String, String> {
    local_proxy_base_store()
        .get()
        .cloned()
        .ok_or_else(|| "本地媒体中转服务未启动".to_string())
}

// ---------------------------------------------------------------------------
// In-app updater helpers (GitHub Releases only)
// ---------------------------------------------------------------------------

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

    let primary = build_client(false, 180)?;
    let bytes = match download_bytes(&primary, target).await {
        Ok(data) => data,
        Err((can_retry_direct, first_err)) => {
            if !can_retry_direct {
                return Err(first_err);
            }
            let fallback = build_client(true, 180)?;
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
    start_local_media_proxy();
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            native_fetch_text,
            get_local_media_proxy_base,
            download_and_open_installer,
            open_external_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running wind-movie desktop app");
}
