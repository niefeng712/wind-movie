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

fn media_proxy_client(refresh: bool) -> Result<reqwest::Client, String> {
    // reqwest reads system proxy settings at construction. Refresh at playback
    // start, not on every segment. Clones share a pool and hold no mutex on I/O.
    static CLIENT: std::sync::Mutex<Option<reqwest::Client>> = std::sync::Mutex::new(None);
    let mut slot = CLIENT.lock().map_err(|_| "媒体客户端不可用".to_string())?;
    if !refresh {
        if let Some(client) = slot.as_ref() {
            return Ok(client.clone());
        }
    }
    let client = build_client(false, 25)?;
    *slot = Some(client.clone());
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

    // Reserve time for both attempts inside the player's 18s playlist deadline.
    if auto_playlist {
        req = req.timeout(Duration::from_secs(8));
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
    fn only_auto_playlists_retry_http_errors_once() {
        assert!(retry_playlist(403, true, true));
        assert!(retry_playlist(404, true, true));
        for status in [200, 206, 401, 410, 429, 500] {
            assert!(!retry_playlist(status, true, true));
        }
        assert!(!retry_playlist(404, false, true));
        assert!(!retry_playlist(404, true, false));
        assert!(!valid_playlist(200, b"<html>not a playlist</html>"));
        assert!(!valid_playlist(404, b"#EXTM3U\n"));
        assert!(valid_playlist(200, b"#EXTM3U\n#EXTINF:1,\na.ts"));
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
        let html = b"<html>error</html>".as_slice();
        for (route, playlist, status, fallback, expected, calls) in [
            (Auto, true, 200, None, (200, System), vec![false]),
            (Auto, true, 404, Some((200, hls)), (200, Direct), vec![false, true]),
            (Direct, true, 403, Some((200, hls)), (200, System), vec![true, false]),
            (System, true, 404, Some((200, html)), (404, System), vec![false, true]),
            (Auto, true, 403, Some((404, html)), (403, System), vec![false, true]),
            (Auto, true, 404, None, (404, System), vec![false, true]),
            (Auto, true, 429, None, (429, System), vec![false]),
            (System, false, 404, None, (404, System), vec![false]),
            (Direct, false, 206, None, (206, Direct), vec![true]),
            (Default, true, 404, None, (404, Default), vec![false]),
            (Default, true, 502, Some((200, hls)), (200, Default), vec![false, true]),
        ] {
            let mut seen = Vec::new();
            let get = |direct| {
                seen.push(direct);
                let reply = if seen.len() == 1 {
                    Some((status, if status == 200 { hls } else { html }))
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

fn retry_playlist(status: u16, auto: bool, playlist: bool) -> bool {
    auto && playlist && matches!(status, 403 | 404)
}

fn valid_playlist(status: u16, body: &[u8]) -> bool {
    matches!(status, 200 | 206) && std::str::from_utf8(body).ok().is_some_and(|text| {
        text.trim_start_matches('\u{feff}').trim_start().lines().next() == Some("#EXTM3U")
    })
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
        Ok(first) if retry_playlist(first.status_code, auto, playlist) => {
            // Never replace a meaningful HTTP error with a gateway error or an HTML page.
            match get(!direct).await {
                Ok(next) if valid_playlist(next.status_code, &next.body) => Ok((next, other)),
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
    fetch_with_fallback(route, playlist, |direct| async move {
        let client = if direct {
            media_direct_client()?.clone()
        } else {
            let refresh = matches!(route, MediaRoute::Auto | MediaRoute::Direct);
            media_proxy_client(refresh)?
        };
        send_media_get(&client, target, range_header, auto_playlist).await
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

async fn desktop_release(app: &tauri::AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;
    if option_env!("WIND_UPDATER_PUBLIC_KEY").unwrap_or("").trim().is_empty() {
        return Err("此构建未配置更新公钥，无法自动升级".into());
    }
    let updater = app.updater_builder().timeout(Duration::from_secs(180))
        .build().map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| format!("当前平台更新清单不可用：{e}"))?;
    if let Some(candidate) = &update {
        validate_github_release_url(candidate.download_url.as_str())?;
    }
    Ok(update)
}

#[tauri::command]
async fn check_desktop_update(app: tauri::AppHandle) -> Result<Option<String>, String> {
    Ok(desktop_release(&app).await?.map(|update| update.version))
}

#[tauri::command]
async fn apply_desktop_update(app: tauri::AppHandle, version: String) -> Result<(), String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let update = desktop_release(&app).await?
        .filter(|u| u.version == version).ok_or("版本已变化，请重新检查更新")?;
    let bytes = update.download(|_, _| {}, || {}).await
        .map_err(|e| format!("下载或签名校验失败：{e}"))?;
    let _guard = LOCK.try_lock().map_err(|_| "正在更新")?;
    update.install(bytes).map_err(|e| format!("无法应用更新：{e}"))?;
    app.restart()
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
        .plugin(tauri_plugin_updater::Builder::new()
            .pubkey(option_env!("WIND_UPDATER_PUBLIC_KEY").unwrap_or("").trim())
            .build())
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
