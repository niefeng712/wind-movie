use super::{append_app_log, extract_query_param, is_geo_blocked_response, MediaRoute, MediaUpstreamResponse};
use std::fmt::Write;

// Never interpolate a URL, caller-supplied message, response body or IP address.
pub(crate) fn domain(host: &str) -> &str {
    if host.len() <= 253 && host.contains('.') && host.rsplit('.').next().is_some_and(|last|
        last.bytes().any(|b| b.is_ascii_alphabetic()))
        && host.split('.').all(|part| !part.is_empty() && part.len() <= 63
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    {
        host
    } else {
        "域名未记录"
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Trace {
    Playback(u32),
    Speed,
    Sample,
    Unknown,
}

impl Trace {
    pub(crate) fn parse(query: &str) -> Self {
        match extract_query_param(query, "trace").as_deref() {
            Some("speed") => Self::Speed,
            Some("sample") => Self::Sample,
            Some(id) => id.parse::<u32>().ok().filter(|id| *id > 0)
                .map(Self::Playback).unwrap_or(Self::Unknown),
            None => Self::Unknown,
        }
    }

    pub(crate) fn label(self) -> String {
        match self {
            Self::Playback(id) => format!("[播放#{id}]"),
            Self::Speed => "[备用测速]".into(),
            Self::Sample => "[样本检测]".into(),
            Self::Unknown => "[未标记]".into(),
        }
    }

    pub(crate) fn child_prefix(self, mut prefix: String) -> String {
        match self {
            Self::Playback(id) => { let _ = write!(prefix, "trace={id}&"); }
            Self::Speed => prefix.push_str("trace=speed&"),
            Self::Sample => prefix.push_str("trace=sample&"),
            Self::Unknown => {}
        }
        prefix
    }
}

fn event_line(event: &serde_json::Value) -> Option<String> {
    let trace = u32::try_from(event["trace"].as_u64()?).ok()?;
    let action = event["action"].as_str()?;
    if trace == 0 || !matches!(action,
        "播放请求失败" | "请求异常（非致命）" | "播放停滞" | "原生视频失败" | "改用本机中转" |
        "开始刷新地址" | "刷新地址已变化" | "刷新地址未变" | "刷新无匹配地址" | "刷新接口失败" |
        "网络重连" | "尝试解码恢复" | "网络变化重试" | "手动重试" | "当前源播放失败" |
        "自动同集换源" | "无可用同集备用源" | "恢复播放"
    ) { return None; }
    let host = domain(event["host"].as_str().unwrap_or(""));
    let route = match event["route"].as_str()? {
        route @ ("WebView" | "本机中转") => route,
        _ => return None,
    };
    let mut line = format!("[播放#{trace}] {host} {route} {action}");
    if let Some(stage @ ("播放列表" | "子清单" | "视频分片" | "密钥" | "解码" | "视频" | "播放器"))
        = event["stage"].as_str() {
        let _ = write!(line, " · {stage}");
    }
    if let Some(reason @ ("超时" | "加载失败" | "解析失败" | "解密失败" | "解码异常" | "格式不支持" |
        "缓冲写入失败" | "网络异常" | "中止" | "未知错误")) = event["reason"].as_str() {
        let _ = write!(line, " · {reason}");
    }
    if route == "本机中转" {
        if let Some(origin @ ("local" | "upstream" | "transport" | "geo-blocked")) = event["origin"].as_str() {
            let _ = write!(line, " {origin}");
        }
    }
    match event["status"].as_u64() {
        Some(status @ 100..=599) => { let _ = write!(line, " HTTP {status}"); }
        Some(0) => line.push_str(" 无可见 HTTP 状态"),
        _ => {}
    }
    if let Some(ms) = event["elapsedMs"].as_u64() {
        let _ = write!(line, " ({ms}ms)");
    }
    Some(line)
}

#[tauri::command]
pub(crate) fn log_playback_event(event: serde_json::Value) {
    if let Some(line) = event_line(&event) {
        append_app_log(&line);
    }
}

// Keep evidence separate from is_geo_blocked_response: logging a new notice
// must not change X-Wind-Origin or the player's existing refresh policy.
fn http_evidence(response: &MediaUpstreamResponse) -> String {
    let body = &response.body[..response.body.len().min(4096)];
    let html = response.content_type.to_ascii_lowercase().contains("text/html")
        || body.first() == Some(&b'<');
    let notice = if matches!(response.status_code, 403 | 404)
        && String::from_utf8_lossy(body).contains("请使用国内网络访问") {
        " 明确提示:要求国内网络"
    } else if is_geo_blocked_response(response.status_code, body) {
        " 明确提示:地区限制"
    } else { "" };
    let kind = if html { "HTML" } else { "响应" };
    format!("HTTP {} {kind} {}B{notice}", response.status_code, response.body.len())
}

#[derive(Default)]
pub(crate) struct Attempt {
    route: Option<MediaRoute>,
    elapsed_ms: u128,
    status: Option<u16>,
    failure: Option<String>,
}

impl Attempt {
    pub(crate) fn failed(&self) -> bool {
        self.failure.is_some()
    }

    // A winner drops the other future. A started but unfinished attempt is
    // neither a timeout nor a second failure.
    pub(crate) async fn run(
        &mut self,
        route: MediaRoute,
        playlist: bool,
        deadline: tokio::time::Instant,
        upstream: impl std::future::Future<Output = Result<MediaUpstreamResponse, String>>,
    ) -> Result<MediaUpstreamResponse, String> {
        self.route = Some(route);
        let started = std::time::Instant::now();
        let result = tokio::time::timeout_at(deadline, upstream).await
            .unwrap_or_else(|_| Err("媒体请求超时".into()));
        self.elapsed_ms = started.elapsed().as_millis();
        let response = match result {
            Ok(response) => response,
            Err(reason) => {
                // The transport maps reqwest errors to fixed categories. Still
                // reject arbitrary strings supplied by another fetcher.
                self.failure = Some(match reason.as_str() {
                    "超时" | "建立连接超时" | "DNS解析失败" | "连接被重置" | "连接被中断" |
                    "连接被拒绝" | "网络不可达" | "连接意外断开(EOF)" | "证书校验失败" |
                    "TLS握手失败" | "响应解压失败" | "重定向过多" | "读取失败" | "连接失败" |
                    "媒体请求超时" | "媒体客户端不可用" | "媒体列表过大" => reason.clone(),
                    _ => "传输失败".into(),
                });
                return Err(reason);
            }
        };
        let status = response.status_code;
        self.status = Some(status);
        if matches!(status, 200 | 206) {
            let valid = if playlist {
                super::valid_playlist(status, &response.body)
            } else {
                super::valid_segment(status, &response.body)
            };
            if !valid {
                self.failure = Some(format!("{} 媒体内容无效", http_evidence(&response)));
                return Err("媒体内容无效".into());
            }
        } else {
            self.failure = Some(http_evidence(&response));
        }
        Ok(response)
    }
}

pub(crate) fn route_summary(attempts: &[Attempt; 2]) -> String {
    let mut text = String::new();
    if !attempts.iter().any(Attempt::failed) && attempts[1].route.is_none() {
        return text;
    }
    for a in attempts {
        let Some(route) = a.route else { continue; };
        let _ = write!(text, " | {route:?} ");
        if let Some(failure) = &a.failure {
            text.push_str(failure);
        } else if let Some(status) = a.status {
            let _ = write!(text, "HTTP {status}");
        } else {
            text.push_str("另一路已选用，未完成");
            continue;
        }
        let _ = write!(text, " ({}ms)", a.elapsed_ms);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_fields_and_public_domain_syntax_reach_the_log() {
        let mut event = serde_json::json!({
            "trace": 51, "host": "video.example", "route": "本机中转",
            "action": "播放请求失败", "stage": "视频分片", "status": 502,
            "origin":"transport", "elapsedMs": 8040, "reason": "secret\n[伪造]"
        });
        assert_eq!(event_line(&event).unwrap(),
            "[播放#51] video.example 本机中转 播放请求失败 · 视频分片 transport HTTP 502 (8040ms)");
        for host in ["127.0.0.1", "[::1]", "a.example/path", "a.example?signature=hidden", "a.example\nx"] {
            assert_eq!(domain(host), "域名未记录");
        }
        event["action"] = "https://private.invalid/".into();
        assert!(event_line(&event).is_none());
    }

    #[test]
    fn trace_is_local_and_only_canonical_values_propagate() {
        for (id, kind) in [("123", Trace::Playback(123)), ("speed", Trace::Speed), ("sample", Trace::Sample)] {
            let prefix = kind.child_prefix("route=direct&tree=1&".into());
            assert_eq!(Trace::parse(&prefix), kind);
            assert!(prefix.ends_with(&format!("trace={id}&")));
        }
        assert_eq!(Trace::parse("trace=invalid%0A&url=hidden"), Trace::Unknown);
    }
}
