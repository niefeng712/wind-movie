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

fn build_client_with_options(
    disable_proxy: bool,
    timeout_secs: u64,
    connect_secs: u64,
    native_tls: bool,
    http1_only: bool,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(connect_secs))
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::limited(6))
        .user_agent(BROWSER_UA);

    if disable_proxy {
        builder = builder.no_proxy();
    }
    if native_tls {
        builder = builder.use_native_tls();
    } else {
        builder = builder.use_rustls_tls();
    }
    if http1_only {
        builder = builder.http1_only();
    }

    builder
        .build()
        .map_err(|e| format!("初始化请求客户端失败: {}", format_error_chain(&e)))
}

fn build_client(disable_proxy: bool, timeout_secs: u64) -> Result<reqwest::Client, String> {
    build_client_with_options(disable_proxy, timeout_secs, 8, false, false)
}

fn proxy_client(refresh: bool) -> Result<reqwest::Client, String> {
    // Re-read Windows/macOS system proxy settings periodically (and immediately on retry)
    // so toggling a proxy ON/OFF while the app is open takes effect without restarting.
    static CLIENT: std::sync::Mutex<Option<(std::time::Instant, reqwest::Client)>> =
        std::sync::Mutex::new(None);
    let mut slot = CLIENT.lock().map_err(|_| "请求客户端不可用".to_string())?;
    if !refresh {
        if let Some((created_at, client)) = slot.as_ref() {
            if created_at.elapsed() < Duration::from_secs(3) {
                return Ok(client.clone());
            }
        }
    }
    let client = build_client_with_options(false, 9, 5, false, false)?;
    *slot = Some((std::time::Instant::now(), client.clone()));
    Ok(client)
}

fn direct_client() -> Result<reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| build_client_with_options(true, 9, 5, false, false))
        .clone()
}

fn media_proxy_client(refresh: bool) -> Result<reqwest::Client, String> {
    // Re-read system proxy settings on a short TTL (and immediately on retry)
    // so toggling proxy ON/OFF takes effect during playback without restarting.
    static CLIENT: std::sync::Mutex<Option<(std::time::Instant, reqwest::Client)>> =
        std::sync::Mutex::new(None);
    let mut slot = CLIENT.lock().map_err(|_| "媒体客户端不可用".to_string())?;
    if !refresh {
        if let Some((created_at, client)) = slot.as_ref() {
            if created_at.elapsed() < Duration::from_secs(3) {
                return Ok(client.clone());
            }
        }
    }
    let client = build_client(false, 25)?;
    *slot = Some((std::time::Instant::now(), client.clone()));
    Ok(client)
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

fn format_reqwest_error(err: &reqwest::Error) -> String {
    let clean = err.to_string();
    // Strip URL query strings if present in error text
    let summary = if err.is_timeout() {
        "超时".to_string()
    } else if err.is_connect() {
        let lower = clean.to_ascii_lowercase();
        if lower.contains("dns") || lower.contains("failed to lookup") || lower.contains("no such host") {
            "DNS解析失败".to_string()
        } else if lower.contains("certificate") || lower.contains("tls") || lower.contains("ssl") || lower.contains("handshake") {
            "TLS握手/证书失败".to_string()
        } else if lower.contains("refused") {
            "连接被拒绝".to_string()
        } else if lower.contains("reset") {
            "连接被重置".to_string()
        } else {
            "网络连接失败".to_string()
        }
    } else {
        let lower = clean.to_ascii_lowercase();
        if lower.contains("certificate") || lower.contains("tls") || lower.contains("ssl") || lower.contains("handshake") {
            "TLS握手/证书失败".to_string()
        } else if lower.contains("decode") || lower.contains("decompress") {
            "响应解压失败".to_string()
        } else if lower.contains("redirect") {
            "重定向过多".to_string()
        } else {
            let short = clean.split(" for url ").next().unwrap_or(&clean).trim();
            short.chars().take(60).collect()
        }
    };
    summary
}

fn is_retryable_status(code: u16) -> bool {
    matches!(code, 403 | 404 | 408 | 429 | 500 | 502 | 503 | 504 | 520..=526)
}

async fn send_get(
    client: &reqwest::Client,
    target: &str,
    send_referer: bool,
) -> Result<String, (bool, String)> {
    let mut req = client
        .get(target)
        .header("Accept", "application/json, text/plain, */*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");

    if send_referer {
        if let Some(referer) = origin_referer(target) {
            req = req.header("Referer", referer);
        }
    }

    let resp = req
        .send()
        .await
        .map_err(|e| (true, format_reqwest_error(&e)))?;

    let status = resp.status();
    if !status.is_success() {
        return Err((
            is_retryable_status(status.as_u16()),
            format!("HTTP {}", status.as_u16()),
        ));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| (true, format!("读取响应失败({})", format_reqwest_error(&e))))?;
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if trimmed.is_empty() {
        return Err((true, "返回空内容".to_string()));
    }
    if trimmed.starts_with('<') {
        return Err((true, "返回了网页HTML(可能被拦截或接口有误)".to_string()));
    }
    Ok(text)
}

#[tauri::command]
async fn native_fetch_text(url: String) -> Result<String, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("仅支持 http 或 https 协议".to_string());
    }

    let deadline = std::time::Instant::now() + Duration::from_secs(24);
    let mut attempts: Vec<String> = Vec::with_capacity(4);
    let mut last_http: Option<String> = None;

    // 1. Fresh system proxy + rustls + HTTP/2
    if let Ok(client) = proxy_client(false) {
        match send_get(&client, trimmed, true).await {
            Ok(text) => return Ok(text),
            Err((retryable, err)) => {
                if err.starts_with("HTTP ") {
                    last_http = Some(err.clone());
                }
                attempts.push(format!("代理:{err}"));
                if !retryable {
                    return Err(attempts.join("；"));
                }
            }
        }
    }

    // 2. Direct (.no_proxy()) + rustls + HTTP/2
    if std::time::Instant::now() < deadline {
        if let Ok(client) = direct_client() {
            match send_get(&client, trimmed, true).await {
                Ok(text) => return Ok(text),
                Err((retryable, err)) => {
                    if err.starts_with("HTTP ") {
                        last_http = Some(err.clone());
                    }
                    attempts.push(format!("直连:{err}"));
                    if !retryable {
                        return Err(attempts.join("；"));
                    }
                }
            }
        }
    }

    // 3. Fresh system proxy + OS native TLS (Windows Schannel / macOS SecureTransport) + HTTP/1.1 + no Referer
    let remain = deadline.saturating_duration_since(std::time::Instant::now());
    if remain > Duration::from_secs(2) {
        let secs = remain.as_secs().clamp(3, 7);
        if let Ok(client) = build_client_with_options(false, secs, secs.min(4), true, true) {
            match send_get(&client, trimmed, false).await {
                Ok(text) => return Ok(text),
                Err((_, err)) => {
                    if err.starts_with("HTTP ") {
                        last_http = Some(err.clone());
                    }
                    attempts.push(format!("系统TLS代理:{err}"));
                }
            }
        }
    }

    // 4. Direct + OS native TLS + HTTP/1.1 + no Referer
    let remain = deadline.saturating_duration_since(std::time::Instant::now());
    if remain > Duration::from_secs(2) {
        let secs = remain.as_secs().clamp(3, 7);
        if let Ok(client) = build_client_with_options(true, secs, secs.min(4), true, true) {
            match send_get(&client, trimmed, false).await {
                Ok(text) => return Ok(text),
                Err((_, err)) => {
                    if err.starts_with("HTTP ") {
                        last_http = Some(err.clone());
                    }
                    attempts.push(format!("系统TLS直连:{err}"));
                }
            }
        }
    }

    if attempts.is_empty() {
        return Err("请求客户端初始化失败".to_string());
    }
    let detail = attempts.join("；");
    if let Some(http) = last_http {
        if attempts.iter().all(|a| a.contains(&http)) {
            return Err(http);
        }
    }
    Err(detail)
}

// ---------------------------------------------------------------------------
// Local loopback media relay (127.0.0.1:<ephemeral>)
//
// 源接口和 HLS 共用系统网络优先策略。应用层代理设置不能覆盖系统 TUN 路由。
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

fn rewrite_uri_attrs(line: &str, base_url: &reqwest::Url, prefix: &str) -> String {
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
                    result.push_str(prefix);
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

fn rewrite_m3u8_playlist(body: &str, base_url: &reqwest::Url, prefix: &str) -> String {
    let mut out = String::with_capacity(body.len() * 2);
    for raw_line in body.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.contains("URI=\"") {
                out.push_str(&rewrite_uri_attrs(trimmed, base_url, prefix));
            } else {
                out.push_str(trimmed);
            }
            out.push('\n');
        } else if let Ok(resolved) = base_url.join(trimmed) {
            let s = resolved.as_str();
            if s.starts_with("http://") || s.starts_with("https://") {
                out.push_str(prefix);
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
    auto_playlist: bool,
) -> Result<MediaUpstreamResponse, String> {
    let mut req = client
        .get(target)
        .header("Accept", "*/*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");

    // Reserve time for fallback attempts inside the player's deadline.
    if auto_playlist {
        req = req.timeout(Duration::from_secs(8));
    } else {
        req = req.timeout(Duration::from_secs(12));
    }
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

#[cfg(test)]
mod media_tests {
    use super::*;
    #[test]
    fn auto_playlists_and_segments_retry_retryable_http_errors() {
        assert!(retry_media_status(403, true));
        assert!(retry_media_status(404, true));
        assert!(retry_media_status(429, true));
        assert!(retry_media_status(503, true));
        assert!(retry_media_status(522, true));
        for status in [200, 206, 401, 410] {
            assert!(!retry_media_status(status, true));
        }
        assert!(!retry_media_status(404, false));
        assert!(!valid_playlist(200, b"<html>not a playlist</html>"));
        assert!(!valid_playlist(404, b"#EXTM3U\n"));
        assert!(valid_playlist(200, b"#EXTM3U\n#EXTINF:1,\na.ts"));
        assert!(!valid_segment(200, b"<html>error</html>"));
        assert!(valid_segment(200, b"TSDATA"));
        assert!(valid_segment(206, b"PARTIAL"));
    }

    #[test]
    fn chosen_route_propagates_to_children_without_changing_their_queries() {
        let base = reqwest::Url::parse("https://demo.invalid/v/main.m3u8").unwrap();
        for route in [MediaRoute::Default, MediaRoute::System, MediaRoute::Direct] {
            let prefix = route.child_prefix("http://127.0.0.1:12345");
            let list = rewrite_m3u8_playlist(
                "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\nsub.m3u8\nseg.ts?k=x%2By&route=foo",
                &base, &prefix,
            );
            assert_eq!(list.matches(&prefix).count(), 3);
            let query = list.lines().last().unwrap().split_once('?').unwrap().1;
            assert_eq!(MediaRoute::from_query(query), route);
            assert_eq!(extract_query_param(query, "url").as_deref(), Some("https://demo.invalid/v/seg.ts?k=x%2By&route=foo"));
        }
    }

    #[test]
    fn playlist_fallback_selects_a_working_route_or_preserves_the_first_error() {
        use MediaRoute::*;
        let hls = b"#EXTM3U\n#EXTINF:1,\nseg.ts\n".as_slice();
        let seg = b"TSSEGMENTBYTES".as_slice();
        let html = b"<html>error</html>".as_slice();
        for (route, playlist, status, fallback, expected, calls) in [
            (Auto, true, 200, None, (200, System), vec![false]),
            (Auto, true, 404, Some((200, hls)), (200, Direct), vec![false, true]),
            (Direct, true, 403, Some((200, hls)), (200, System), vec![true, false]),
            (System, true, 404, Some((200, html)), (404, System), vec![false, true]),
            (Auto, true, 403, Some((404, html)), (403, System), vec![false, true]),
            (Auto, true, 404, None, (404, System), vec![false, true]),
            (System, false, 404, Some((200, seg)), (200, Direct), vec![false, true]),
            (System, false, 403, Some((200, html)), (403, System), vec![false, true]),
            (Direct, false, 206, None, (206, Direct), vec![true]),
            (Default, true, 404, None, (404, Default), vec![false]),
            (Default, true, 502, Some((200, hls)), (200, Default), vec![false, true]),
        ] {
            let mut seen = Vec::new();
            let get = |direct| {
                seen.push(direct);
                let reply = if seen.len() == 1 {
                    let ok_body = if playlist { hls } else { seg };
                    Some((status, if matches!(status, 200 | 206) { ok_body } else { html }))
                } else {
                    fallback
                };
                std::future::ready(reply.map(|(status_code, body)| MediaUpstreamResponse {
                    status_code,
                    reason: "test",
                    final_url: reqwest::Url::parse("https://demo.invalid/index.m3u8").unwrap(),
                    content_type: String::new(),
                    content_range: None,
                    body: body.to_vec(),
                }).ok_or_else(|| "offline".to_string()))
            };
            let (res, selected) = tauri::async_runtime::block_on(
                fetch_with_fallback(route, playlist, get),
            ).unwrap();
            assert_eq!((res.status_code, selected), expected);
            assert_eq!(seen, calls);
        }
    }

    #[test]
    fn relative_playlists_and_segments_keep_signed_query() {
        let base = reqwest::Url::parse("https://example.org/a/main.m3u8").unwrap();
        let local = "http://127.0.0.1:12345/media?url=";
        for (line, expected) in [("sub/list.m3u8", "https://example.org/a/sub/list.m3u8"),
            ("../seg.ts?k=x%2By&v=1", "https://example.org/seg.ts?k=x%2By&v=1")] {
            let text = rewrite_m3u8_playlist(line, &base, local);
            let (_, query) = text.trim().split_once('?').unwrap();
            assert_eq!(extract_query_param(query, "url").as_deref(), Some(expected));
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MediaRoute {
    Default,
    Auto,
    System,
    Direct,
}

impl MediaRoute {
    fn from_query(query: &str) -> Self {
        match extract_query_param(query, "route").as_deref() {
            Some("auto") => Self::Auto,
            Some("system") => Self::System,
            Some("direct") => Self::Direct,
            _ => Self::Default,
        }
    }

    fn child_prefix(self, base: &str) -> String {
        let hint = match self {
            Self::Default => "",
            Self::Direct => "route=direct&",
            Self::Auto | Self::System => "route=system&",
        };
        format!("{base}/media?{hint}url=")
    }
}

fn retry_media_status(status: u16, auto: bool) -> bool {
    auto && is_retryable_status(status)
}

fn valid_playlist(status: u16, body: &[u8]) -> bool {
    matches!(status, 200 | 206) && std::str::from_utf8(body).ok().is_some_and(|text| {
        text.trim_start_matches('\u{feff}').trim_start().lines().next() == Some("#EXTM3U")
    })
}

fn valid_segment(status: u16, body: &[u8]) -> bool {
    if !matches!(status, 200 | 206) || body.is_empty() {
        return false;
    }
    if let Ok(text) = std::str::from_utf8(&body[..body.len().min(64)]) {
        if text.trim_start_matches('\u{feff}').trim_start().starts_with('<') {
            return false;
        }
    }
    true
}

// A route hint belongs to one playlist tree, never to a global host cache.
async fn fetch_with_fallback<F>(
    route: MediaRoute,
    playlist: bool,
    mut get: impl FnMut(bool) -> F,
) -> Result<(MediaUpstreamResponse, MediaRoute), String>
where
    F: std::future::Future<Output = Result<MediaUpstreamResponse, String>>,
{
    let auto = route != MediaRoute::Default;
    let direct = route == MediaRoute::Direct;
    let preferred = if direct { MediaRoute::Direct } else { MediaRoute::System };
    let other = if direct { MediaRoute::System } else { MediaRoute::Direct };
    match get(direct).await {
        Ok(first) if retry_media_status(first.status_code, auto) => {
            // Never replace a meaningful HTTP error with a gateway error or an HTML page.
            match get(!direct).await {
                Ok(next)
                    if if playlist {
                        valid_playlist(next.status_code, &next.body)
                    } else {
                        valid_segment(next.status_code, &next.body)
                    } =>
                {
                    Ok((next, other))
                }
                _ => Ok((first, preferred)),
            }
        }
        Ok(first) if !matches!(first.status_code, 502 | 504) => {
            Ok((first, if auto { preferred } else { MediaRoute::Default }))
        }
        _ => get(!direct).await.map(|res| (res, if auto { other } else { MediaRoute::Default })),
    }
}

async fn fetch_media(
    target: &str,
    range_header: Option<&str>,
    route: MediaRoute,
) -> Result<(MediaUpstreamResponse, MediaRoute), String> {
    let playlist = route == MediaRoute::Auto || target.split(['?', '#']).next()
        .is_some_and(|path| path.to_ascii_lowercase().ends_with(".m3u8"));
    let auto_playlist = route != MediaRoute::Default && playlist;
    let mut attempt: u8 = 0;
    fetch_with_fallback(route, playlist, |direct| {
        let refresh = attempt > 0;
        attempt = attempt.saturating_add(1);
        async move {
            let client = if direct {
                media_direct_client()?.clone()
            } else {
                media_proxy_client(refresh)?
            };
            send_media_get(&client, target, range_header, auto_playlist).await
        }
    }).await
}

fn write_http_response(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &str,
    content_type: &str,
    content_range: Option<&str>,
    body: &[u8],
) {
    write_marked_response(stream, status_code, reason, content_type, content_range, body, "local");
}

fn write_marked_response(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &str,
    content_type: &str,
    content_range: Option<&str>,
    body: &[u8],
    origin: &'static str,
) {
    let mut header = format!(
        "HTTP/1.1 {status_code} {reason}\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, OPTIONS\r\n\
Access-Control-Allow-Headers: Range, Content-Type\r\n\
Access-Control-Expose-Headers: Content-Length, Content-Range, X-Wind-Origin\r\n\
X-Wind-Origin: {origin}\r\n\
Accept-Ranges: bytes\r\n\
Content-Type: {content_type}\r\n\
Content-Length: {}\r\n",
        body.len()
    );
    if status_code >= 400 || content_type.starts_with("application/vnd.apple.mpegurl") {
        header.push_str("Cache-Control: no-store\r\n");
    }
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

    let result = tauri::async_runtime::block_on(fetch_media(
        &target_url,
        range_header.as_deref(),
        MediaRoute::from_query(query),
    ));

    match result {
        Ok((res, route)) => {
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
                    let prefix = route.child_prefix(&proxy_base);
                    let rewritten = rewrite_m3u8_playlist(text, &res.final_url, &prefix);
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

            write_marked_response(
                &mut stream,
                res.status_code,
                res.reason,
                &res.content_type,
                res.content_range.as_deref(),
                &res.body,
                "upstream",
            );
        }
        Err(_) => {
            write_marked_response(
                &mut stream,
                502,
                "Bad Gateway",
                "text/plain; charset=utf-8",
                None,
                b"Media connection failed",
                "transport",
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

const GITHUB_RELEASE_API_LATEST: &str =
    "https://api.github.com/repos/niefeng712/wind-movie/releases/latest";
const MIN_UPDATE_BYTES: u64 = 1_000_000;
const MAX_UPDATE_BYTES: u64 = 200 * 1024 * 1024;

struct UpdateInFlightGuard(&'static std::sync::atomic::AtomicBool);

impl UpdateInFlightGuard {
    fn acquire(flag: &'static std::sync::atomic::AtomicBool) -> Option<Self> {
        use std::sync::atomic::Ordering;
        if flag.swap(true, Ordering::SeqCst) {
            None
        } else {
            Some(Self(flag))
        }
    }
}

impl Drop for UpdateInFlightGuard {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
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

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = trimmed.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let parse_num = |s: &str| {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse::<u64>().ok()
    };
    Some((parse_num(major)?, parse_num(minor)?, parse_num(patch)?))
}

fn is_version_newer(latest: &str, current: &str) -> bool {
    matches!(
        (parse_semver(latest), parse_semver(current)),
        (Some(l), Some(c)) if l > c
    )
}

fn extract_expected_sha256(digest_field: Option<&str>) -> Option<String> {
    let raw = digest_field?.trim();
    let (algo, hex) = raw.split_once(':')?;
    if !algo.eq_ignore_ascii_case("sha256") {
        return None;
    }
    let hex = hex.trim();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(hex.to_ascii_lowercase())
}

fn validate_windows_update_asset_url(
    raw: &str,
    expected_tag: &str,
    expected_filename: &str,
) -> Result<reqwest::Url, String> {
    let parsed = validate_github_release_url(raw)?;
    let expected_path =
        format!("/niefeng712/wind-movie/releases/download/{expected_tag}/{expected_filename}");
    if parsed.path() != expected_path || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("更新包地址不符合官方发布规范".to_string());
    }
    Ok(parsed)
}

fn has_signing_pubkey() -> bool {
    !option_env!("WIND_UPDATER_PUBLIC_KEY")
        .unwrap_or("")
        .trim()
        .is_empty()
}

fn build_update_http_client(disable_proxy: bool, timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::limited(8))
        .user_agent(format!("wind-movie/{}", env!("CARGO_PKG_VERSION")));
    if disable_proxy {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| format!("初始化更新客户端失败: {}", format_error_chain(&e)))
}

async fn fetch_latest_github_release() -> Result<serde_json::Value, String> {
    async fn attempt(disable_proxy: bool) -> Result<String, (bool, String)> {
        let client = build_update_http_client(disable_proxy, 20).map_err(|e| (false, e))?;
        let resp = client
            .get(GITHUB_RELEASE_API_LATEST)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| (true, format_error_chain(&e)))?;
        let status = resp.status();
        if !status.is_success() {
            let retryable = matches!(status.as_u16(), 502 | 504);
            return Err((retryable, format!("GitHub 接口返回 HTTP {status}")));
        }
        resp.text()
            .await
            .map_err(|e| (false, format!("读取版本信息失败: {}", format_error_chain(&e))))
    }

    let text = match attempt(false).await {
        Ok(body) => body,
        Err((true, first_err)) => attempt(true).await.map_err(|(_, direct_err)| {
            format!("代理检查更新失败({first_err})；直连重试也失败({direct_err})")
        })?,
        Err((false, err)) => return Err(err),
    };

    serde_json::from_str::<serde_json::Value>(&text)
        .map_err(|e| format!("解析 GitHub 版本清单失败: {e}"))
}

fn find_release_asset<'a>(
    release: &'a serde_json::Value,
    expected_name: &str,
) -> Option<(&'a str, String)> {
    let assets = release.get("assets")?.as_array()?;
    for asset in assets {
        let name = asset.get("name").and_then(|v| v.as_str())?;
        if name == expected_name {
            let url = asset.get("browser_download_url").and_then(|v| v.as_str())?;
            let digest = extract_expected_sha256(asset.get("digest").and_then(|v| v.as_str()))?;
            return Some((url, digest));
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn is_nsis_installed(exe_path: &std::path::Path) -> bool {
    exe_path
        .parent()
        .map(|dir| dir.join("uninstall.exe").is_file())
        .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn ensure_dir_writable(exe_path: &std::path::Path) -> Result<(), String> {
    let dir = exe_path
        .parent()
        .ok_or_else(|| "无法定位当前程序目录".to_string())?;
    let probe = dir.join(format!(".wind-movie-write-check-{}.tmp", std::process::id()));
    std::fs::write(&probe, b"ok").map_err(|_| {
        "当前程序目录没有写入权限，无法后台直接替换（请移至用户目录或从官网下载）".to_string()
    })?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

#[cfg(target_os = "windows")]
async fn download_update_file(url: &reqwest::Url, dest: &std::path::Path) -> Result<u64, String> {
    async fn attempt(
        disable_proxy: bool,
        url: &reqwest::Url,
        dest: &std::path::Path,
    ) -> Result<u64, (bool, String)> {
        let client = build_update_http_client(disable_proxy, 180).map_err(|e| (false, e))?;
        let mut resp = client
            .get(url.clone())
            .send()
            .await
            .map_err(|e| (true, format_error_chain(&e)))?;
        let status = resp.status();
        if !status.is_success() {
            let retryable = matches!(status.as_u16(), 502 | 504);
            return Err((retryable, format!("下载更新包失败（HTTP {status}）")));
        }
        if let Some(len) = resp.content_length() {
            if len > MAX_UPDATE_BYTES {
                return Err((false, "更新包体积超出安全限制".to_string()));
            }
        }
        let mut file =
            std::fs::File::create(dest).map_err(|e| (false, format!("创建临时文件失败: {e}")))?;
        let mut total: u64 = 0;
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| (true, format!("下载中断: {}", format_error_chain(&e))))?
        {
            total = total.saturating_add(chunk.len() as u64);
            if total > MAX_UPDATE_BYTES {
                let _ = std::fs::remove_file(dest);
                return Err((false, "更新包体积超出安全限制".to_string()));
            }
            file.write_all(&chunk)
                .map_err(|e| (false, format!("写入临时文件失败: {e}")))?;
        }
        file.flush()
            .map_err(|e| (false, format!("保存更新包失败: {e}")))?;
        if total < MIN_UPDATE_BYTES {
            let _ = std::fs::remove_file(dest);
            return Err((false, "下载的更新包不完整".to_string()));
        }
        Ok(total)
    }

    match attempt(false, url, dest).await {
        Ok(bytes) => Ok(bytes),
        Err((true, first_err)) => attempt(true, url, dest).await.map_err(|(_, direct_err)| {
            let _ = std::fs::remove_file(dest);
            format!("代理下载失败({first_err})；直连重试也失败({direct_err})")
        }),
        Err((false, err)) => {
            let _ = std::fs::remove_file(dest);
            Err(err)
        }
    }
}

#[cfg(target_os = "windows")]
fn verify_file_sha256(path: &std::path::Path, expected_hex: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$ErrorActionPreference='Stop'; (Get-FileHash -LiteralPath $env:WM_PKG_PATH -Algorithm SHA256).Hash.ToLowerInvariant()",
        ])
        .env("WM_PKG_PATH", path)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("无法校验更新包完整性: {e}"))?;
    if !output.status.success() {
        return Err("校验更新包 SHA-256 失败".to_string());
    }
    let actual = String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase();
    if actual.len() != 64 || !actual.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("获取更新包校验值异常".to_string());
    }
    if actual != expected_hex {
        return Err("更新包 SHA-256 校验不一致，已拒绝更新".to_string());
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn extract_portable_exe(
    zip_path: &std::path::Path,
    stage_dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath $env:WM_ZIP_PATH -DestinationPath $env:WM_STAGE_DIR -Force",
        ])
        .env("WM_ZIP_PATH", zip_path)
        .env("WM_STAGE_DIR", stage_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("解压便携更新包失败: {e}"))?;
    if !output.status.success() {
        return Err("解压便携更新包失败".to_string());
    }
    let exe_path = stage_dir.join("wind-movie.exe");
    if !exe_path.is_file() {
        return Err("便携更新包中未找到 wind-movie.exe".to_string());
    }
    let mut header = [0u8; 2];
    let mut f = std::fs::File::open(&exe_path).map_err(|e| format!("读取新版本程序失败: {e}"))?;
    f.read_exact(&mut header)
        .map_err(|_| "新版本程序文件已损坏".to_string())?;
    if &header != b"MZ" {
        return Err("新版本程序格式无效".to_string());
    }
    Ok(exe_path)
}

#[cfg(target_os = "windows")]
fn spawn_portable_replace_helper(
    tmp_dir: &std::path::Path,
    new_exe: &std::path::Path,
    target_exe: &std::path::Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$pidNum = [int]$env:WM_PID
$target = $env:WM_TARGET_EXE
$newExe = $env:WM_NEW_EXE
$tmpDir = $env:WM_TMP_DIR
$backup = "$target.old"
for ($i = 0; $i -lt 100; $i++) {
    if (-not (Get-Process -Id $pidNum -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 200
}
Start-Sleep -Milliseconds 300
$replaced = $false
for ($i = 0; $i -lt 30; $i++) {
    try {
        if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $backup -Force }
        Copy-Item -LiteralPath $newExe -Destination $target -Force
        $replaced = $true
        break
    } catch {
        if (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
            Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 300
    }
}
if ($replaced) {
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath $target -WorkingDirectory (Split-Path -Parent $target) | Out-Null
} elseif (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
    Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath $target -WorkingDirectory (Split-Path -Parent $target) | Out-Null
}
if (Test-Path -LiteralPath $tmpDir) {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
"#;
    std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .env("WM_PID", std::process::id().to_string())
        .env("WM_TARGET_EXE", target_exe)
        .env("WM_NEW_EXE", new_exe)
        .env("WM_TMP_DIR", tmp_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map_err(|e| format!("启动后台替换进程失败: {e}"))?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn spawn_silent_installer_helper(
    tmp_dir: &std::path::Path,
    installer_path: &std::path::Path,
    target_exe: &std::path::Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$pidNum = [int]$env:WM_PID
$target = $env:WM_TARGET_EXE
$installer = $env:WM_INSTALLER
$tmpDir = $env:WM_TMP_DIR
for ($i = 0; $i -lt 100; $i++) {
    if (-not (Get-Process -Id $pidNum -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 200
}
Start-Sleep -Milliseconds 300
$proc = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
if ($proc -and $proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $target)) {
    Start-Process -FilePath $target -WorkingDirectory (Split-Path -Parent $target) | Out-Null
}
if (Test-Path -LiteralPath $tmpDir) {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
"#;
    std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .env("WM_PID", std::process::id().to_string())
        .env("WM_TARGET_EXE", target_exe)
        .env("WM_INSTALLER", installer_path)
        .env("WM_TMP_DIR", tmp_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map_err(|e| format!("启动后台静默更新失败: {e}"))?;
    Ok(())
}

async fn desktop_release(
    app: &tauri::AppHandle,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("当前平台更新清单不可用：{e}"))?;
    if let Some(candidate) = &update {
        validate_github_release_url(candidate.download_url.as_str())?;
    }
    Ok(update)
}

#[tauri::command]
async fn check_desktop_update(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, String> {
    if has_signing_pubkey() {
        let Some(candidate) = desktop_release(&app).await? else {
            return Ok(None);
        };
        return Ok(Some(serde_json::json!({
            "version": candidate.version,
            "notes": candidate.body.unwrap_or_default(),
            "releaseUrl": "https://github.com/niefeng712/wind-movie/releases/latest",
            "mode": "signed",
        })));
    }

    let release = fetch_latest_github_release().await?;
    let tag = release
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let latest = tag.trim_start_matches(['v', 'V']);
    if !is_version_newer(latest, env!("CARGO_PKG_VERSION")) {
        return Ok(None);
    }

    let notes = release
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let release_url = release
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|u| validate_github_release_url(u).is_ok())
        .unwrap_or("https://github.com/niefeng712/wind-movie/releases/latest")
        .to_string();

    #[cfg(target_os = "windows")]
    let mode = {
        let exe_path = std::env::current_exe().ok();
        let nsis = exe_path.as_deref().map_or(false, is_nsis_installed);
        let expected_name = if nsis {
            format!("wind-movie-v{latest}-windows-x64-setup.exe")
        } else {
            format!("wind-movie-v{latest}-windows-x64-portable.zip")
        };
        match find_release_asset(&release, &expected_name) {
            Some((url, _)) if validate_windows_update_asset_url(url, tag, &expected_name).is_ok() => {
                if nsis {
                    "silent-installer"
                } else {
                    "portable-replace"
                }
            }
            _ => "manual",
        }
    };

    #[cfg(not(target_os = "windows"))]
    let mode = "manual";

    Ok(Some(serde_json::json!({
        "version": latest,
        "notes": notes,
        "releaseUrl": release_url,
        "mode": mode,
    })))
}

#[tauri::command]
async fn apply_desktop_update(app: tauri::AppHandle, version: String) -> Result<(), String> {
    static UPDATING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let _guard = UpdateInFlightGuard::acquire(&UPDATING).ok_or("正在执行更新，请稍候")?;

    let target_ver = version.trim().trim_start_matches(['v', 'V']).to_string();
    if parse_semver(&target_ver).is_none() {
        return Err("无效的目标版本号".to_string());
    }
    if !is_version_newer(&target_ver, env!("CARGO_PKG_VERSION")) {
        return Err("当前已是该版本或更新版本".to_string());
    }

    if has_signing_pubkey() {
        let update = desktop_release(&app)
            .await?
            .filter(|u| u.version.trim_start_matches(['v', 'V']) == target_ver)
            .ok_or("版本已变化，请重新检查更新")?;
        let bytes = update
            .download(|_, _| {}, || {})
            .await
            .map_err(|e| format!("下载或签名校验失败：{e}"))?;
        update
            .install(bytes)
            .map_err(|e| format!("无法应用更新：{e}"))?;
        app.restart();
    }

    #[cfg(target_os = "windows")]
    {
        let exe_path =
            std::env::current_exe().map_err(|e| format!("无法定位当前程序路径: {e}"))?;
        let nsis = is_nsis_installed(&exe_path);
        if !nsis {
            ensure_dir_writable(&exe_path)?;
        }

        let release = fetch_latest_github_release().await?;
        let tag = release
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let latest = tag.trim_start_matches(['v', 'V']);
        if latest != target_ver {
            return Err("最新版本已变化，请重新检查更新".to_string());
        }

        let expected_name = if nsis {
            format!("wind-movie-v{latest}-windows-x64-setup.exe")
        } else {
            format!("wind-movie-v{latest}-windows-x64-portable.zip")
        };
        let (raw_url, expected_sha256) = find_release_asset(&release, &expected_name)
            .ok_or_else(|| "当前版本缺少可用的更新包或官方 SHA-256 校验信息".to_string())?;
        let url = validate_windows_update_asset_url(raw_url, tag, &expected_name)?;

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "wind-movie-update-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&tmp_dir)
            .map_err(|e| format!("创建临时更新目录失败: {e}"))?;

        let pkg_path = tmp_dir.join(&expected_name);
        if let Err(err) = download_update_file(&url, &pkg_path).await {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err(err);
        }
        if let Err(err) = verify_file_sha256(&pkg_path, &expected_sha256) {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err(err);
        }

        if nsis {
            if let Err(err) = spawn_silent_installer_helper(&tmp_dir, &pkg_path, &exe_path) {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Err(err);
            }
        } else {
            let stage_dir = tmp_dir.join("extracted");
            if let Err(e) = std::fs::create_dir_all(&stage_dir) {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Err(format!("创建解压目录失败: {e}"));
            }
            let new_exe = match extract_portable_exe(&pkg_path, &stage_dir) {
                Ok(p) => p,
                Err(err) => {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    return Err(err);
                }
            };
            if let Err(err) = spawn_portable_replace_helper(&tmp_dir, &new_exe, &exe_path) {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Err(err);
            }
        }

        app.exit(0);
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("当前系统未配置更新签名，请前往 GitHub 官方发布页下载更新包".to_string())
    }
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
        .plugin(
            tauri_plugin_updater::Builder::new()
                .pubkey(option_env!("WIND_UPDATER_PUBLIC_KEY").unwrap_or("").trim())
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            native_fetch_text,
            get_local_media_proxy_base,
            check_desktop_update,
            apply_desktop_update,
            open_external_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running wind-movie desktop app");
}

#[cfg(test)]
mod updater_tests {
    use super::*;

    #[test]
    fn parses_and_compares_semver() {
        assert_eq!(parse_semver("v3.0.7"), Some((3, 0, 7)));
        assert_eq!(parse_semver("3.0.6"), Some((3, 0, 6)));
        assert_eq!(parse_semver("3.0.6-beta"), None);
        assert_eq!(parse_semver("../3.0.6"), None);
        assert!(is_version_newer("3.0.7", "3.0.6"));
        assert!(!is_version_newer("3.0.6", "3.0.6"));
        assert!(!is_version_newer("3.0.5", "3.0.6"));
    }

    #[test]
    fn validates_sha256_digest_and_asset_urls() {
        let valid_hex = "a".repeat(64);
        assert_eq!(
            extract_expected_sha256(Some(&format!("sha256:{valid_hex}"))),
            Some(valid_hex.clone())
        );
        assert_eq!(extract_expected_sha256(Some("md5:1234")), None);
        assert_eq!(extract_expected_sha256(Some("sha256:short")), None);
        assert!(validate_windows_update_asset_url(
            "https://github.com/niefeng712/wind-movie/releases/download/v3.0.7/wind-movie-v3.0.7-windows-x64-portable.zip",
            "v3.0.7",
            "wind-movie-v3.0.7-windows-x64-portable.zip"
        ).is_ok());
        assert!(validate_windows_update_asset_url(
            "https://github.com/evil/wind-movie/releases/download/v3.0.7/wind-movie-v3.0.7-windows-x64-portable.zip",
            "v3.0.7",
            "wind-movie-v3.0.7-windows-x64-portable.zip"
        ).is_err());
        assert!(validate_windows_update_asset_url(
            "https://github.com/niefeng712/wind-movie/releases/download/v3.0.7/other.exe",
            "v3.0.7",
            "wind-movie-v3.0.7-windows-x64-portable.zip"
        ).is_err());
    }
}
