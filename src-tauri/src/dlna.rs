use reqwest::{Client, Url};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Default)]
pub struct Renderers(Mutex<HashMap<String, Renderer>>);

struct Renderer {
    name: String,
    service: String,
    control: Url,
    local: Ipv4Addr,
}

fn local_url(url: &Url, peer: Ipv4Addr) -> bool {
    peer.is_private() && url.scheme() == "http" && url.host_str() == Some(peer.to_string().as_str())
        && url.username().is_empty() && url.password().is_none()
        && url.fragment().is_none() && url.port() != Some(0)
}

fn location(packet: &str, sender: Ipv4Addr) -> Option<Url> {
    let mut lines = packet.lines();
    let status = lines.next()?;
    if !status.starts_with("HTTP/1.") || status.split_whitespace().nth(1)? != "200" { return None; }
    let value = lines.filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("location"))?.1;
    let url = Url::parse(value.trim()).ok()?;
    local_url(&url, sender).then_some(url)
}

fn search(local: Ipv4Addr) -> std::io::Result<Vec<Url>> {
    let socket = UdpSocket::bind((local, 0))?;
    socket2::SockRef::from(&socket).set_multicast_if_v4(&local)?;
    socket.set_multicast_ttl_v4(2)?;
    socket.set_read_timeout(Some(Duration::from_millis(250)))?;
    for target in ["device:MediaRenderer:1", "service:AVTransport:1"] {
        let msg = format!("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: urn:schemas-upnp-org:{target}\r\n\r\n");
        socket.send_to(msg.as_bytes(), "239.255.255.250:1900")?;
    }
    let mut urls = Vec::new();
    let deadline = Instant::now() + Duration::from_millis(2350);
    let mut buf = [0u8; 4096];
    while Instant::now() < deadline && urls.len() < 16 {
        match socket.recv_from(&mut buf) {
            Ok((n, SocketAddr::V4(addr))) => {
                if let Some(url) = location(&String::from_utf8_lossy(&buf[..n]), *addr.ip()) {
                    if !urls.contains(&url) { urls.push(url); }
                }
            }
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => (),
            _ => break,
        }
    }
    Ok(urls)
}

fn describe(location: &Url, local: Ipv4Addr, text: &str) -> Option<Renderer> {
    let peer: Ipv4Addr = location.host_str()?.parse().ok()?;
    if text.contains("<!DOCTYPE") || text.contains("<!ENTITY") { return None; }
    let xml = roxmltree::Document::parse(text).ok()?;
    fn field(node: roxmltree::Node<'_, '_>, key: &str) -> String {
        node.children().find(|n| n.has_tag_name(key)).and_then(|n| n.text())
            .unwrap_or("").trim().to_string()
    }
    fn matches_version(value: &str, prefix: &str) -> bool {
        value.strip_prefix(prefix).is_some_and(|v| v.parse::<u16>().is_ok())
    }
    let base = field(xml.root_element(), "URLBase");
    let base = if base.is_empty() { location.clone() } else { Url::parse(&base).ok()? };
    if !local_url(&base, peer) { return None; }
    for device in xml.descendants().filter(|n| n.has_tag_name("device")) {
        if !matches_version(&field(device, "deviceType"), "urn:schemas-upnp-org:device:MediaRenderer:") {
            continue;
        }
        for entry in device.descendants().filter(|n| n.has_tag_name("service")) {
            let service = field(entry, "serviceType");
            let path = field(entry, "controlURL");
            if !matches_version(&service, "urn:schemas-upnp-org:service:AVTransport:") || path.is_empty() {
                continue;
            }
            let control = base.join(&path).ok()?;
            if !local_url(&control, peer) { continue; }
            let name = field(device, "friendlyName");
            let name = if name.is_empty() { peer.to_string() } else { name.chars().take(96).collect() };
            return Some(Renderer { name, service, control, local });
        }
    }
    None
}

fn client(local: Ipv4Addr) -> Result<Client, String> {
    Client::builder().no_proxy().local_address(std::net::IpAddr::V4(local))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(1500)).timeout(Duration::from_secs(4))
        .build().map_err(|_| "局域网连接不可用".to_string())
}

async fn fetch_description(url: Url, local: Ipv4Addr) -> Option<Renderer> {
    let mut response = client(local).ok()?.get(url.clone()).send().await.ok()?;
    if response.status() != 200 { return None; }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if data.len() + chunk.len() > 262144 { return None; }
        data.extend_from_slice(&chunk);
    }
    describe(&url, local, std::str::from_utf8(&data).ok()?)
}

#[tauri::command]
pub async fn dlna_discover(state: tauri::State<'_, Renderers>) -> Result<Value, String> {
    let mut searches = Vec::new();
    let mut interfaces = HashSet::new();
    for iface in if_addrs::get_if_addrs().map_err(|_| "无法读取局域网网卡")? {
        if let std::net::IpAddr::V4(ip) = iface.ip() {
            if ip.is_private() && interfaces.insert(ip) {
                searches.push((ip, tauri::async_runtime::spawn_blocking(move || search(ip))));
                if searches.len() == 12 { break; }
            }
        }
    }
    let mut tasks = Vec::new();
    let mut available = false;
    for (ip, task) in searches {
        if let Ok(Ok(urls)) = task.await {
            available = true;
            for url in urls {
                if tasks.len() == 16 { break; }
                tasks.push(tauri::async_runtime::spawn(fetch_description(url, ip)));
            }
        }
    }
    if !available { return Err("请连接局域网并检查防火墙权限".into()); }
    let mut devices = HashMap::new();
    for task in tasks {
        if let Ok(Some(r)) = task.await {
            devices.insert(r.control.to_string(), r);
        }
    }
    let list: Vec<_> = devices.iter().map(|(id, d)| json!({
        "name": d.name, "host": d.control.host_str(), "service": d.service, "id": id
    })).collect();
    *state.inner().0.lock().map_err(|_| "设备列表不可用")? = devices;
    Ok(json!({ "devices": list }))
}

#[tauri::command]
pub async fn dlna_command(state: tauri::State<'_, Renderers>, id: String, action: String, body: String)
    -> Result<Value, String>
{
    if !matches!(action.as_str(), "SetAVTransportURI" | "Play" | "Pause" | "Stop" | "Seek")
        || body.len() > 65536 { return Err("投屏请求无效".into()); }
    let (control, local, service) = {
        let devices = state.inner().0.lock().map_err(|_| "设备列表不可用")?;
        let device = devices.get(&id).ok_or("请重新搜索投屏设备")?;
        (device.control.clone(), device.local, device.service.clone())
    };
    let response = client(local)?.post(control)
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .header("SOAPACTION", format!("\"{service}#{action}\""))
        .body(body).send().await.map_err(|_| "投屏设备连接失败")?;
    Ok(json!({ "status": response.status().as_u16() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renderer_only_accepts_local_sender_and_its_own_transport() {
        let ip = Ipv4Addr::new(192, 168, 1, 18);
        let packet = "HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.18:1234/TV/d.xml\r\n";
        let url = location(packet, ip).unwrap();
        assert!(location(packet, Ipv4Addr::new(192, 168, 1, 19)).is_none());
        assert!(location(&packet.replace("192.168.1.18", "127.0.0.1"), Ipv4Addr::LOCALHOST).is_none());
        let xml = r#"<root xmlns="urn:schemas-upnp-org:device-1-0"><device>
          <friendlyName>TV &amp; Room</friendlyName><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
          <serviceList><service><serviceType>urn:schemas-upnp-org:service:AVTransport:2</serviceType>
          <controlURL>control</controlURL></service></serviceList></device></root>"#;
        let tv = describe(&url, ip, xml).unwrap();
        assert_eq!(tv.name, "TV & Room");
        assert_eq!(tv.control.as_str(), "http://192.168.1.18:1234/TV/control");
        assert!(describe(&url, ip, &xml.replace(">control<", ">http://192.168.1.10/<")).is_none());
        assert!(describe(&url, ip, &xml.replace("AVTransport", "RenderingControl")).is_none());
        assert!(describe(&url, ip, &format!("<!DOCTYPE root>{xml}")).is_none());
    }
}
