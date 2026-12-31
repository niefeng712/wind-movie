import type { VodSource } from '../types/movie';
import { parseXmlCatalog } from './xmlFeed';

type Result = { text: string; endpoint: string; xml: boolean };
type Flight = { controller: AbortController; users: number; promise: Promise<Result> };
const pending = new Map<string, Flight>();
const preferred = new Map<string, number>();
export function resetFeedNetwork() {
  preferred.clear();
  for (const flight of pending.values()) flight.controller.abort();
  pending.clear();
}
const aborted = () => new DOMException('已取消', 'AbortError');
export function networkKey(s: VodSource) {
  return JSON.stringify([s.id, s.url, s.useProxy, s.apiRoute ?? 'auto', s.backupUrls, s.format]);
}

// An explicit MacCMS format marker is stronger than the default JSON choice.
// Do not guess the format from a hostname, token or unrelated custom path.
export function hasXmlApiHint(address: string) {
  try {
    const url = new URL(address);
    return /\/api\.php\/provide\/vod\/at\/xml\/?$/i.test(url.pathname) ||
      (/\/api\.php\/provide\/vod\/?$/i.test(url.pathname) && url.searchParams.get('at')?.toLowerCase() === 'xml');
  } catch {
    return false;
  }
}

export function validBackupUrls(primary: string, values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  try { seen.add(new URL(primary).href); } catch { return []; }
  for (const entry of values) {
    if (typeof entry !== 'string') continue;
    const value = entry.trim();
    if (!/^https:\/\//i.test(value)) continue;
    try {
      const url = new URL(value);
      if (url.username || url.password || seen.has(url.href)) continue;
      seen.add(url.href);
      urls.push(value);
      if (urls.length === 2) break;
    } catch { continue; }
  }
  return urls;
}

const maotaiFeeds = [
  'https://caiji.maotaizy.cc/api.php/provide/vod/',
  'https://maotaiziyuan.com/api.php/provide/vod/',
  'https://maotaizy.com/api.php/provide/vod/',
];

// These public feeds explicitly reject wd (1002). Custom feeds may support it.
export function catalogOnlyFeed(source: VodSource) {
  const known = (url: string) => maotaiFeeds.includes(url.replace(/\/at\/(?:xml|json)\/?$/i, '/'));
  return known(source.url) && validBackupUrls(source.url, source.backupUrls).every(known);
}

function backupEndpoints(source: VodSource) {
  if (source.backupUrls?.length) return validBackupUrls(source.url, source.backupUrls);
  // Match the full base URL so custom paths and authenticated feeds stay untouched.
  // Public JSON endpoints listed at https://bfzy.tv/index.php/help.html?home.
  if (source.url === 'https://bfzyapi.com/api.php/provide/vod/at/json/' ||
      source.url === 'https://bfzyapi.com/api.php/provide/vod/') {
    return ['https://apibfzy.com/api.php/provide/vod/'];
  }
  // Official sites listed at https://caiji.maotaizy.cc/help/index.html share the same VOD IDs.
  if (source.url === maotaiFeeds[0]) return maotaiFeeds.slice(1);
  return [];
}

// Only forward client query fields. Credentials belong to the configured endpoint.
function candidates(source: VodSource, target: string) {
  function apiUrl(base: string, url: URL) {
    if (source.format === 'xml' && /\/api\.php\/provide\/vod\/?$/i.test(new URL(base).pathname)
        && !/[?#]/.test(base)) url.searchParams.set('at', 'xml');
    return url.href;
  }
  const query = new URL(target).searchParams;
  const urls = [apiUrl(source.url, new URL(target))];
  for (const base of backupEndpoints(source)) {
    try {
      const mirror = new URL(base);
      if (mirror.protocol !== 'https:' || mirror.username || mirror.password) continue;
      for (const key of ['ac','pg','ids','wd','t','year','area','lang']) {
        if (query.has(key)) mirror.searchParams.set(key, query.get(key)!);
      }
      const candidate = apiUrl(base, mirror);
      if (!urls.includes(candidate)) urls.push(candidate);
    } catch { continue; }
  }
  return urls;
}

export function inspectFeed(text: string, query: URLSearchParams): 'valid' | 'empty' {
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '').trim()); }
  catch { throw new Error('接口未返回有效 JSON'); }
  if (query.has('wd') && /forbids keyword search|禁止.{0,8}搜索|搜索.{0,8}(?:禁用|关闭)/i.test(data?.msg)) {
    throw new Error('接口禁止关键词搜索');
  }
  if (query.has('wd') && Number(data?.code) === 403) throw new Error('关键词请求暂时受限');
  if (!data || data.error || [0, '0', -1, '-1', false].includes(data.code) || Number(data.code) >= 400) {
    throw new Error('接口返回业务错误，可能维护中或需要授权');
  }
  if (query.get('ac') === 'list') {
    if (Array.isArray(data.class) && data.class.length &&
        data.class.every((c: {type_id?: unknown; type_name?: unknown}) => c && c.type_id != null && c.type_name)) return 'valid';
    if (Array.isArray(data.list)) return 'empty';
  }
  if (query.get('ac') === 'list' && !Array.isArray(data.list)) throw new Error('接口未返回分类');
  if (!Array.isArray(data.list)) throw new Error('接口未返回 MacCMS 片单');
  if (data.list.length) {
    if (!data.list.every((row: {vod_id?: unknown; vod_name?: unknown}) =>
      row && row.vod_id != null && typeof row.vod_name === 'string' && row.vod_name.trim())) {
      throw new Error('影片字段不完整');
    }
    if (query.has('ids') && !data.list.some((row: {vod_id: unknown}) => String(row.vod_id) === query.get('ids'))) {
      throw new Error('影片 ID 不匹配');
    }
    return 'valid';
  }
  if (query.has('ids')) throw new Error('接口未返回指定影片');
  return Number(query.get('pg') || 1) === 1 && !['wd','t','year','area','lang'].some(k => query.has(k))
    ? 'empty' : 'valid';
}

type Reader = (url: string, signal: AbortSignal) => Promise<string>;
function race(source: VodSource, target: string, signal: AbortSignal, read: Reader): Promise<Result> {
  const urls = candidates(source, target);
  const key = networkKey(source);
  const order = urls.map((_, i) => i);
  const first = preferred.get(key) ?? 0;
  if (first && first < order.length) order.unshift(...order.splice(first, 1));
  const query = new URL(target).searchParams;
  return new Promise((resolve, reject) => {
    const group = new AbortController();
    let next = 0, running = 0, done = false;
    let timer: ReturnType<typeof setTimeout>;
    let empty: Result | undefined;
    const errors: string[] = [];
    const stop = () => finish(undefined, aborted());
    const deadline = setTimeout(() => finish(empty, new Error('接口总等待超时（20 秒）')), 20000);
    function finish(result?: Result, error?: unknown) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      signal.removeEventListener('abort', stop);
      group.abort();
      if (result) resolve(result);
      else reject(error);
    }
    async function launch() {
      if (done || next >= order.length) return;
      clearTimeout(timer);
      const idx = order[next++];
      const url = urls[idx];
      const endpoint = (idx ? '备用' + idx : '主接口') + ' · ' + new URL(url).hostname;
      running++;
      if (next < order.length) timer = setTimeout(launch, 2000);
      try {
        const raw = await read(url, group.signal);
        if (done) return;
        const xml = raw.trimStart().startsWith('<');
        if (xml && query.has('wd') && /<(?:msg|message|error)\b[^>]*>[^<]{0,100}(?:禁止.{0,8}搜索|forbids keyword search)/i.test(raw)) {
          throw new Error('接口禁止关键词搜索');
        }
        const text = xml ? JSON.stringify(parseXmlCatalog(raw)) : raw;
        if (inspectFeed(text, query) === 'valid') {
          if (preferred.size >= 256) preferred.clear();
          preferred.set(key, idx);
          finish({ text, endpoint, xml });
          return;
        }
        empty = { text, endpoint, xml };
      } catch (err) {
        if (done) return;
        const msg = err instanceof Error ? err.message : '请求失败';
        errors.push(urls.length === 1 ? msg : endpoint + ' ' + msg);
      }
      running--;
      if (next < order.length) void launch();
      else if (!running) finish(empty, new Error(errors.join('；')));
    }
    signal.addEventListener('abort', stop, { once: true });
    void launch();
  });
}

// One cancelled view must not abort a request still needed by another view.
export function readSharedFeed(source: VodSource, target: string, signal: AbortSignal | undefined, read: Reader) {
  if (signal?.aborted) return Promise.reject<Result>(aborted());
  const key = JSON.stringify([networkKey(source), target]);
  let flight = pending.get(key);
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController();
    const created: Flight = { controller, users: 0, promise: race(source, target, controller.signal, read) };
    pending.set(key, created);
    const release = () => { if (pending.get(key) === created) pending.delete(key); };
    created.promise.then(release, release);
    flight = created;
  }
  const current = flight;
  current.users++;
  const stop = () => rejectAbort(aborted());
  let rejectAbort!: (reason: unknown) => void;
  const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  return Promise.race([current.promise, cancelled]).finally(() => {
    signal?.removeEventListener('abort', stop);
    if (--current.users === 0) current.controller.abort();
  });
}
