//! A request reads a cheap configuration fingerprint. Only the generation
//! crosses the WebView boundary. Proxy URLs, credentials and PAC paths never do.
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Network {
    fingerprint: Option<u64>,
    generation: u64,
}

impl Network {
    fn observe(&mut self, fingerprint: u64, reset: bool) -> u64 {
        if reset || self.fingerprint != Some(fingerprint) {
            self.fingerprint = Some(fingerprint);
            self.generation += 1;
        }
        self.generation
    }
}

fn fingerprint() -> u64 {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
                "http_proxy", "https_proxy", "all_proxy", "no_proxy"] {
        std::env::var_os(key).hash(&mut hash);
    }
    #[cfg(windows)]
    if let Some(key) = internet_settings() {
        for name in ["ProxyEnable", "ProxyServer", "ProxyOverride", "AutoConfigURL", "AutoDetect"] {
            key.get_raw_value(name).ok().map(|v| v.bytes).hash(&mut hash);
        }
    }
    hash.finish()
}

#[cfg(windows)]
fn internet_settings() -> Option<winreg::RegKey> {
    winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings").ok()
}

#[cfg(windows)]
pub fn snapshot() -> String {
    let key = internet_settings();
    let manual = key.as_ref().and_then(|k| k.get_value::<u32,_>("ProxyEnable").ok());
    let pac = key.and_then(|k| k.get_value::<String,_>("AutoConfigURL").ok()).is_some_and(|v| !v.is_empty());
    let tun = if_addrs::get_if_addrs().unwrap_or_default().iter().any(|i| {
        let name = i.name.to_lowercase();
        ["tun", "clash", "mihomo", "throne", "v2rayn", "sing-box", "karing"].iter().any(|word| name.contains(*word))
    });
    let state = match manual { Some(1) => "开", Some(_) => "关", None => "未知" };
    let pac = if pac { "已配置（原生请求不解析脚本）" } else { "未检测到" };
    format!("[网络] 系统手动代理{state}，PAC {pac}，疑似 TUN 网卡：{tun}")
}

static NETWORK: OnceLock<Mutex<Network>> = OnceLock::new();

pub fn generation(reset: bool) -> u64 {
    let mut net = NETWORK.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    net.observe(fingerprint(), reset)
}

// A changed generation invalidates all pools at once. Dropping a pool does
// not cancel healthy transfers already using a clone of its client.
pub struct Pool(Mutex<Option<(u64, Instant, reqwest::Client)>>);

impl Pool {
    pub const fn new() -> Self { Self(Mutex::new(None)) }

    pub fn client(&self, build: impl FnOnce() -> Result<reqwest::Client, String>) -> Result<reqwest::Client, String> {
        let mut slot = self.0.lock().map_err(|_| "请求客户端不可用".to_string())?;
        let epoch = generation(false);
        if let Some((saved, at, client)) = slot.as_ref() {
            if *saved == epoch && at.elapsed() < Duration::from_secs(600) {
                return Ok(client.clone());
            }
        }
        let client = build()?;
        *slot = Some((epoch, Instant::now(), client.clone()));
        Ok(client)
    }

    pub fn discard(&self, epoch: u64) {
        if let Ok(mut slot) = self.0.lock() {
            if slot.as_ref().is_some_and(|(e, _, _)| *e == epoch) { *slot = None; }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn on_off_port_change_and_manual_reset_expire_stale_connections() {
        let mut net = Network::default();
        assert_eq!([10,10,20,21,10].map(|id| net.observe(id, false)), [1,1,2,3,4]);
        assert_eq!(net.observe(10, true), 5);
        let pool = Pool::new();
        let mut built = 0;
        let mut borrow = || pool.client(|| { built += 1; super::super::build_client(true, 1) }).unwrap();
        borrow(); borrow();
        pool.discard(generation(false));
        borrow();
        assert_eq!(built, 2);
    }
}
