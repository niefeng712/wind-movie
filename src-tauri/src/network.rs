use super::{FetchRoute, FragmentRecovery, MediaRoute};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

// Match reqwest's process environment and Windows Internet Settings. Only a
// change counter crosses the webview boundary; never log the values or hash.
fn proxy_fingerprint() -> u64 {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    for name in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
                 "http_proxy", "https_proxy", "all_proxy", "no_proxy"] {
        std::env::var_os(name).hash(&mut hash);
    }
    #[cfg(windows)]
    if let Ok(settings) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
    {
        for name in ["ProxyEnable", "ProxyServer", "ProxyOverride", "AutoConfigURL"] {
            settings.get_raw_value(name).ok().map(|v| v.bytes).hash(&mut hash);
        }
    }
    hash.finish()
}

#[derive(Default)]
pub struct Pool(Mutex<Option<(Instant, reqwest::Client)>>);

impl Pool {
    pub fn client(&self, ttl: u64, build: impl FnOnce() -> Result<reqwest::Client, String>)
        -> Result<reqwest::Client, String>
    {
        let mut slot = self.0.lock().map_err(|_| "请求客户端不可用")?;
        if let Some((created, client)) = slot.as_ref() {
            if created.elapsed() < Duration::from_secs(ttl) {
                return Ok(client.clone());
            }
        }
        let client = build()?;
        *slot = Some((Instant::now(), client.clone()));
        Ok(client)
    }

    pub fn invalidate(&self) {
        if let Ok(mut slot) = self.0.lock() { *slot = None; }
    }
}

// Keep old requests alive without allowing their eventual results to repopulate
// a new network's clients, preferred routes or recovery state.
#[derive(Default)]
pub struct Network {
    pub revision: u64,
    pub feed: Pool,
    pub media: [Pool; 2],
    pub direct_media: Pool,
    pub direct_ipv4: Pool,
    pub direct_native: Pool,
    routes: Mutex<HashMap<String, (Instant, FetchRoute)>>,
    pub recovery: Mutex<FragmentRecovery>,
    segments: Mutex<HashMap<(u64, String), (Instant, MediaRoute)>>,
}

impl Network {
    pub fn preferred(&self, origin: &str) -> Option<FetchRoute> {
        let map = self.routes.lock().ok()?;
        let (saved, route) = map.get(origin)?;
        (saved.elapsed() < Duration::from_secs(180)).then_some(*route)
    }

    pub fn remember(&self, origin: &str, route: FetchRoute) {
        if let Ok(mut map) = self.routes.lock() {
            if map.len() >= 64 { map.clear(); }
            map.insert(origin.to_owned(), (Instant::now(), route));
        }
    }

    pub fn forget(&self, origin: &str, failed: FetchRoute) {
        if let Ok(mut map) = self.routes.lock() {
            if map.get(origin).is_some_and(|(_, route)| *route == failed) {
                map.remove(origin);
            }
        }
    }

    pub fn segment_route(&self, key: &(u64, String)) -> Option<MediaRoute> {
        let map = self.segments.lock().ok()?;
        let (saved, route) = map.get(key)?;
        (saved.elapsed() < Duration::from_secs(60)).then_some(*route)
    }

    pub fn prefer_segment(&self, key: &(u64, String), route: MediaRoute, started: Instant) {
        if let Ok(mut map) = self.segments.lock() {
            // A prefetch started before the latest decision must not undo it.
            if map.get(key).is_some_and(|(saved, _)| *saved > started) { return; }
            if map.len() >= 128 { map.clear(); }
            map.insert(key.clone(), (Instant::now(), route));
        }
    }
}

pub fn current() -> Arc<Network> {
    static STATE: OnceLock<Mutex<Option<(u64, Arc<Network>)>>> = OnceLock::new();
    let mut slot = STATE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let fingerprint = proxy_fingerprint();
    if let Some((previous, network)) = slot.as_ref() {
        if *previous == fingerprint { return Arc::clone(network); }
    }
    let revision = slot.as_ref().map_or(0, |(_, n)| n.revision + 1);
    let network = Arc::new(Network { revision, ..Default::default() });
    *slot = Some((fingerprint, Arc::clone(&network)));
    network
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_prefetch_cannot_reverse_route_or_affect_another_playlist_or_network() {
        let network = Network::default();
        let key = (1, "https://a.test".to_owned());
        let old = Instant::now() - Duration::from_secs(1);
        network.prefer_segment(&key, MediaRoute::Direct, Instant::now());
        network.prefer_segment(&key, MediaRoute::System, old);
        assert_eq!(network.segment_route(&key), Some(MediaRoute::Direct));
        assert_eq!(network.segment_route(&(2, key.1.clone())), None);
        assert_eq!(network.segment_route(&(1, "https://b.test".into())), None);
        assert_eq!(Network::default().segment_route(&key), None);
    }
}
