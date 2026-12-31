// Prevents additional console window on Windows in release builds
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod dlna;
mod network;
mod player_dock;

use std::error::Error;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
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

fn client_builder(timeout_secs: u64, connect_secs: u64) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(connect_secs))
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::limited(6))
        .user_agent(BROWSER_UA)
}

fn build_client_with_options(
    disable_proxy: bool,
    timeout_secs: u64,
    connect_secs: u64,
    native_tls: bool,
    http1_only: bool,
    force_ipv4: bool,
) -> Result<reqwest::Client, String> {
    let mut builder = client_builder(timeout_secs, connect_secs);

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
    if force_ipv4 {
        builder = builder.local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED));
    }

    builder
        .build()
        .map_err(|e| format!("初始化请求客户端失败: {}", format_error_chain(&e)))
}

fn build_client(disable_proxy: bool, timeout_secs: u64) -> Result<reqwest::Client, String> {
    build_client_with_options(disable_proxy, timeout_secs, 8, false, false, false)
}

#[tauri::command]
fn network_revision() -> String {
    network::current().revision.to_string()
}

fn feed_tls_config() -> Result<rustls::ClientConfig, String> {
    // Match reqwest's native + WebPKI trust roots and keep hostname verification.
    let mut roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    // Use the same provider as reqwest 0.12's rustls-tls feature.
    #[allow(deprecated)]
    let provider = rustls::crypto::CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| std::sync::Arc::new(rustls::crypto::ring::default_provider()));
    let mut config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    // Some direct connections reset during the default handshake. Limit outgoing
    // record size only on the compatibility client. Updates use separate clients.
    config.max_fragment_size = Some(128);
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

fn direct_ipv4_client() -> Result<reqwest::Client, String> {
    client_builder(14, 10)
        .no_proxy()
        .local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED))
        .http1_only()
        .use_preconfigured_tls(feed_tls_config()?)
        .build()
        .map_err(|e| format_error_chain(&e))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum FetchRoute {
    SystemDefault,
    SystemNative,
    DirectIpv4Native,
    DirectNativeTls,
    DirectIpv4Rustls,
}

impl FetchRoute {
    fn label(self) -> &'static str {
        match self {
            FetchRoute::SystemDefault => "系统默认",
            FetchRoute::SystemNative => "系统TLS默认",
            FetchRoute::DirectIpv4Native => "系统TLS IPv4直连",
            FetchRoute::DirectNativeTls => "系统TLS直连",
            FetchRoute::DirectIpv4Rustls => "兼容TLS IPv4直连",
        }
    }

    fn send_referer(self) -> bool {
        // Match waifu-project/movie http.dart: do not send Referer on VOD API requests.
        let _ = self;
        false
    }

    fn system(self) -> bool {
        matches!(self, Self::SystemDefault | Self::SystemNative)
    }

    fn client(self, network: &network::Network) -> Result<reqwest::Client, String> {
        match self {
            FetchRoute::SystemDefault => network.feed.client(5, || build_client_with_options(false, 14, 10, false, true, false)),
            FetchRoute::SystemNative => build_client_with_options(false, 12, 6, true, true, false),
            FetchRoute::DirectIpv4Native => build_client_with_options(true, 12, 6, true, true, true),
            FetchRoute::DirectNativeTls => network.direct_native.client(180, || build_client_with_options(true, 14, 10, true, true, false)),
            FetchRoute::DirectIpv4Rustls => network.direct_ipv4.client(180, direct_ipv4_client),
        }
    }
}

fn ordered_fetch_routes(preferred: Option<FetchRoute>) -> Vec<FetchRoute> {
    const DEFAULT: [FetchRoute; 5] = [
        FetchRoute::SystemDefault,
        FetchRoute::DirectIpv4Rustls,
        FetchRoute::DirectNativeTls,
        FetchRoute::DirectIpv4Native,
        FetchRoute::SystemNative,
    ];
    let mut order = Vec::with_capacity(DEFAULT.len());
    if let Some(first) = preferred {
        order.push(first);
    }
    for route in DEFAULT {
        if !order.contains(&route) {
            order.push(route);
        }
    }
    order
}

fn api_routes(mode: &str, preferred: Option<FetchRoute>) -> Vec<FetchRoute> {
    match mode {
        "direct" => vec![FetchRoute::DirectIpv4Rustls, FetchRoute::DirectNativeTls, FetchRoute::DirectIpv4Native],
        "system" => vec![FetchRoute::SystemDefault, FetchRoute::SystemNative],
        _ => ordered_fetch_routes(preferred),
    }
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
    let chain = format_error_chain(err);
    let lower = chain.to_ascii_lowercase();
    if err.is_timeout() || lower.contains("timed out") {
        if err.is_connect() { return "建立连接超时".to_string(); }
        return "超时".to_string();
    }
    if lower.contains("dns") || lower.contains("failed to lookup") || lower.contains("no such host") || lower.contains("resolve") {
        return "DNS解析失败".to_string();
    }
    if lower.contains("10054") || lower.contains("connection reset") || lower.contains("forcibly closed") {
        return "连接被重置".to_string();
    }
    if lower.contains("10053") || lower.contains("connection aborted") {
        return "连接被中断".to_string();
    }
    if lower.contains("10061") || lower.contains("refused") {
        return "连接被拒绝".to_string();
    }
    if lower.contains("10051") || lower.contains("10065") || lower.contains("unreachable") {
        return "网络不可达".to_string();
    }
    if lower.contains("unexpected eof") || lower.contains("early eof") {
        return "连接意外断开(EOF)".to_string();
    }
    if lower.contains("certificate") || lower.contains("certinvalid") {
        return "证书校验失败".to_string();
    }
    if lower.contains("tls") || lower.contains("ssl") || lower.contains("handshake") {
        return "TLS握手失败".to_string();
    }
    if lower.contains("decode") || lower.contains("decompress") {
        return "响应解压失败".to_string();
    }
    if lower.contains("redirect") {
        return "重定向过多".to_string();
    }
    // Strip any URL or query string before surfacing the root cause in logs.
    let raw_cause = chain.split(" -> ").last().unwrap_or(&chain);
    let no_url = raw_cause.split(" for url ").next().unwrap_or(raw_cause).trim();
    let short: String = no_url.chars().take(48).collect();
    if err.is_connect() {
        if short.is_empty() {
            "网络连接失败".to_string()
        } else {
            format!("网络连接失败({short})")
        }
    } else if short.is_empty() {
        "请求失败".to_string()
    } else {
        short
    }
}

fn is_retryable_status(code: u16) -> bool {
    matches!(code, 403 | 404 | 408 | 429 | 500 | 502 | 503 | 504 | 520..=526)
}

// Only reject HTML here. The client validates the full XML feed before using it.
fn looks_like_html(text: &str) -> bool {
    let start = text.trim_start_matches('\u{feff}').trim_start();
    if !start.starts_with('<') {
        return false;
    }
    let prefix: String = start.chars().take(32).collect::<String>().to_ascii_lowercase();
    !["<?xml", "<rss", "<sources", "<sites", "<!--"].iter().any(|p| prefix.starts_with(*p))
}

async fn send_get(
    client: &reqwest::Client,
    target: &str,
    send_referer: bool,
    remaining: Duration,
) -> Result<String, (bool, String)> {
    let mut req = client
        .get(target)
        .timeout(remaining.min(Duration::from_secs(14)))
        .header("Accept", "application/json, application/xml, text/xml, text/plain, */*")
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
    if looks_like_html(trimmed) {
        let prefix = trimmed.chars().take(8192).collect::<String>().to_ascii_lowercase();
        if ["just a moment", "cf-chl-", "captcha", "安全验证", "人机验证"].iter().any(|s| prefix.contains(*s)) {
            return Err((true, "返回了网页HTML(需要验证)".to_string()));
        }
        return Err((true, "返回了网页HTML(可能被拦截或接口有误)".to_string()));
    }
    Ok(text)
}

// The webview supplies JSON, never a path. Only the native save dialog chooses a destination.
#[tauri::command]
async fn save_json_file(kind: String, content: String) -> Result<serde_json::Value, String> {
    let filename = match kind.as_str() {
        "sources" => "wind-movie-sources.json",
        "backup" => "wind-movie-backup.json",
        _ => return Err("不支持的导出类型".into()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = rfd::FileDialog::new()
            .set_title("保存 JSON 文件")
            .add_filter("JSON", &["json"])
            .set_file_name(filename)
            .save_file()
        else {
            return Ok(serde_json::json!({ "cancelled": true }));
        };
        if !path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("json")) {
            return Err("请使用 .json 文件名".to_string());
        }
        std::fs::write(&path, content.as_bytes()).map_err(|_| "无法写入所选文件".to_string())?;
        Ok(serde_json::json!({ "cancelled": false, "path": path.to_string_lossy() }))
    }).await.map_err(|_| "保存任务失败".to_string())?
}

#[tauri::command]
fn log_webview_result(url: String, ok: bool) {
    if let Ok(parsed) = reqwest::Url::parse(&url) {
        if let Some(host) = parsed.host_str() {
            append_app_log(&format!("[网页备用] {host} -> {}", if ok { "OK" } else { "FAIL" }));
        }
    }
}

type FeedCancels = std::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>;

#[tauri::command]
fn cancel_feed(request_id: String, cancels: tauri::State<'_, FeedCancels>) {
    if let Ok(mut map) = cancels.lock() {
        if let Some(sender) = map.remove(&request_id) {
            let _ = sender.send(());
        }
    }
}

#[tauri::command]
async fn native_fetch_text(url: String, api_route: Option<String>, request_id: String,
    cancels: tauri::State<'_, FeedCancels>) -> Result<String, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    cancels.lock().map_err(|_| "请求状态不可用")?.insert(request_id.clone(), tx);
    let result = tokio::select! {
        _ = rx => Err("已取消".to_string()),
        response = fetch_feed(url, api_route) => response,
    };
    if let Ok(mut map) = cancels.lock() {
        map.remove(&request_id);
    }
    result
}

type FeedResult = Result<(String, FetchRoute), (bool, String)>;

// The two lanes differ in proxy policy. TLS variants within a lane stay serial.
// Dropping the losing future also cancels the upstream read on view teardown.
async fn fetch_lane(network: &network::Network, url: &reqwest::Url, routes: &[FetchRoute],
                    deadline: std::time::Instant) -> FeedResult {
    let keyword = url.query_pairs().any(|(k, _)| k == "wd");
    let filter = url.query_pairs().any(|(k, _)| matches!(k.as_ref(), "area" | "year" | "lang"));
    let mut attempts = Vec::new();
    for (index, &route) in routes.iter().enumerate() {
        let Ok(client) = route.client(network) else { continue };
        let started = std::time::Instant::now();
        let remaining = deadline.saturating_duration_since(started);
        if remaining.is_zero() { break; }
        let budget = if index + 1 == routes.len() { remaining } else { remaining.min(Duration::from_secs(6)) };
        let (retryable, err) = match send_get(&client, url.as_str(), route.send_referer(), budget).await {
            Ok(text) => return Ok((text, route)),
            Err(error) => error,
        };
        let detail = format!("{}:{err}({}ms)", route.label(), started.elapsed().as_millis());
        // Repeating a rejected query with another TLS stack on the same path
        // is unhelpful. A different path may still accept keyword searches.
        if keyword && matches!(err.as_str(), "HTTP 403" | "HTTP 405" | "返回了网页HTML(需要验证)") {
            return Err((true, detail));
        }
        if filter && matches!(err.as_str(), "HTTP 400" | "HTTP 403" | "HTTP 405" | "HTTP 422") {
            return Err((false, detail));
        }
        if route == FetchRoute::SystemDefault && !err.starts_with("HTTP ") {
            network.feed.invalidate();
        }
        network.forget(&url.origin().ascii_serialization(), route);
        attempts.push(detail);
        if !retryable { return Err((false, attempts.join("；"))); }
    }
    if attempts.is_empty() { attempts.push("请求客户端初始化失败".into()); }
    Err((true, attempts.join("；")))
}

async fn fetch_feed(url: String, api_route: Option<String>) -> Result<String, String> {
    let url = reqwest::Url::parse(url.trim()).map_err(|_| "接口地址无效")?;
    if !matches!(url.scheme(), "http" | "https") { return Err("仅支持 http 或 https 协议".into()); }
    let network = network::current();
    let origin = url.origin().ascii_serialization();
    let mode = api_route.as_deref().unwrap_or("auto");
    let routes = api_routes(mode, network.preferred(&origin));
    let system_first = routes[0].system();
    let (first, other): (Vec<_>, Vec<_>) = routes.into_iter().partition(|r| r.system() == system_first);
    let started = std::time::Instant::now();
    let deadline = started + Duration::from_secs(15);
    let primary = fetch_lane(&network, &url, &first, deadline);
    tokio::pin!(primary);
    let result = if other.is_empty() {
        primary.await
    } else {
        let alternate = fetch_lane(&network, &url, &other, deadline);
        tokio::pin!(alternate);
        let combine = |err: String, result: FeedResult| {
            result.map_err(|(_, second)| (false, format!("{err}；{second}")))
        };
        match tokio::time::timeout(Duration::from_millis(800), &mut primary).await {
            Ok(Err((true, err))) => combine(err, alternate.await),
            Ok(done) => done,
            Err(_) => tokio::select! {
                result = &mut primary => match result {
                    Err((_, err)) => combine(err, alternate.await),
                    ok => ok,
                },
                result = &mut alternate => match result {
                    Err((_, err)) => combine(err, primary.await),
                    ok => ok,
                },
            },
        }
    };
    let host = url.host_str().unwrap_or("unknown");
    let elapsed = started.elapsed().as_millis();
    match result {
        Ok((text, route)) => {
            if mode == "auto" { network.remember(&origin, route); }
            append_app_log(&format!("[源请求] {host} -> {} OK ({elapsed}ms)", route.label()));
            Ok(text)
        }
        Err((_, detail)) => {
            #[cfg(windows)]
            log_network_snapshot();
            append_app_log(&format!("[源请求] {host} -> FAIL ({elapsed}ms) {detail}"));
            Err(detail)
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
    let playlist_prefix = format!("{prefix}playlist=1&url=");
    let asset_prefix = format!("{prefix}asset=1&url=");
    let segment_prefix = format!("{prefix}url=");
    let mut variant = false;
    for raw_line in body.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.starts_with("#EXT-X-STREAM-INF:") { variant = true; }
            if trimmed.contains("URI=\"") {
                let playlist = trimmed.starts_with("#EXT-X-MEDIA:") || trimmed.starts_with("#EXT-X-I-FRAME-STREAM-INF:");
                out.push_str(&rewrite_uri_attrs(trimmed, base_url, if playlist { &playlist_prefix } else { &asset_prefix }));
            } else {
                out.push_str(trimmed);
            }
            out.push('\n');
        } else if let Ok(resolved) = base_url.join(trimmed) {
            let s = resolved.as_str();
            if s.starts_with("http://") || s.starts_with("https://") {
                out.push_str(if variant { &playlist_prefix } else { &segment_prefix });
                out.push_str(&percent_encode(s));
            } else {
                out.push_str(trimmed);
            }
            out.push('\n');
            variant = false;
        } else {
            out.push_str(trimmed);
            out.push('\n');
            variant = false;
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
    content_length: Option<u64>,
    body: Vec<u8>,
    remaining: Option<reqwest::Response>,
    used_recovery: bool,
}

fn media_request_error(e: reqwest::Error) -> String {
    // Keep the full URL and signed query out of the app log.
    match format_reqwest_error(&e).as_str() {
        reason @ ("超时" | "建立连接超时" | "DNS解析失败" | "连接被重置" | "连接被中断"
            | "连接被拒绝" | "网络不可达" | "连接意外断开(EOF)" | "证书校验失败"
            | "TLS握手失败" | "响应解压失败" | "重定向过多") => reason.to_owned(),
        _ if e.is_body() || e.is_decode() => "读取失败".into(),
        _ => "连接失败".into(),
    }
}

async fn send_media_get(
    client: &reqwest::Client,
    target: &str,
    range_header: Option<&str>,
    auto_playlist: bool,
    progress: &AtomicBool,
) -> Result<MediaUpstreamResponse, String> {
    let mut req = client
        .get(target)
        .header("Accept", "*/*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");

    // Route selection limits time to the first bytes. Once selected, allow a
    // large segment to keep progressing instead of imposing a whole-file 12s limit.
    req = req.header("Accept-Encoding", "identity")
        .timeout(Duration::from_secs(if auto_playlist { 8 } else { 120 }));
    if let Some(referer) = origin_referer(target) {
        req = req.header("Referer", referer);
    }
    if let Some(range) = range_header {
        req = req.header("Range", range);
    }

    let mut resp = req
        .send()
        .await
        .map_err(media_request_error)?;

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
    let content_length = resp.content_length();
    let mut buffered = auto_playlist || !status.is_success()
        || final_url.path().to_ascii_lowercase().ends_with(".m3u8")
        || content_type.to_ascii_lowercase().contains("mpegurl");

    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(media_request_error)? {
        body.extend_from_slice(&chunk);
        if status.is_success() && !chunk.is_empty() {
            progress.store(true, Ordering::Relaxed);
        }
        if body.len() < 8 { continue; }
        if body.starts_with(b"#EXTM3U") || body.starts_with(b"\xef\xbb\xbf#EXTM3U") {
            buffered = true;
        }
        if !buffered {
            return Ok(MediaUpstreamResponse {
                status_code: status.as_u16(), reason: status.canonical_reason().unwrap_or("OK"),
                final_url, content_type, content_range, content_length, body, remaining: Some(resp), used_recovery: false,
            });
        }
        // Playlists and diagnostic pages must not consume unbounded memory.
        if body.len() > 8 * 1024 * 1024 { return Err("媒体列表过大".into()); }
    }

    Ok(MediaUpstreamResponse {
        status_code: status.as_u16(),
        reason: status.canonical_reason().unwrap_or("OK"),
        final_url,
        content_type,
        content_range,
        content_length,
        body,
        remaining: None,
        used_recovery: false,
    })
}

#[cfg(test)]
mod media_tests {
    use super::*;

    #[test]
    fn keyword_rejection_on_one_route_does_not_hide_a_working_route() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api?wd=test", upstream.local_addr().unwrap());
        std::thread::spawn(move || {
            for status in ["403 Forbidden", "200 OK"] {
                let (mut socket, _) = upstream.accept().unwrap();
                let head = read_request_head(&mut socket).unwrap();
                assert!(head.starts_with("GET /api?wd=test "));
                write!(socket, "HTTP/1.1 {status}\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{{\"list\":[]}}").unwrap();
            }
        });
        assert_eq!(tauri::async_runtime::block_on(fetch_feed(url, None)).unwrap(), r#"{"list":[]}"#);
    }

    // Environment changes are process-wide. Never change the parent test runner's
    // proxy or the user's Internet Settings, even when a test assertion fails.
    #[cfg(windows)]
    #[test]
    fn warm_feed_and_media_connections_follow_proxy_changes() {
        const CHILD: &str = "WIND_PROXY_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "media_tests::warm_feed_and_media_connections_follow_proxy_changes",
                       "--test-threads=1", "--nocapture"])
                .env(CHILD, "1").env_remove("ALL_PROXY").env_remove("HTTPS_PROXY")
                .env_remove("HTTP_PROXY").env_remove("NO_PROXY").status().unwrap();
            assert!(status.success());
            return;
        }
        fn endpoint(label: &'static str) -> String {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            std::thread::spawn(move || {
                for mut socket in listener.incoming().flatten() {
                    let Some(request) = read_request_head(&mut socket) else { continue };
                    let body = if request.contains("index.m3u8") {
                        format!("#EXTM3U\n#{label}\n#EXTINF:2,\na.ts\n")
                    } else {
                        format!("{{\"route\":\"{label}\"}}")
                    };
                    let _ = write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                }
            });
            format!("http://{address}")
        }
        let origin = endpoint("origin");
        let proxy = endpoint("first");
        let other = endpoint("second");
        for (setting, expected) in [("", "origin"), (&proxy[..], "first"), (&other[..], "second"), ("", "origin")] {
            if setting.is_empty() { std::env::remove_var("HTTP_PROXY"); }
            else { std::env::set_var("HTTP_PROXY", setting); }
            let started = std::time::Instant::now();
            let api = tauri::async_runtime::block_on(fetch_feed(format!("{origin}/feed"), Some("system".into()))).unwrap();
            let feed_ms = started.elapsed().as_millis();
            let target = format!("{origin}/index.m3u8");
            let request = MediaRequest::new(&target, "route=auto").unwrap();
            let (media, _) = tauri::async_runtime::block_on(fetch_media(&request, None)).unwrap();
            let text = String::from_utf8(media.body).unwrap();
            assert!(api.contains(expected) && text.contains(expected), "expected {expected}: {api} / {text}");
            println!("loopback {expected}: feed {feed_ms}ms, playlist {}ms", started.elapsed().as_millis() - feed_ms);
        }

        // Leave the proxy configured after its listener exits. The first segment
        // must fail over, and the next one must start with the successful route.
        let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
        std::env::set_var("HTTP_PROXY", format!("http://{}", proxy.local_addr().unwrap()));
        let revision = network_revision();
        drop(proxy);
        let started = std::time::Instant::now();
        let api = tauri::async_runtime::block_on(fetch_feed(format!("{origin}/feed"), None)).unwrap();
        assert!(api.contains("origin"));
        let relay = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = relay.local_addr().unwrap();
        let worker = std::thread::spawn(move || {
            let (socket, _) = relay.accept().unwrap();
            handle_media_connection(socket, format!("http://{address}"));
        });
        let mut player = TcpStream::connect(address).unwrap();
        player.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
        let query = "route=system&tree=70";
        write!(player, "GET /media?{query}&url={} HTTP/1.1\r\nHost: localhost\r\n\r\n",
            percent_encode(&format!("{origin}/a.ts"))).unwrap();
        let mut body = String::new();
        player.read_to_string(&mut body).unwrap();
        worker.join().unwrap();
        assert!(body.ends_with(r#"{"route":"origin"}"#));
        let target = format!("{origin}/b.ts");
        assert_eq!(network_revision(), revision);
        assert_eq!(MediaRequest::new(&target, query).unwrap().route(), MediaRoute::Direct);
        assert_eq!(MediaRequest::new(&target, "route=system&tree=71").unwrap().route(), MediaRoute::System);
        std::env::remove_var("HTTP_PROXY");
        assert_eq!(MediaRequest::new(&target, query).unwrap().route(), MediaRoute::System);
        println!("loopback proxy exit: feed and segment recovered in {}ms", started.elapsed().as_millis());
    }

    #[test]
    fn rejected_optional_feed_filter_does_not_retry_the_same_parameter_on_every_route() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let requests = std::thread::spawn(move || {
            let end = std::time::Instant::now() + Duration::from_secs(2);
            let mut heads = Vec::new();
            while std::time::Instant::now() < end {
                match listener.accept() {
                    Ok((mut socket, _)) => {
                        // Winsock inherits nonblocking mode from the listener. Only
                        // accept should poll; read_request_head has its own timeout.
                        socket.set_nonblocking(false).unwrap();
                        heads.push(read_request_head(&mut socket).unwrap());
                        socket.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("{error}"),
                }
            }
            heads
        });
        let error = tauri::async_runtime::block_on(fetch_feed(
            format!("http://{address}/api?ac=detail&t=13&area=test"), Some("direct".into())
        )).unwrap_err();
        assert!(error.contains("HTTP 403"));
        let heads = requests.join().unwrap();
        assert_eq!(heads.len(), 1, "Optional hint rejection belongs to the caller's local-filter fallback");
        assert!(heads[0].starts_with("GET /api?ac=detail&t=13&area=test "));
    }
    #[test]
    fn relay_delivers_first_bytes_before_the_upstream_finishes() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://{}/slow.ts?token=x%2By", upstream.local_addr().unwrap());
        let (release, gate) = std::sync::mpsc::channel();
        let source = std::thread::spawn(move || {
            let (mut socket, _) = upstream.accept().unwrap();
            let head = read_request_head(&mut socket).unwrap();
            assert!(head.starts_with("GET /slow.ts?token=x%2By "));
            assert!(head.to_ascii_lowercase().contains("range: bytes=8-2055"));
            socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp2t\r\nContent-Length: 2048\r\nContent-Range: bytes 8-2055/4096\r\nConnection: close\r\n\r\n").unwrap();
            socket.write_all(&[0x47; 1024]).unwrap();
            let _ = gate.recv_timeout(Duration::from_secs(3));
            let _ = socket.write_all(&[0x48; 1024]);
        });
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let relay = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            handle_media_connection(socket, format!("http://{address}"));
        });
        let mut player = TcpStream::connect(address).unwrap();
        player.set_read_timeout(Some(Duration::from_millis(1200))).unwrap();
        write!(player, "GET /media?route=direct&url={} HTTP/1.1\r\nHost: localhost\r\nRange: bytes=8-2055\r\n\r\n", percent_encode(&target)).unwrap();
        let mut first = Vec::new();
        let mut buffer = [0; 4096];
        let timely = loop {
            match player.read(&mut buffer) {
                Ok(0) | Err(_) => break false,
                Ok(n) => {
                    first.extend_from_slice(&buffer[..n]);
                    if let Some(i) = first.windows(4).position(|w| w == b"\r\n\r\n") {
                        if first.len() > i + 4 { break true; }
                    }
                }
            }
        };
        let _ = release.send(());
        player.set_read_timeout(Some(Duration::from_secs(4))).unwrap();
        let _ = player.read_to_end(&mut first);
        source.join().unwrap();
        relay.join().unwrap();
        assert!(timely, "The player must receive data while the upstream is still gated");
        let i = first.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&first[..i]);
        assert!(head.contains("206 Partial Content"));
        assert!(head.contains("Content-Range: bytes 8-2055/4096"));
        assert_eq!(&first[i + 4..i + 4 + 1024], &[0x47; 1024]);
        assert_eq!(&first[i + 4 + 1024..], &[0x48; 1024]);
    }
    #[test]
    fn truncated_chunked_response_never_gets_a_success_terminator() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://{}/segment.ts", upstream.local_addr().unwrap());
        let source = std::thread::spawn(move || {
            let (mut socket, _) = upstream.accept().unwrap();
            read_request_head(&mut socket).unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nTransfer-Encoding: chunked\r\n\r\na\r\n0123456789\r\n").unwrap();
            // EOF without the upstream's final zero chunk is a body error.
        });
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let relay = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            handle_media_connection(socket, format!("http://{address}"));
        });
        let mut player = TcpStream::connect(address).unwrap();
        player.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(player, "GET /media?route=direct&tree=42&url={} HTTP/1.1\r\nHost: localhost\r\n\r\n", percent_encode(&target)).unwrap();
        let mut body = String::new();
        player.read_to_string(&mut body).unwrap();
        source.join().unwrap(); relay.join().unwrap();
        assert!(body.contains("Transfer-Encoding: chunked"));
        assert!(body.ends_with("a\r\n0123456789\r\n"));
        assert!(!body.ends_with("0\r\n\r\n"));
        assert_eq!(body.matches("HTTP/1.1").count(), 1);
        let retry = MediaRequest::new(&target, "route=direct&tree=42").unwrap();
        assert_eq!(retry.route(), MediaRoute::System, "retry the interrupted body on the other route");
    }

    #[test]
    fn forwarding_many_small_chunks_does_not_wait_for_player_input_per_chunk() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://{}/small.ts", upstream.local_addr().unwrap());
        let source = std::thread::spawn(move || {
            let (mut socket, _) = upstream.accept().unwrap();
            read_request_head(&mut socket).unwrap();
            write!(socket, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{}0\r\n\r\n",
                "a\r\n0123456789\r\n".repeat(128)).unwrap();
        });
        let request = MediaRequest::new(&target, "route=direct&tree=46").unwrap();
        let (response, _) = tauri::async_runtime::block_on(fetch_media(&request, None)).unwrap();
        source.join().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut player = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        // Exaggerate the cost of a blocking peek even on high-resolution timers.
        stream.set_read_timeout(Some(Duration::from_millis(40))).unwrap();
        let started = std::time::Instant::now();
        let count = tauri::async_runtime::block_on(forward_media_stream(&stream, response)).unwrap();
        drop(stream);
        let mut body = String::new();
        player.read_to_string(&mut body).unwrap();
        assert_eq!(count, 1280);
        assert!(body.ends_with("0\r\n\r\n"));
        assert!(started.elapsed() < Duration::from_millis(1500), "forwarding took {:?}", started.elapsed());
    }

    #[test]
    fn segment_recovers_before_returning_a_local_502_after_two_disconnects() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://{}/part.ts?key=a%2Bb", upstream.local_addr().unwrap());
        let source = std::thread::spawn(move || {
            for attempt in 1..=3 {
                let (mut socket, _) = upstream.accept().unwrap();
                let head = read_request_head(&mut socket).unwrap();
                assert!(head.starts_with("GET /part.ts?key=a%2Bb "));
                if attempt == 3 {
                    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789").unwrap();
                }
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let relay = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            handle_media_connection(socket, format!("http://{address}"));
        });
        let mut player = TcpStream::connect(address).unwrap();
        player.set_read_timeout(Some(Duration::from_secs(16))).unwrap();
        write!(player, "GET /media?route=system&tree=45&url={} HTTP/1.1\r\nHost: localhost\r\n\r\n", percent_encode(&target)).unwrap();
        let mut body = String::new();
        player.read_to_string(&mut body).unwrap();
        relay.join().unwrap();
        assert!(body.starts_with("HTTP/1.1 200 OK"), "{}", body.lines().next().unwrap_or("no response"));
        assert!(body.ends_with("0123456789"));
        assert_eq!(body.matches("HTTP/1.1").count(), 1);
        source.join().unwrap();
    }

    #[test]
    fn slow_segment_needs_both_long_duration_and_low_speed() {
        let kb = 1024;
        assert!(is_slow_segment(500 * kb, Duration::from_secs(7)));
        assert!(!is_slow_segment(10 * kb, Duration::from_secs(6)), "6 s is not over the limit");
        assert!(!is_slow_segment(700 * kb, Duration::from_secs(7)), "100 KB/s is not below the limit");
        assert!(is_slow_segment(700 * kb - 1, Duration::from_secs(7)));
        assert!(!is_slow_segment(4096 * kb, Duration::from_secs(20)));
    }

    #[test]
    fn slow_successful_segment_sends_the_next_one_to_the_other_route() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://{}/segment.ts", upstream.local_addr().unwrap());
        let source = std::thread::spawn(move || {
            let (mut socket, _) = upstream.accept().unwrap();
            read_request_head(&mut socket).unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: 2048\r\nConnection: close\r\n\r\n").unwrap();
            socket.write_all(&[0x47; 1024]).unwrap();
            std::thread::sleep(Duration::from_millis(6200));
            socket.write_all(&[0x48; 1024]).unwrap();
        });
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let relay = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            handle_media_connection(socket, format!("http://{address}"));
        });
        let mut player = TcpStream::connect(address).unwrap();
        player.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        write!(player, "GET /media?route=direct&tree=44&url={} HTTP/1.1\r\nHost: localhost\r\n\r\n", percent_encode(&target)).unwrap();
        let mut body = Vec::new();
        player.read_to_end(&mut body).unwrap();
        source.join().unwrap(); relay.join().unwrap();
        assert!(body.ends_with(&[0x48; 1024]), "the slow segment itself is still delivered in full");
        let next = MediaRequest::new(&target, "route=direct&tree=44").unwrap();
        assert_eq!(next.route(), MediaRoute::System);
    }

    #[test]
    fn closing_player_cancels_a_pending_body() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://{}/segment.ts", upstream.local_addr().unwrap());
        let source = std::thread::spawn(move || {
            let (mut socket, _) = upstream.accept().unwrap();
            read_request_head(&mut socket).unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n0123456789").unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut byte = [0];
            // The origin sees the abandoned request close, rather than waiting
            // for the full media timeout or continuing a background download.
            matches!(socket.read(&mut byte), Ok(0) | Err(_))
        });
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (done, result) = std::sync::mpsc::channel();
        let relay = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            handle_media_connection(socket, format!("http://{address}"));
            let _ = done.send(());
        });
        let mut player = TcpStream::connect(address).unwrap();
        player.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        write!(player, "GET /media?route=direct&tree=43&url={} HTTP/1.1\r\nHost: localhost\r\n\r\n", percent_encode(&target)).unwrap();
        let mut data = [0; 4096];
        assert!(player.read(&mut data).unwrap() > 0);
        drop(player);
        let cancelled = result.recv_timeout(Duration::from_secs(2)).is_ok();
        relay.join().unwrap(); source.join().unwrap();
        assert!(cancelled, "An abandoned video request must stop promptly");
        assert_eq!(MediaRequest::new(&target, "route=direct&tree=43").unwrap().route(), MediaRoute::Direct);
    }
    #[test]
    fn feed_accepts_xml_without_accepting_html_pages() {
        for text in ["\u{feff} <?xml version=\"1.0\"?><rss/>", "<rss><list/></rss>",
                     "<sources/>", "<sites/>", "{\"list\":[]}", "#EXTM3U"] {
            assert!(!looks_like_html(text));
        }
        assert!(looks_like_html("<!DOCTYPE html><html>"));
        assert!(looks_like_html("  <HTML>"));
    }
    #[test]
    fn update_resume_requires_matching_range_and_size() {
        assert!(valid_update_range(Some("bytes 10-99/100"), 10, Some(100), Some(90)));
        assert!(!valid_update_range(Some("bytes 0-99/100"), 10, Some(100), Some(90)));
        assert!(!valid_update_range(Some("bytes 10-99/100"), 10, Some(100), Some(89)));
        assert!(!valid_update_range(None, 10, Some(100), None));
    }

    #[test]
    fn direct_feed_client_uses_small_tls_records_and_keeps_server_name() {
        let config = feed_tls_config().unwrap();
        assert!(config.enable_sni);
        assert_eq!(config.alpn_protocols, [b"http/1.1"]);
        let mut conn = rustls::ClientConnection::new(
            std::sync::Arc::new(config),
            "example.org".try_into().unwrap(),
        ).unwrap();
        let mut hello = Vec::new();
        while conn.wants_write() {
            conn.write_tls(&mut hello).unwrap();
        }
        assert!(hello.len() > 128);
        let mut records = hello.as_slice();
        while !records.is_empty() {
            let length = 5 + u16::from_be_bytes([records[3], records[4]]) as usize;
            assert!(length <= 128);
            records = &records[length..];
        }
        direct_ipv4_client().unwrap();
    }

    #[test]
    fn explicit_api_routes_ignore_cached_preferences() {
        use FetchRoute::*;
        assert_eq!(api_routes("direct", Some(SystemDefault)), vec![DirectIpv4Rustls, DirectNativeTls, DirectIpv4Native]);
        assert_eq!(api_routes("system", Some(DirectNativeTls)), vec![SystemDefault, SystemNative]);
        assert_eq!(api_routes("auto", None), vec![
            SystemDefault, DirectIpv4Rustls, DirectNativeTls, DirectIpv4Native, SystemNative,
        ]);
        assert_eq!(api_routes("auto", Some(SystemNative)).len(), 5);
        assert_eq!(api_routes("auto", Some(DirectIpv4Rustls)), vec![
            DirectIpv4Rustls, SystemDefault, DirectNativeTls, DirectIpv4Native, SystemNative,
        ]);
    }

    #[test]
    fn auto_playlists_and_segments_retry_retryable_http_errors() {
        assert!(is_retryable_status(403));
        assert!(is_retryable_status(404));
        assert!(is_retryable_status(429));
        assert!(is_retryable_status(500));
        assert!(is_retryable_status(503));
        assert!(is_retryable_status(522));
        for status in [200, 206, 401, 410] {
            assert!(!is_retryable_status(status));
        }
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
            let prefix = route.child_prefix("http://127.0.0.1:12345", 7);
            let list = rewrite_m3u8_playlist(
                "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\nsub.m3u8\nseg.ts?k=x%2By&route=foo",
                &base, &prefix,
            );
            assert_eq!(list.matches(&prefix).count(), 3);
            let query = list.lines().last().unwrap().split_once('?').unwrap().1;
            assert_eq!(MediaRoute::from_query(query), route);
            assert_eq!(extract_query_param(query, "tree").as_deref(), Some("7"));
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
                    content_length: None,
                    body: body.to_vec(),
                    remaining: None,
                    used_recovery: false,
                }).ok_or_else(|| "offline".to_string()))
            };
            let (res, selected) = tauri::async_runtime::block_on(
                fetch_with_fallback(route, playlist, &AtomicBool::new(false), get),
            ).unwrap();
            assert_eq!((res.status_code, selected), expected);
            assert_eq!(seen, calls);
        }
    }

    #[test]
    fn slow_segment_does_not_block_a_working_alternate() {
        let mut attempts = Vec::new();
        let get = |direct: bool| {
            attempts.push(direct);
            async move {
                if !direct {
                    std::future::pending::<()>().await;
                }
                Ok(MediaUpstreamResponse {
                    status_code: 206,
                    reason: "Partial Content",
                    final_url: reqwest::Url::parse("https://example.org/seg.ts").unwrap(),
                    content_type: "video/mp2t".into(),
                    content_range: Some("bytes 0-2/6".into()),
                    content_length: None,
                    body: b"seg".to_vec(),
                    remaining: None,
                    used_recovery: false,
                })
            }
        };
        let (response, route) = tauri::async_runtime::block_on(
            fetch_raced(MediaRoute::System, false, &AtomicBool::new(false), Duration::from_millis(5), Duration::from_secs(1), get)
        ).unwrap();
        assert_eq!(attempts, [false, true]);
        assert_eq!(route, MediaRoute::Direct);
        assert_eq!(response.content_range.as_deref(), Some("bytes 0-2/6"));
        assert_eq!(response.body.as_slice(), b"seg");
    }

    #[test]
    fn active_segment_does_not_start_duplicate_transfer() {
        let progress = AtomicBool::new(false);
        let mut attempts = Vec::new();
        let get = |direct| {
            attempts.push(direct);
            async {
                progress.store(true, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(30)).await;
                Ok(MediaUpstreamResponse {
                    status_code: 200,
                    reason: "OK",
                    final_url: reqwest::Url::parse("https://example.org/seg.ts").unwrap(),
                    content_type: "video/mp2t".into(),
                    content_range: None,
                    content_length: None,
                    body: b"seg".to_vec(),
                    remaining: None,
                    used_recovery: false,
                })
            }
        };
        tauri::async_runtime::block_on(fetch_raced(
            MediaRoute::System, false, &progress, Duration::from_millis(20), Duration::from_secs(1), get,
        )).unwrap();
        assert_eq!(attempts, [false]);
    }

    #[test]
    fn fragment_recovery_is_temporary_and_scoped_to_the_failed_origin() {
        let mut recovery = FragmentRecovery::default();
        let now = std::time::Instant::now();
        let a = "https://video.invalid:85";
        let b = "https://video.invalid";
        assert!(!recovery.active(a, now));
        recovery.failed(a, false, now);
        assert!(recovery.active(a, now));
        assert!(!recovery.active(b, now));
        // A second failed request from the original pool must not undo recovery.
        recovery.failed(a, false, now);
        assert!(recovery.active(a, now));
        assert!(!recovery.active(a, now + Duration::from_secs(61)));
        recovery.failed(b, false, now);
        recovery.failed(b, true, now);
        assert!(!recovery.active(b, now));
    }

    #[test]
    fn playlist_and_segment_recovery_only_for_transport_and_transient_gateway_failures() {
        for code in [None, Some(502), Some(503), Some(504)] {
            assert!(should_recover_transport(code));
        }
        for code in [200, 206, 401, 403, 404, 410, 429] {
            assert!(!should_recover_transport(Some(code)));
        }
    }

    #[test]
    fn extensionless_variants_are_playlists_and_keys_cannot_train_segment_routes() {
        let base = reqwest::Url::parse("https://demo.invalid/master").unwrap();
        let root = MediaRequest::new(base.as_str(), "route=direct&playlist=1").unwrap();
        assert!(root.playlist);
        assert_eq!(root.route(), MediaRoute::Direct);
        let prefix = root.route().child_prefix("http://127.0.0.1:12345", root.key.0);
        let list = rewrite_m3u8_playlist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nsub?id=2", &base, &prefix);
        let query = list.lines().last().unwrap().split_once('?').unwrap().1;
        let sub = MediaRequest::new("https://demo.invalid/sub?id=2", query).unwrap();
        assert!(sub.playlist);
        assert_eq!(sub.key, root.key);
        let key = MediaRequest::new("https://demo.invalid/key", "tree=7&route=direct&asset=1").unwrap();
        assert!(!key.segment);
    }

    #[test]
    fn stalled_segment_routes_share_a_deadline() {
        let failed = tauri::async_runtime::block_on(fetch_raced(
            MediaRoute::Direct, false, &AtomicBool::new(false), Duration::from_millis(5), Duration::from_millis(50),
            |_| std::future::pending(),
        ));
        assert!(matches!(failed, Err(reason) if reason.contains("超时")));
    }

    #[test]
    fn relative_playlists_and_segments_keep_signed_query() {
        let base = reqwest::Url::parse("https://example.org/a/main.m3u8").unwrap();
        let local = "http://127.0.0.1:12345/media?";
        for (line, expected) in [("sub/list.m3u8", "https://example.org/a/sub/list.m3u8"),
            ("../seg.ts?k=x%2By&v=1", "https://example.org/seg.ts?k=x%2By&v=1")] {
            let text = rewrite_m3u8_playlist(line, &base, local);
            let (_, query) = text.trim().split_once('?').unwrap();
            assert_eq!(extract_query_param(query, "url").as_deref(), Some(expected));
        }
    }

    #[test]
    fn detects_geo_blocked_upstream_responses() {
        assert!(is_geo_blocked_response(404, "请使用中国大陆网络访问，海外无法访问".as_bytes()));
        assert!(is_geo_blocked_response(403, b"<h1>403 Forbidden</h1><p>The region has been denied.</p>"));
        assert!(!is_geo_blocked_response(404, b"Not Found"));
        assert!(!is_geo_blocked_response(200, "请使用中国大陆网络访问".as_bytes()));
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

    fn other(self) -> Self {
        if self == Self::Direct { Self::System } else { Self::Direct }
    }

    fn child_prefix(self, base: &str, tree: u64) -> String {
        let hint = match self {
            Self::Default => "",
            Self::Direct => "route=direct&",
            Self::Auto | Self::System => "route=system&",
        };
        format!("{base}/media?{hint}tree={tree}&")
    }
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

fn is_geo_blocked_response(status: u16, body: &[u8]) -> bool {
    if !matches!(status, 403 | 404) || body.is_empty() {
        return false;
    }
    let slice = &body[..body.len().min(4096)];
    let text = String::from_utf8_lossy(slice);
    let lower = text.to_ascii_lowercase();
    text.contains("请使用中国大陆")
        || text.contains("海外无法访问")
        || lower.contains("region has been denied")
        || lower.contains("not available in your region")
        || lower.contains("not available in your country")
}

// Avoid two consecutive 12-second stalls. Keep both futures local so returning
// a valid segment drops the outstanding request, including its response body.
async fn fetch_raced<F>(
    preferred: MediaRoute,
    playlist: bool,
    progress: &AtomicBool,
    stagger: Duration,
    budget: Duration,
    mut get: impl FnMut(bool) -> F,
) -> Result<(MediaUpstreamResponse, MediaRoute), String>
where
    F: std::future::Future<Output = Result<MediaUpstreamResponse, String>>,
{
    let direct = preferred == MediaRoute::Direct;
    let other = if direct { MediaRoute::System } else { MediaRoute::Direct };
    let deadline = tokio::time::Instant::now() + budget;
    let mut request = |direct| {
        let upstream = get(direct);
        async move {
            let response = tokio::time::timeout_at(deadline, upstream).await
                .map_err(|_| "媒体请求超时".to_string())??;
            let status = response.status_code;
            if matches!(status, 200 | 206) {
                let valid = if playlist {
                    valid_playlist(status, &response.body)
                } else {
                    valid_segment(status, &response.body)
                };
                if !valid {
                    return Err("媒体内容无效".to_string());
                }
            }
            Ok(response)
        }
    };
    let primary = request(direct);
    tokio::pin!(primary);
    // For segments, a slow but progressing download should not compete with
    // a duplicate of itself. Both routes still share one absolute deadline.
    let mut first = loop {
        match tokio::time::timeout(stagger, &mut primary).await {
            Ok(Ok(response)) if !is_retryable_status(response.status_code) => {
                return Ok((response, preferred));
            }
            Ok(result) => break Some(result),
            Err(_) if !playlist && progress.swap(false, Ordering::Relaxed) => continue,
            Err(_) => break None,
        }
    };

    let alternate = request(!direct);
    tokio::pin!(alternate);
    let mut second = None;
    while first.is_none() || second.is_none() {
        let (result, is_primary) = tokio::select! {
            response = &mut primary, if first.is_none() => (response, true),
            response = &mut alternate, if second.is_none() => (response, false),
        };
        match result {
            Ok(response) if matches!(response.status_code, 200 | 206) => {
                return Ok((response, if is_primary { preferred } else { other }));
            }
            failed if is_primary => first = Some(failed),
            failed => second = Some(failed),
        }
    }
    // Retain the preferred HTTP status when neither route returned video.
    match (first, second) {
        (Some(Ok(response)), _) => Ok((response, preferred)),
        (_, Some(Ok(response))) => Ok((response, other)),
        (Some(Err(a)), Some(Err(b))) => Err(format!("{preferred:?} {a}，{other:?} {b}")),
        _ => unreachable!(),
    }
}

const SEGMENT_ROUTE_BUDGET: Duration = Duration::from_secs(14);

// A route hint belongs to one playlist tree, never to a global host cache.
async fn fetch_with_fallback<F>(
    route: MediaRoute,
    playlist: bool,
    progress: &AtomicBool,
    mut get: impl FnMut(bool) -> F,
) -> Result<(MediaUpstreamResponse, MediaRoute), String>
where
    F: std::future::Future<Output = Result<MediaUpstreamResponse, String>>,
{
    if route == MediaRoute::Default {
        return match get(false).await {
            Ok(first) if !matches!(first.status_code, 502 | 504) => Ok((first, route)),
            _ => get(true).await.map(|res| (res, route)),
        };
    }
    let preferred = if route == MediaRoute::Direct { MediaRoute::Direct } else { MediaRoute::System };
    let budget = if playlist { Duration::from_secs(10) } else { SEGMENT_ROUTE_BUDGET };
    let stagger = Duration::from_millis(if playlist { 1500 } else { 2000 });
    fetch_raced(preferred, playlist, progress, stagger, budget, get).await
}

// Transient failures can switch TLS stacks without changing the signed URL.
#[derive(Default)]
struct FragmentRecovery(std::collections::HashMap<String, std::time::Instant>);

impl FragmentRecovery {
    fn active(&self, origin: &str, now: std::time::Instant) -> bool {
        self.0.get(origin).is_some_and(|until| now < *until)
    }

    fn failed(&mut self, origin: &str, used_recovery: bool, now: std::time::Instant) {
        if used_recovery {
            self.0.remove(origin);
        } else {
            self.0.retain(|_, until| now < *until);
            if self.0.len() < 64 {
                self.0.insert(origin.to_owned(), now + Duration::from_secs(60));
            }
        }
    }
}

fn should_recover_transport(status: Option<u16>) -> bool {
    matches!(status, None | Some(502..=504))
}

// A finished segment can still be too slow to keep playback fed. Both limits
// must be crossed: a large segment may take long at a healthy speed.
fn is_slow_segment(bytes: u64, elapsed: Duration) -> bool {
    elapsed > Duration::from_secs(6) && (bytes as f64) < 100.0 * 1024.0 * elapsed.as_secs_f64()
}

struct MediaRequest<'a> {
    target: &'a str,
    network: std::sync::Arc<network::Network>,
    key: (u64, String),
    hint: MediaRoute,
    playlist: bool,
    segment: bool,
}

impl<'a> MediaRequest<'a> {
    fn new(target: &'a str, query: &str) -> Option<Self> {
        static NEXT_TREE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let url = reqwest::Url::parse(target).ok()?;
        let hint = MediaRoute::from_query(query);
        let playlist = hint == MediaRoute::Auto || extract_query_param(query, "playlist").as_deref() == Some("1")
            || url.path().to_ascii_lowercase().ends_with(".m3u8");
        let parent = extract_query_param(query, "tree").and_then(|s| s.parse::<u64>().ok());
        let segment = parent.is_some() && hint != MediaRoute::Default && !playlist
            && extract_query_param(query, "asset").is_none();
        let tree = parent.unwrap_or_else(|| NEXT_TREE.fetch_add(1, Ordering::Relaxed));
        Some(Self {
            target, network: network::current(), key: (tree, url.origin().ascii_serialization()),
            hint, playlist, segment,
        })
    }

    fn route(&self) -> MediaRoute {
        if self.segment {
            self.network.segment_route(&self.key).unwrap_or(self.hint)
        } else { self.hint }
    }

    fn recovery_key(&self) -> String {
        format!("{}:{}", if self.playlist { "playlist" } else { "fragment" }, self.key.1)
    }

    fn failed(&self, recovery: bool) {
        if self.hint != MediaRoute::Default {
            if let Ok(mut state) = self.network.recovery.lock() {
                state.failed(&self.recovery_key(), recovery, std::time::Instant::now());
            }
        }
    }
}

async fn fetch_media(
    request: &MediaRequest<'_>,
    range_header: Option<&str>,
) -> Result<(MediaUpstreamResponse, MediaRoute), String> {
    let route = request.route();
    let playlist = request.playlist;
    let network = &request.network;
    let auto_playlist = route != MediaRoute::Default && playlist;
    let recovery = route != MediaRoute::Default && network.recovery.lock()
        .is_ok_and(|s| s.active(&request.recovery_key(), std::time::Instant::now()));
    let progress = &AtomicBool::new(false);
    let deadline = tokio::time::Instant::now() + SEGMENT_ROUTE_BUDGET;
    let get = |direct: bool, recovery: bool| async move {
        let pool = match (direct, recovery) {
            (true, true) => &network.direct_ipv4,
            (true, false) => &network.direct_media,
            (false, _) => &network.media[recovery as usize],
        };
        let client = pool.client(60, || match (direct, recovery) {
            (true, true) => direct_ipv4_client(),
            (true, false) => build_client_with_options(true, 25, 8, true, true, false),
            (false, true) => build_client_with_options(false, 25, 8, true, true, false),
            (false, false) => build_client(false, 25),
        }).map_err(|_| "媒体客户端不可用".to_string())?;
        let response = send_media_get(&client, request.target, range_header, auto_playlist, progress).await;
        if response.is_err() { pool.invalidate(); }
        response
    };
    let mut result = fetch_with_fallback(route, playlist, progress, |direct| get(direct, recovery)).await;
    if let Ok((response, _)) = &mut result { response.used_recovery = recovery; }
    let status = result.as_ref().ok().map(|(response, _)| response.status_code);
    if should_recover_transport(status) { request.failed(recovery); }
    // Both normal routes disconnected before we sent headers. Try the existing
    // compatibility client once within the original first-byte budget, rather
    // than making the player receive a local 502 to activate recovery.
    // Neither HTTP responses nor range probes, keys or playlists enter here.
    if result.is_err() && request.segment && range_header.is_none() && !recovery
        && deadline.saturating_duration_since(tokio::time::Instant::now()) >= Duration::from_secs(1)
    {
        if let Ok(Ok(mut response)) = tokio::time::timeout_at(deadline, get(true, true)).await {
            if valid_segment(response.status_code, &response.body) {
                response.used_recovery = true;
                return Ok((response, MediaRoute::Direct));
            }
        }
    }
    result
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

// A tiny bounded peek detects an abandoned loopback request without taking
// ownership of the socket. No upstream download should survive a player seek.
async fn player_disconnected(stream: &TcpStream) {
    loop {
        let mut byte = [0];
        match stream.peek(&mut byte) {
            Ok(0) => return,
            Err(e) if !matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => return,
            _ => tokio::time::sleep(Duration::from_millis(150)).await,
        }
    }
}

async fn forward_media_stream(mut stream: &TcpStream, mut response: MediaUpstreamResponse) -> Result<u64, String> {
    let mut upstream = response.remaining.take().ok_or("没有媒体流")?;
    let mut header = format!(
        "HTTP/1.1 {} {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, OPTIONS\r\nAccess-Control-Allow-Headers: Range, Content-Type\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, X-Wind-Origin\r\nX-Wind-Origin: upstream\r\nAccept-Ranges: bytes\r\nContent-Type: {}\r\nConnection: close\r\n",
        response.status_code, response.reason, response.content_type);
    let chunked = response.content_length.is_none();
    if let Some(length) = response.content_length { header.push_str(&format!("Content-Length: {length}\r\n")); }
    else { header.push_str("Transfer-Encoding: chunked\r\n"); }
    if let Some(range) = response.content_range { header.push_str(&format!("Content-Range: {range}\r\n")); }
    header.push_str("\r\n");
    stream.write_all(header.as_bytes()).map_err(|_| "播放器已关闭")?;
    let write = |mut socket: &TcpStream, data: &[u8]| -> Result<(), String> {
        if data.is_empty() { return Ok(()); }
        if chunked { write!(socket, "{:x}\r\n", data.len()).map_err(|_| "播放器已关闭")?; }
        socket.write_all(data).map_err(|_| "播放器已关闭")?;
        if chunked { socket.write_all(b"\r\n").map_err(|_| "播放器已关闭")?; }
        Ok(())
    };
    write(stream, &response.body)?;
    let mut total = response.body.len() as u64;
    // Keep the disconnect timer alive across reads. Restarting it per chunk
    // repeats a blocking peek (often a whole Windows timer tick) on hot streams.
    let disconnected = player_disconnected(stream);
    tokio::pin!(disconnected);
    loop {
        let next = tokio::select! {
            _ = &mut disconnected => return Err("播放器已关闭".into()),
            result = tokio::time::timeout(Duration::from_secs(12), upstream.chunk()) => {
                result.map_err(|_| "分片传输停滞".to_string())?.map_err(media_request_error)?
            },
        };
        let Some(data) = next else { break; };
        write(stream, &data)?;
        total += data.len() as u64;
    }
    if response.content_length.is_some_and(|expected| expected != total) { return Err("分片响应不完整".into()); }
    if chunked { stream.write_all(b"0\r\n\r\n").map_err(|_| "播放器已关闭")?; }
    let _ = stream.flush();
    Ok(total)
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

    let Some(request) = MediaRequest::new(&target_url, query) else {
        write_http_response(&mut stream, 400, "Bad Request", "text/plain", None, b"Invalid media URL");
        return;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_nodelay(true);
    let started = std::time::Instant::now();
    let result = tauri::async_runtime::block_on(async {
        tokio::select! {
            result = fetch_media(&request, range_header.as_deref()) => result,
            _ = player_disconnected(&stream) => Err("播放器已关闭".into()),
        }
    });

    // Log the host and stage only. Media paths and query parameters can contain signatures.
    let stage = if request.playlist { "播放列表" } else { "分片或密钥" };
    let log_media = |outcome: &str| {
        if let Ok(url) = reqwest::Url::parse(&target_url) {
            append_app_log(&format!("[媒体] {} {stage} {outcome} ({}ms)",
                url.host_str().unwrap_or("unknown"), started.elapsed().as_millis()));
        }
    };
    match result {
        Ok((res, route)) => {
            if res.remaining.is_some() {
                let first_byte_ms = started.elapsed().as_millis();
                let used_recovery = res.used_recovery;
                let learn = request.segment && range_header.is_none() && res.status_code == 200;
                match tauri::async_runtime::block_on(forward_media_stream(&stream, res)) {
                    Ok(bytes) => {
                        if learn {
                            let next = if is_slow_segment(bytes, started.elapsed()) { route.other() } else { route };
                            request.network.prefer_segment(&request.key, next, started);
                        }
                        if started.elapsed() >= Duration::from_secs(2) {
                            log_media(&format!("{route:?} 流式完成 {} KB，首批数据 {first_byte_ms}ms", bytes / 1024));
                        }
                    }
                    Err(reason) if reason != "播放器已关闭" => {
                        request.failed(used_recovery);
                        if learn { request.network.prefer_segment(&request.key, route.other(), started); }
                        log_media(&format!("{route:?} 流式中断 {reason}"));
                    }
                    _ => {},
                }
                // An interrupted response is closed without a successful end marker;
                // never append a second HTTP response or replay bytes after headers.
                return;
            }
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
                    log_media(&format!("{route:?} HTTP {}", res.status_code));
                    let prefix = route.child_prefix(&proxy_base, request.key.0);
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

            let origin = if is_geo_blocked_response(res.status_code, &res.body) {
                "geo-blocked"
            } else {
                "upstream"
            };
            if !matches!(res.status_code, 200 | 206) || lower_ct.contains("text/html") {
                log_media(&format!("{route:?} {origin} HTTP {}", res.status_code));
            } else if started.elapsed() >= Duration::from_secs(2) {
                log_media(&format!("{route:?} 慢响应 HTTP {} ({} KB)", res.status_code, res.body.len() / 1024));
            }
            write_marked_response(
                &mut stream,
                res.status_code,
                res.reason,
                &res.content_type,
                res.content_range.as_deref(),
                &res.body,
                origin,
            );
        }
        Err(reason) => {
            if reason == "播放器已关闭" { return; }
            log_media(&reason);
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

struct UpdateProgress {
    stage: &'static str,
    percent: u8,
    downloaded: u64,
    total: Option<u64>,
    speed_bps: u64,
    message: String,
    error: Option<String>,
    logs: Vec<String>,
    started_at: std::time::Instant,
    log_file: String,
}

impl UpdateProgress {
    fn new() -> Self {
        Self {
            stage: "idle",
            percent: 0,
            downloaded: 0,
            total: None,
            speed_bps: 0,
            message: String::new(),
            error: None,
            logs: Vec::new(),
            started_at: std::time::Instant::now(),
            log_file: update_log_file_path().to_string_lossy().into_owned(),
        }
    }

    fn elapsed_tag(&self) -> String {
        let secs = self.started_at.elapsed().as_secs();
        format!("[{:02}:{:02}]", secs / 60, secs % 60)
    }

    fn push_log(&mut self, msg: String) {
        let line = format!("{} {msg}", self.elapsed_tag());
        append_update_log_file(&line);
        if self.logs.len() >= 80 {
            self.logs.remove(0);
        }
        self.logs.push(line);
    }
}

fn resolve_writable_log_path(file_name: &str) -> std::path::PathBuf {
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    {
        let candidate = exe_dir.join(file_name);
        if std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&candidate)
            .is_ok()
        {
            return candidate;
        }
    }
    std::env::temp_dir().join(file_name)
}

fn app_log_file_path() -> &'static std::path::PathBuf {
    static PATH: OnceLock<std::path::PathBuf> = OnceLock::new();
    PATH.get_or_init(|| resolve_writable_log_path("wind-movie.log"))
}

fn update_log_file_path() -> std::path::PathBuf {
    static PATH: OnceLock<std::path::PathBuf> = OnceLock::new();
    PATH.get_or_init(|| resolve_writable_log_path("wind-movie-update.log"))
        .clone()
}

fn format_log_timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let hh = sod / 3600;
    let mm = (sod % 3600) / 60;
    let ss = sod % 60;
    format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}Z")
}

fn app_log_store() -> &'static std::sync::Mutex<Vec<String>> {
    static STORE: OnceLock<std::sync::Mutex<Vec<String>>> = OnceLock::new();
    STORE.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

fn append_app_log(msg: &str) {
    // Concurrent sources must not interleave writes to the same line.
    static LOG_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writer = LOG_WRITE.lock().ok();
    let line = format!("[{}] {msg}", format_log_timestamp());
    if let Ok(mut buf) = app_log_store().lock() {
        if buf.len() >= 150 {
            let drain_count = buf.len() + 1 - 150;
            buf.drain(0..drain_count);
        }
        buf.push(line.clone());
    }
    let path = app_log_file_path();
    let too_large = std::fs::metadata(path)
        .map(|m| m.len() > 512 * 1024)
        .unwrap_or(false);
    if too_large {
        let _ = std::fs::write(path, "=== wind-movie log rotated ===\n");
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{line}");
    }
}

fn read_tail_lines(path: &std::path::Path, max_lines: usize) -> Vec<String> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<String> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect();
    if lines.len() > max_lines {
        let drop_count = lines.len() - max_lines;
        lines.drain(0..drop_count);
    }
    lines
}

fn append_update_log_file(line: &str) {
    let path = update_log_file_path();
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{line}");
    }
}

fn update_progress_store() -> &'static std::sync::Mutex<UpdateProgress> {
    static STORE: OnceLock<std::sync::Mutex<UpdateProgress>> = OnceLock::new();
    STORE.get_or_init(|| std::sync::Mutex::new(UpdateProgress::new()))
}

fn format_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{} KB", (bytes + 512) / 1024)
    } else {
        format!("{bytes} B")
    }
}

fn download_percent(downloaded: u64, total: Option<u64>) -> u8 {
    match total {
        Some(t) if t > 0 => {
            let ratio = (downloaded.min(t) as f64) / (t as f64);
            (10.0 + ratio * 70.0).round().clamp(10.0, 80.0) as u8
        }
        _ => {
            let mb = downloaded as f64 / (1024.0 * 1024.0);
            (10.0 + (mb * 5.0).min(65.0)).round().clamp(10.0, 75.0) as u8
        }
    }
}

fn reset_update_progress(stage: &'static str, message: &str) {
    let path = update_log_file_path();
    let _ = std::fs::write(&path, format!("=== wind-movie update log (v{}) ===\n", env!("CARGO_PKG_VERSION")));
    append_app_log(&format!("[更新] {message}"));
    if let Ok(mut state) = update_progress_store().lock() {
        state.stage = stage;
        state.percent = 2;
        state.downloaded = 0;
        state.total = None;
        state.speed_bps = 0;
        state.message = message.to_string();
        state.error = None;
        state.logs.clear();
        state.started_at = std::time::Instant::now();
        state.log_file = path.to_string_lossy().into_owned();
        state.push_log(message.to_string());
    }
}

fn log_update_step(stage: &'static str, percent: u8, message: impl Into<String>) {
    let msg = message.into();
    if let Ok(mut state) = update_progress_store().lock() {
        state.stage = stage;
        state.percent = percent.max(state.percent).min(100);
        state.message = msg.clone();
        state.push_log(msg);
    }
}

fn append_update_info_log(message: impl Into<String>) {
    let msg = message.into();
    if let Ok(mut state) = update_progress_store().lock() {
        state.push_log(msg);
    }
}

fn set_update_download_metrics(
    downloaded: u64,
    total: Option<u64>,
    speed_bps: u64,
    message: String,
    log_line: Option<String>,
) {
    if let Ok(mut state) = update_progress_store().lock() {
        state.stage = "downloading";
        state.downloaded = downloaded;
        state.total = total;
        state.speed_bps = speed_bps;
        state.percent = download_percent(downloaded, total);
        state.message = message;
        if let Some(line) = log_line {
            state.push_log(line);
        }
    }
}

fn fail_update_progress(err: &str) {
    append_app_log(&format!("[更新] FAIL {err}"));
    if let Ok(mut state) = update_progress_store().lock() {
        state.stage = "error";
        state.speed_bps = 0;
        state.error = Some(err.to_string());
        state.message = err.to_string();
        state.push_log(format!("失败：{err}"));
    }
}

fn sanitize_stderr(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let compact = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let shortened: String = compact.chars().take(160).collect();
    shortened
}

#[tauri::command]
fn get_desktop_update_progress() -> serde_json::Value {
    match update_progress_store().lock() {
        Ok(state) => serde_json::json!({
            "stage": state.stage,
            "percent": state.percent,
            "downloaded": state.downloaded,
            "total": state.total,
            "speedBps": state.speed_bps,
            "message": state.message,
            "error": state.error,
            "logs": state.logs,
            "logFile": state.log_file,
        }),
        Err(_) => serde_json::json!({
            "stage": "error",
            "percent": 0,
            "downloaded": 0,
            "total": null,
            "speedBps": 0,
            "message": "更新状态读取失败",
            "error": "更新状态读取失败",
            "logs": [],
            "logFile": null,
        }),
    }
}

#[tauri::command]
fn get_app_logs() -> serde_json::Value {
    let app_path = app_log_file_path();
    let update_path = update_log_file_path();
    let mut app_lines = read_tail_lines(app_path, 150);
    if app_lines.is_empty() {
        if let Ok(buf) = app_log_store().lock() {
            app_lines = buf.clone();
        }
    }
    let update_lines = read_tail_lines(&update_path, 120);
    serde_json::json!({
        "logFile": app_path.to_string_lossy(),
        "lines": app_lines,
        "updateLogFile": update_path.to_string_lossy(),
        "updateLines": update_lines,
    })
}

#[tauri::command]
fn clear_app_logs() -> Result<(), String> {
    if let Ok(mut buf) = app_log_store().lock() {
        buf.clear();
    }
    let path = app_log_file_path();
    std::fs::write(path, "").map_err(|e| format!("清空日志失败: {e}"))?;
    Ok(())
}

fn build_update_http_client_opts(
    disable_proxy: bool,
    native_tls: bool,
    http1_only: bool,
    connect_secs: u64,
    read_secs: u64,
    timeout_secs: u64,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(connect_secs))
        .read_timeout(Duration::from_secs(read_secs))
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::limited(8))
        .user_agent(format!("wind-movie/{}", env!("CARGO_PKG_VERSION")));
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
        .map_err(|e| format!("初始化更新客户端失败: {}", format_error_chain(&e)))
}

fn parse_certutil_sha256(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let compact: String = line.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        if compact.len() == 64 && compact.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(compact.to_ascii_lowercase());
        }
    }
    None
}

#[cfg(target_os = "windows")]
#[derive(Clone)]
struct CachedUpdateAsset {
    version: String,
    filename: String,
    url: String,
    asset_id: Option<u64>,
    sha256: String,
    cached_at: std::time::Instant,
}

#[cfg(target_os = "windows")]
fn cached_update_asset_store() -> &'static std::sync::Mutex<Option<CachedUpdateAsset>> {
    static CACHE: OnceLock<std::sync::Mutex<Option<CachedUpdateAsset>>> = OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(target_os = "windows")]
fn save_cached_update_asset(asset: CachedUpdateAsset) {
    if let Ok(mut slot) = cached_update_asset_store().lock() {
        *slot = Some(asset);
    }
}

#[cfg(target_os = "windows")]
fn take_fresh_cached_update_asset(version: &str, filename: &str) -> Option<CachedUpdateAsset> {
    let slot = cached_update_asset_store().lock().ok()?;
    let cached = slot.as_ref()?;
    if cached.cached_at.elapsed() < Duration::from_secs(600)
        && cached.version == version
        && cached.filename == filename
    {
        return Some(cached.clone());
    }
    None
}

const UPDATE_ROUTES: [(&str, bool, bool, bool); 4] = [
    ("系统代理", false, false, false),
    ("直连", true, false, false),
    ("系统TLS代理", false, true, true),
    ("系统TLS直连", true, true, true),
];

async fn fetch_latest_github_release(log_steps: bool) -> Result<serde_json::Value, String> {
    let mut errors: Vec<String> = Vec::with_capacity(4);
    for (idx, (label, disable_proxy, native_tls, http1_only)) in UPDATE_ROUTES.iter().enumerate() {
        if log_steps {
            append_update_info_log(format!("请求 GitHub 发布信息（方式 {}/4：{label}）…", idx + 1));
        }
        let client = match build_update_http_client_opts(
            *disable_proxy,
            *native_tls,
            *http1_only,
            5,
            8,
            12,
        ) {
            Ok(c) => c,
            Err(e) => {
                errors.push(format!("{label}:{e}"));
                continue;
            }
        };
        let resp = match client
            .get(GITHUB_RELEASE_API_LATEST)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                let reason = format_reqwest_error(&e);
                if log_steps {
                    append_update_info_log(format!("{label}失败：{reason}"));
                }
                errors.push(format!("{label}:{reason}"));
                continue;
            }
        };
        let status = resp.status();
        if !status.is_success() {
            let reason = format!("HTTP {}", status.as_u16());
            if log_steps {
                append_update_info_log(format!("{label}返回 {reason}"));
            }
            errors.push(format!("{label}:{reason}"));
            if !is_retryable_status(status.as_u16()) {
                return Err(format!("GitHub 接口返回 {reason}"));
            }
            continue;
        }
        let text = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                let reason = format_reqwest_error(&e);
                if log_steps {
                    append_update_info_log(format!("{label}读取响应失败：{reason}"));
                }
                errors.push(format!("{label}:读取失败({reason})"));
                continue;
            }
        };
        return serde_json::from_str::<serde_json::Value>(&text)
            .map_err(|e| format!("解析 GitHub 版本清单失败: {e}"));
    }

    Err(format!("获取最新版本信息失败（{}）", errors.join("；")))
}

fn find_release_asset<'a>(
    release: &'a serde_json::Value,
    expected_name: &str,
) -> Option<(&'a str, String, Option<u64>)> {
    let assets = release.get("assets")?.as_array()?;
    for asset in assets {
        let name = asset.get("name").and_then(|v| v.as_str())?;
        if name == expected_name {
            let url = asset.get("browser_download_url").and_then(|v| v.as_str())?;
            let digest = extract_expected_sha256(asset.get("digest").and_then(|v| v.as_str()))?;
            let asset_id = asset.get("id").and_then(|id| id.as_u64()).filter(|id| *id > 0);
            return Some((url, digest, asset_id));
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

fn valid_update_range(range: Option<&str>, offset: u64, expected: Option<u64>, size: Option<u64>) -> bool {
    let Some(len) = expected else { return false };
    if offset == 0 || offset >= len || size.is_some_and(|n| n != len - offset) {
        return false;
    }
    let exact = format!("bytes {offset}-{}/{len}", len - 1);
    range == Some(exact.as_str())
}

fn update_download_request(
    client: &reqwest::Client,
    browser: &reqwest::Url,
    asset_id: Option<u64>,
    offset: u64,
) -> reqwest::RequestBuilder {
    // Never take an alternate URL from the manifest. Only the selected asset's
    // numeric ID is used, and both paths must pass the same official SHA-256.
    let mut request = match asset_id {
        Some(id) => client.get(format!(
            "https://api.github.com/repos/niefeng712/wind-movie/releases/assets/{id}"
        )).header("Accept", "application/octet-stream"),
        None => client.get(browser.clone()),
    }.header("Accept-Encoding", "identity");
    if offset > 0 {
        request = request.header("Range", format!("bytes={offset}-"));
    }
    request
}

#[cfg(target_os = "windows")]
async fn download_update_file(
    url: &reqwest::Url,
    asset_id: Option<u64>,
    dest: &std::path::Path,
) -> Result<u64, String> {
    // Alternate GitHub's two official entry points early. Keep all four
    // browser routes available if the public API is rate limited or unavailable.
    let attempts = [
        (3usize, false), (0, true), (1, false),
        (3, true), (0, false), (2, false),
    ].into_iter().filter(|&(_, api)| !api || asset_id.is_some()).collect::<Vec<_>>();
    let count = attempts.len();
    let mut errors: Vec<String> = Vec::with_capacity(count);
    let mut offset = 0u64;
    let mut expected = None;
    // Only resume inside this update, for the same immutable release asset.
    for (idx, (route_idx, api)) in attempts.into_iter().enumerate() {
        let (route, disable_proxy, native_tls, http1_only) = &UPDATE_ROUTES[route_idx];
        let endpoint = if api { "GitHub API" } else { "GitHub Release" };
        let label = format!("{endpoint} · {route}");
        set_update_download_metrics(
            offset,
            expected,
            0,
            format!("正在连接下载服务器（方式 {}/{count}：{label}）…", idx + 1),
            Some(format!("开始下载（方式 {}/{count}：{label}）…", idx + 1)),
        );
        let client = match build_update_http_client_opts(
            *disable_proxy,
            *native_tls,
            *http1_only,
            if idx < 2 { 5 } else { 9 },
            12,
            if idx + 1 == count || api { 300 } else { 90 },
        ) {
            Ok(c) => c,
            Err(e) => {
                errors.push(format!("{label}:{e}"));
                append_update_info_log(format!("{label}初始化失败：{e}"));
                continue;
            }
        };

        let request = update_download_request(&client, url, if api { asset_id } else { None }, offset);
        let mut resp = match request.send().await {
            Ok(r) => r,
            Err(e) => {
                let reason = format_reqwest_error(&e);
                errors.push(format!("{label}:{reason}"));
                append_update_info_log(format!("{label}连接失败：{reason}，准备切换下一种方式…"));
                continue;
            }
        };

        let status = resp.status();
        if offset > 0 && status.as_u16() == 416 {
            offset = 0;
            expected = None;
            errors.push(format!("{label}:无法续传"));
            continue;
        }
        if !status.is_success() {
            let reason = format!("HTTP {}", status.as_u16());
            errors.push(format!("{label}:{reason}"));
            append_update_info_log(format!("{label}返回 {reason}"));
            // An API-specific HTTP error must not suppress the browser fallback.
            continue;
        }
        let content_type = resp.headers().get("content-type")
            .and_then(|h| h.to_str().ok()).unwrap_or("").to_ascii_lowercase();
        if content_type.contains("json") || content_type.starts_with("text/html") {
            errors.push(format!("{label}:未返回安装包"));
            append_update_info_log(format!("{label}未返回安装包，保留已有下载进度"));
            continue;
        }

        if status.as_u16() == 206 {
            let range = resp.headers().get("content-range").and_then(|v| v.to_str().ok());
            if !valid_update_range(range, offset, expected, resp.content_length()) {
                errors.push(format!("{label}:续传范围不符"));
                offset = 0;
                expected = None;
                continue;
            }
            append_update_info_log(format!("{label}从 {} 续传", format_bytes(offset)));
        } else if status.as_u16() == 200 {
            offset = 0;
            expected = resp.content_length();
        } else {
            errors.push(format!("{label}:非预期更新响应"));
            continue;
        }
        let total_len = expected;
        if let Some(len) = total_len {
            if len > MAX_UPDATE_BYTES {
                return Err("更新包体积超出安全限制".to_string());
            }
            append_update_info_log(format!("{label}已连接，文件大小：{}", format_bytes(len)));
        } else {
            append_update_info_log(format!("{label}已连接，开始接收数据…"));
        }

        let mut file = if offset > 0 {
            std::fs::OpenOptions::new().append(true).open(dest)
        } else {
            std::fs::File::create(dest)
        }.map_err(|e| format!("创建临时文件失败: {e}"))?;
        let attempt_started = std::time::Instant::now();
        let mut last_ui_tick = std::time::Instant::now();
        let mut last_milestone: u8 = 0;
        let mut total: u64 = offset;
        let mut chunk_err: Option<String> = None;

        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    total = total.saturating_add(chunk.len() as u64);
                    if total > MAX_UPDATE_BYTES {
                        drop(file);
                        let _ = std::fs::remove_file(dest);
                        return Err("更新包体积超出安全限制".to_string());
                    }
                    if let Err(e) = file.write_all(&chunk) {
                        drop(file);
                        let _ = std::fs::remove_file(dest);
                        return Err(format!("写入临时文件失败: {e}"));
                    }
                    let elapsed = attempt_started.elapsed().as_secs_f64().max(0.05);
                    let speed_bps = ((total - offset) as f64 / elapsed) as u64;
                    if !api && idx + 1 < count
                        && elapsed >= 6.0
                        && speed_bps < 128 * 1024
                        && total_len.map_or(true, |len| len.saturating_sub(total) > 512 * 1024)
                    {
                        chunk_err = Some(format!("下载过慢({}/s)", format_bytes(speed_bps)));
                        break;
                    }
                    let milestone = match total_len {
                        Some(len) if len > 0 => (((total.min(len) * 100) / len) / 20) as u8 * 20,
                        _ => ((total / (2 * 1024 * 1024)) * 20).min(100) as u8,
                    };
                    let hit_milestone = milestone >= 20 && milestone > last_milestone;
                    if hit_milestone || last_ui_tick.elapsed() >= Duration::from_millis(150) {
                        if hit_milestone {
                            last_milestone = milestone;
                        }
                        last_ui_tick = std::time::Instant::now();
                        let summary = match total_len {
                            Some(len) if len > 0 => {
                                let raw_pct = ((total.min(len) * 100) / len) as u8;
                                format!(
                                    "正在下载：{}/{}（{}%）· {}/s",
                                    format_bytes(total),
                                    format_bytes(len),
                                    raw_pct,
                                    format_bytes(speed_bps)
                                )
                            }
                            _ => format!(
                                "正在下载：{} · {}/s",
                                format_bytes(total),
                                format_bytes(speed_bps)
                            ),
                        };
                        let log_line = if hit_milestone {
                            Some(format!("{label} {summary}"))
                        } else {
                            None
                        };
                        set_update_download_metrics(total, total_len, speed_bps, summary, log_line);
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    chunk_err = Some(format_reqwest_error(&e));
                    break;
                }
            }
        }

        if expected.is_some_and(|len| total != len) && chunk_err.is_none() {
            chunk_err = Some("下载长度不符".to_string());
        }
        if let Some(reason) = chunk_err {
            drop(file);
            offset = if expected.is_some_and(|len| total < len) { total } else { 0 };
            errors.push(format!("{label}:下载中断({reason})"));
            append_update_info_log(format!("{label}下载中断：{reason}，准备切换下一种方式…"));
            continue;
        }

        if let Err(e) = file.flush() {
            drop(file);
            let _ = std::fs::remove_file(dest);
            return Err(format!("保存更新包失败: {e}"));
        }
        drop(file);

        if total < MIN_UPDATE_BYTES {
            offset = 0;
            expected = None;
            let _ = std::fs::remove_file(dest);
            errors.push(format!("{label}:文件不完整({})", format_bytes(total)));
            append_update_info_log(format!(
                "{label}下载的文件过小（{}），准备重试…",
                format_bytes(total)
            ));
            continue;
        }

        let elapsed = attempt_started.elapsed().as_secs_f64().max(0.05);
        let speed_bps = ((total - offset) as f64 / elapsed) as u64;
        set_update_download_metrics(
            total,
            Some(total),
            speed_bps,
            format!("下载完成：{}（平均 {}/s）", format_bytes(total), format_bytes(speed_bps)),
            Some(format!(
                "下载完成（{label}）：{}，耗时 {:.1} 秒",
                format_bytes(total),
                elapsed
            )),
        );
        return Ok(total);
    }

    Err(format!("下载更新包失败（{}）", errors.join("；")))
}

#[cfg(target_os = "windows")]
fn verify_file_sha256(path: &std::path::Path, expected_hex: &str) -> Result<&'static str, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // Fast path: Windows built-in certutil.exe (~0.1s, avoids PowerShell cold start)
    if let Ok(output) = std::process::Command::new("certutil.exe")
        .args(["-hashfile"])
        .arg(path)
        .arg("SHA256")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(actual) = parse_certutil_sha256(&text) {
                if actual != expected_hex {
                    return Err("更新包 SHA-256 校验不一致，已拒绝更新".to_string());
                }
                return Ok("certutil");
            }
        }
    }

    // Fallback: PowerShell Get-FileHash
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
        let detail = sanitize_stderr(&output.stderr);
        if detail.is_empty() {
            return Err("校验更新包 SHA-256 失败".to_string());
        }
        return Err(format!("校验更新包 SHA-256 失败：{detail}"));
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
    Ok("powershell")
}

#[cfg(target_os = "windows")]
fn extract_portable_exe(
    zip_path: &std::path::Path,
    stage_dir: &std::path::Path,
) -> Result<(std::path::PathBuf, &'static str), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let exe_path = stage_dir.join("wind-movie.exe");
    let mut method = "powershell";

    // Fast path: Windows 10/11 built-in bsdtar (~0.15s vs 3-8s Expand-Archive)
    let tar_ok = std::process::Command::new("tar.exe")
        .arg("-xf")
        .arg(zip_path)
        .arg("-C")
        .arg(stage_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| o.status.success() && exe_path.is_file())
        .unwrap_or(false);

    if tar_ok {
        method = "tar";
    } else {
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
            let detail = sanitize_stderr(&output.stderr);
            if detail.is_empty() {
                return Err("解压便携更新包失败".to_string());
            }
            return Err(format!("解压便携更新包失败：{detail}"));
        }
    }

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
    Ok((exe_path, method))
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
    let log_file = update_log_file_path();
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$pidNum = [int]$env:WM_PID
$target = $env:WM_TARGET_EXE
$newExe = $env:WM_NEW_EXE
$tmpDir = $env:WM_TMP_DIR
$logFile = $env:WM_LOG_FILE
function Write-Log($m) {
    if ($logFile) { Add-Content -LiteralPath $logFile -Value ("[helper] " + $m) -Encoding UTF8 }
}
$backup = "$target.old"
Write-Log "waiting for pid $pidNum to exit"
for ($i = 0; $i -lt 150; $i++) {
    if (-not (Get-Process -Id $pidNum -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 100
}
Start-Sleep -Milliseconds 100
$replaced = $false
for ($i = 0; $i -lt 40; $i++) {
    try {
        if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $backup -Force }
        Copy-Item -LiteralPath $newExe -Destination $target -Force
        $replaced = $true
        Write-Log "replace succeeded"
        break
    } catch {
        Write-Log ("replace retry " + ($i + 1) + ": " + $_.Exception.Message)
        if (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
            Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 150
    }
}
if ($replaced) {
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath $target -WorkingDirectory (Split-Path -Parent $target) | Out-Null
    Write-Log "relaunched target"
} elseif (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
    Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath $target -WorkingDirectory (Split-Path -Parent $target) | Out-Null
    Write-Log "rolled back and relaunched previous target"
} else {
    Write-Log "replace failed"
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
        .env("WM_LOG_FILE", log_file)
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
    let log_file = update_log_file_path();
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$pidNum = [int]$env:WM_PID
$target = $env:WM_TARGET_EXE
$installer = $env:WM_INSTALLER
$tmpDir = $env:WM_TMP_DIR
$logFile = $env:WM_LOG_FILE
function Write-Log($m) {
    if ($logFile) { Add-Content -LiteralPath $logFile -Value ("[helper] " + $m) -Encoding UTF8 }
}
Write-Log "waiting for pid $pidNum to exit"
for ($i = 0; $i -lt 150; $i++) {
    if (-not (Get-Process -Id $pidNum -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 100
}
Start-Sleep -Milliseconds 100
$proc = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
if ($proc) {
    Write-Log ("silent installer exit code: " + $proc.ExitCode)
} else {
    Write-Log "silent installer failed to start"
}
if ($proc -and $proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $target)) {
    Start-Process -FilePath $target -WorkingDirectory (Split-Path -Parent $target) | Out-Null
    Write-Log "relaunched installed target"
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
        .env("WM_LOG_FILE", log_file)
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

    let release = fetch_latest_github_release(false).await?;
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
            Some((url, digest, asset_id)) if validate_windows_update_asset_url(url, tag, &expected_name).is_ok() => {
                save_cached_update_asset(CachedUpdateAsset {
                    version: latest.to_string(),
                    filename: expected_name.clone(),
                    url: url.to_string(),
                    asset_id,
                    sha256: digest,
                    cached_at: std::time::Instant::now(),
                });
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
    reset_update_progress("preparing", &format!("开始准备更新至 v{target_ver}"));

    if parse_semver(&target_ver).is_none() {
        let err = "无效的目标版本号".to_string();
        fail_update_progress(&err);
        return Err(err);
    }
    if !is_version_newer(&target_ver, env!("CARGO_PKG_VERSION")) {
        let err = "当前已是该版本或更新版本".to_string();
        fail_update_progress(&err);
        return Err(err);
    }

    if has_signing_pubkey() {
        log_update_step("checking", 10, "正在校验签名更新清单…");
        let update = match desktop_release(&app).await {
            Ok(Some(u)) if u.version.trim_start_matches(['v', 'V']) == target_ver => u,
            Ok(_) => {
                let err = "版本已变化，请重新检查更新".to_string();
                fail_update_progress(&err);
                return Err(err);
            }
            Err(err) => {
                fail_update_progress(&err);
                return Err(err);
            }
        };
        log_update_step("downloading", 35, "正在下载签名更新包…");
        let bytes = match update.download(|_, _| {}, || {}).await {
            Ok(b) => b,
            Err(e) => {
                let err = format!("下载或签名校验失败：{e}");
                fail_update_progress(&err);
                return Err(err);
            }
        };
        log_update_step("applying", 95, "正在应用更新并准备重启…");
        if let Err(e) = update.install(bytes) {
            let err = format!("无法应用更新：{e}");
            fail_update_progress(&err);
            return Err(err);
        }
        log_update_step("done", 100, "更新完成，正在重启…");
        app.restart();
    }

    #[cfg(target_os = "windows")]
    {
        let result: Result<(), String> = async {
            let exe_path =
                std::env::current_exe().map_err(|e| format!("无法定位当前程序路径: {e}"))?;
            let nsis = is_nsis_installed(&exe_path);
            let mode_label = if nsis { "安装版（静默覆盖）" } else { "便携版（直接替换）" };
            log_update_step("preparing", 4, format!("已识别运行模式：{mode_label}"));
            if !nsis {
                append_update_info_log("正在检查当前程序目录写入权限…");
                ensure_dir_writable(&exe_path)?;
                append_update_info_log("程序目录写入权限正常");
            }

            let expected_name = if nsis {
                format!("wind-movie-v{target_ver}-windows-x64-setup.exe")
            } else {
                format!("wind-movie-v{target_ver}-windows-x64-portable.zip")
            };

            let (url, expected_sha256, asset_id) = if let Some(cached) =
                take_fresh_cached_update_asset(&target_ver, &expected_name)
            {
                let validated = validate_windows_update_asset_url(
                    &cached.url,
                    &format!("v{target_ver}"),
                    &expected_name,
                )?;
                log_update_step("checking", 8, format!("复用已校验的官方更新信息：{expected_name}"));
                (validated, cached.sha256, cached.asset_id)
            } else {
                log_update_step("checking", 6, "正在获取官方最新 Release 与 SHA-256 校验信息…");
                let release = fetch_latest_github_release(true).await?;
                let tag = release
                    .get("tag_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let latest = tag.trim_start_matches(['v', 'V']);
                if latest != target_ver {
                    return Err("最新版本已变化，请重新检查更新".to_string());
                }

                let (raw_url, expected_sha256, asset_id) = find_release_asset(&release, &expected_name)
                    .ok_or_else(|| "当前版本缺少可用的更新包或官方 SHA-256 校验信息".to_string())?;
                let url = validate_windows_update_asset_url(raw_url, tag, &expected_name)?;
                log_update_step("checking", 8, format!("已锁定官方更新包：{expected_name}"));
                (url, expected_sha256, asset_id)
            };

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
            if let Err(err) = download_update_file(&url, asset_id, &pkg_path).await {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Err(err);
            }

            log_update_step("verifying", 85, "正在校验更新包 SHA-256…");
            let verify_started = std::time::Instant::now();
            let verify_method = match verify_file_sha256(&pkg_path, &expected_sha256) {
                Ok(m) => m,
                Err(err) => {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    return Err(err);
                }
            };
            append_update_info_log(format!(
                "SHA-256 官方校验通过（{verify_method}，{:.2} 秒）",
                verify_started.elapsed().as_secs_f64()
            ));

            if nsis {
                log_update_step("applying", 96, "正在启动后台静默安装进程…");
                if let Err(err) = spawn_silent_installer_helper(&tmp_dir, &pkg_path, &exe_path) {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    return Err(err);
                }
            } else {
                log_update_step("extracting", 92, "正在解压便携更新包并检查程序格式…");
                let extract_started = std::time::Instant::now();
                let stage_dir = tmp_dir.join("extracted");
                if let Err(e) = std::fs::create_dir_all(&stage_dir) {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    return Err(format!("创建解压目录失败: {e}"));
                }
                let (new_exe, extract_method) = match extract_portable_exe(&pkg_path, &stage_dir) {
                    Ok(p) => p,
                    Err(err) => {
                        let _ = std::fs::remove_dir_all(&tmp_dir);
                        return Err(err);
                    }
                };
                append_update_info_log(format!(
                    "解压并校验 MZ 完成（{extract_method}，{:.2} 秒）",
                    extract_started.elapsed().as_secs_f64()
                ));
                log_update_step("applying", 97, "正在启动后台替换进程并准备重启…");
                if let Err(err) = spawn_portable_replace_helper(&tmp_dir, &new_exe, &exe_path) {
                    let _ = std::fs::remove_dir_all(&tmp_dir);
                    return Err(err);
                }
            }

            log_update_step("done", 100, "准备完成，程序即将自动退出并重启至新版本…");
            Ok(())
        }
        .await;

        if let Err(err) = result {
            fail_update_progress(&err);
            return Err(err);
        }
        app.exit(0);
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let err = "当前系统未配置更新签名，请前往 GitHub 官方发布页下载更新包".to_string();
        fail_update_progress(&err);
        Err(err)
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

// Record a best-effort snapshot on startup and after a failed API request.
// Do not collect proxy addresses, interface names or media URLs.
#[cfg(target_os = "windows")]
fn log_network_snapshot() {
    use std::os::windows::process::CommandExt;
    static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    let Ok(mut last) = LAST.lock() else { return };
    if last.is_some_and(|at| at.elapsed() < Duration::from_secs(30)) { return; }
    *last = Some(std::time::Instant::now());
    std::thread::spawn(|| {
        let Some(root) = std::env::var_os("SystemRoot") else { return };
        let ps = std::path::PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let result = std::process::Command::new(ps)
            .args(["-NoProfile", "-NonInteractive", "-Command", r#"
                $ErrorActionPreference='Stop'
                $p=(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings').ProxyEnable
                $t=@([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object {
                    $_.OperationalStatus -eq 'Up' -and $_.Name -match 'throne.*tun'
                }).Count
                Write-Output ("{0},{1}" -f [int]($p -eq 1),[int]($t -gt 0))
            "#])
            .creation_flags(0x0800_0000)
            .output();
        let flags = result.ok().filter(|r| r.status.success())
            .map(|r| String::from_utf8_lossy(&r.stdout).trim().to_owned());
        let snapshot = match flags.as_deref() {
            Some("0,0") => "系统手动代理关，未检测到活动 Throne TUN",
            Some("0,1") => "系统手动代理关，Throne TUN 开",
            Some("1,0") => "系统手动代理开，未检测到活动 Throne TUN",
            Some("1,1") => "系统手动代理开，Throne TUN 开",
            _ => "状态未知",
        };
        append_app_log(&format!("[网络] {snapshot}"));
    });
}

fn has_proxy_env_var() -> bool {
    ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]
        .iter()
        .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false))
}

fn main() {
    append_app_log(&format!(
        "应用启动 v{} (代理环境变量: {} | 日志: {})",
        env!("CARGO_PKG_VERSION"),
        if has_proxy_env_var() { "有" } else { "无" },
        app_log_file_path().display()
    ));
    #[cfg(target_os = "windows")]
    log_network_snapshot();
    start_local_media_proxy();
    tauri::Builder::default()
        .plugin(
            tauri_plugin_updater::Builder::new()
                .pubkey(option_env!("WIND_UPDATER_PUBLIC_KEY").unwrap_or("").trim())
                .build(),
        )
        .manage(FeedCancels::default())
        .manage(dlna::Renderers::default())
        .manage(player_dock::Dock::default())
        .invoke_handler(tauri::generate_handler![
            player_dock::set_player_dock,
            dlna::dlna_discover,
            dlna::dlna_command,
            cancel_feed,
            network_revision,
            native_fetch_text,
            save_json_file,
            log_webview_result,
            get_local_media_proxy_base,
            check_desktop_update,
            apply_desktop_update,
            get_desktop_update_progress,
            get_app_logs,
            clear_app_logs,
            open_external_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running wind-movie desktop app");
}

#[cfg(test)]
mod updater_tests {
    use super::*;

    #[test]
    fn github_alternate_uses_the_selected_asset_id_and_preserves_range() {
        let digest = "a".repeat(64);
        let release = serde_json::json!({"assets": [
            {"name":"other.exe", "id":1},
            {"name":"app.zip", "id":42, "url":"https://example.invalid/not-used",
             "browser_download_url":"https://github.com/niefeng712/wind-movie/releases/download/v1.0.0/app.zip",
             "digest":format!("sha256:{digest}")}
        ]});
        let (url, hash, asset_id) = find_release_asset(&release, "app.zip").unwrap();
        let browser = validate_windows_update_asset_url(url, "v1.0.0", "app.zip").unwrap();
        assert_eq!(hash, digest);
        let client = reqwest::Client::new();
        let request = update_download_request(&client, &browser, asset_id, 123).build().unwrap();
        assert_eq!(request.url().as_str(), "https://api.github.com/repos/niefeng712/wind-movie/releases/assets/42");
        assert_eq!(request.headers()["accept"], "application/octet-stream");
        assert_eq!(request.headers()["range"], "bytes=123-");
        let original = update_download_request(&client, &browser, None, 0).build().unwrap();
        assert_eq!(original.url(), &browser);
        assert!(!original.headers().contains_key("range"));
    }

    #[test]
    fn malformed_asset_id_never_becomes_a_download_url() {
        let mut release = serde_json::json!({"assets":[{"name":"app.exe",
            "browser_download_url":"https://github.com/niefeng712/wind-movie/releases/download/v1.0.0/app.exe",
            "digest":format!("sha256:{}", "c".repeat(64))
        }]});
        for id in [serde_json::json!(0), serde_json::json!("../bad"), serde_json::Value::Null] {
            release["assets"][0]["id"] = id;
            assert_eq!(find_release_asset(&release, "app.exe").unwrap().2, None);
        }
        release["assets"][0]["digest"] = serde_json::Value::Null;
        assert!(find_release_asset(&release, "app.exe").is_none());
    }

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

    #[test]
    fn formats_update_bytes_and_percent() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(2048), "2 KB");
        assert_eq!(format_bytes(10 * 1024 * 1024), "10.0 MB");
        assert_eq!(download_percent(0, Some(100)), 10);
        assert_eq!(download_percent(50, Some(100)), 45);
        assert_eq!(download_percent(100, Some(100)), 80);
        assert!(download_percent(5 * 1024 * 1024, None) >= 30);
    }

    #[test]
    fn parses_certutil_sha256_in_any_locale() {
        let hex = "c80abb3c2b2dfd5cf1a61e925c94d144160ec8d323787d6ab9190e9ed7c8bf0f";
        let zh = format!("C:\\temp\\pkg.zip 的 SHA256 哈希:\n{hex}\nCertUtil: -hashfile 命令成功完成。\n");
        let en = format!("SHA256 hash of C:\\temp\\pkg.zip:\n{}\nCertUtil: -hashfile command completed successfully.\n", hex.to_ascii_uppercase());
        assert_eq!(parse_certutil_sha256(&zh).as_deref(), Some(hex));
        assert_eq!(parse_certutil_sha256(&en).as_deref(), Some(hex));
        assert_eq!(parse_certutil_sha256("invalid output"), None);
    }
}
