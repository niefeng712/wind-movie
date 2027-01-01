import { catalogOnlyFeed, hasXmlApiHint, inspectFeed, networkKey as sourceNetworkKey, readSharedFeed, resetFeedNetwork, validBackupUrls } from './feedNetwork';
import { isHlsMedia } from './playback';
import { BUILTIN_SOURCE_ID, CURATED_CATALOG } from '../data/catalog';
import { xmlSourceList } from './xmlFeed';
import type {
  Episode,
  MediaItem,
  PlaySourceLine,
  ProbeResult,
  RemoteCatalogPage,
  SourceSearchResult,
  VodSource,
} from '../types/movie';

interface MacCmsRawItem {
  vod_id?: string | number;
  vod_name?: string;
  vod_sub?: string;
  type_name?: string;
  vod_year?: string | number;
  vod_area?: string;
  vod_lang?: string;
  vod_score?: string | number;
  vod_douban_score?: string | number;
  vod_duration?: string;
  vod_remarks?: string;
  vod_director?: string;
  vod_actor?: string;
  vod_class?: string;
  vod_blurb?: string;
  vod_content?: string;
  vod_pic?: string;
  vod_play_from?: string;
  vod_play_url?: string;
}

interface MacCmsApiPayload {
  page?: number | string;
  pagecount?: number | string;
  total?: number | string;
  class?: { type_id: number | string; type_name: string }[];
  list?: MacCmsRawItem[];
  error?: string;
}

function stripHtmlText(input?: string): string {
  if (!input) return '';
  return input
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function isDirectMediaUrl(url: string): boolean {
  const lower = url.toLowerCase();
  if (/\/share\//.test(lower)) return false;
  return /\.(m3u8|mp4|flv|mkv|webm)(\?|#|$)/i.test(lower);
}

function parsePlayLines(playFrom = '', playUrl = '', fallbackId: string): PlaySourceLine[] {
  const lineNames = playFrom
    .split('$$$')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawGroups = playUrl
    .split('$$$')
    .map((s) => s.trim())
    .filter(Boolean);

  const lines: (PlaySourceLine & { isDirectMedia: boolean })[] = [];

  rawGroups.forEach((group, groupIdx) => {
    const episodes: Episode[] = [];
    const entries = group
      .split('#')
      .map((s) => s.trim())
      .filter(Boolean);

    entries.forEach((entry, epIdx) => {
      const parts = entry.split('$');
      const label = parts.length >= 2 ? parts[0].trim() : '';
      const url = (parts.length >= 2 ? parts.slice(1).join('$') : parts[0]).trim();
      if (url && /^https?:\/\//i.test(url)) {
        episodes.push({
          id: `${fallbackId}-l${groupIdx}-e${epIdx}`,
          name: label || `第 ${epIdx + 1} 集`,
          ...(!label ? { generatedName: true } : {}),
          url,
        });
      }
    });

    if (episodes.length > 0) {
      const format = isHlsMedia(episodes[0].url, 'hls') ? 'hls' : 'mp4';
      lines.push({
        id: `${fallbackId}-line-${groupIdx}`,
        name: lineNames[groupIdx] || `线路 ${groupIdx + 1}`,
        format,
        episodes,
        isDirectMedia: isDirectMediaUrl(episodes[0].url),
      });
    }
  });

  // Drop web share-page lines (e.g. feifan /share/...) whenever real HLS/MP4 lines exist
  const directLines = lines.filter((l) => l.isDirectMedia);
  const chosen = directLines.length > 0 ? directLines : lines;

  // Prioritize HLS lines first for smooth web playback
  return chosen
    .sort((a, b) => (a.format === 'hls' ? -1 : 1) - (b.format === 'hls' ? -1 : 1))
    .map(({ isDirectMedia: _ignore, ...line }) => line);
}

// A few feeds send arrays, numbers or null for optional text. Keep the other rows playable.
function fieldText(value: unknown): string {
  if (Array.isArray(value)) return value.filter(v => typeof v === 'string').join(',');
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function mapMacCmsItem(raw: MacCmsRawItem, source: VodSource): MediaItem {
  const rawId = String(raw.vod_id ?? Math.random().toString(36).slice(2));
  const id = `${source.id}::${rawId}`;
  const score = Number(raw.vod_douban_score || raw.vod_score || 0);
  const yearMatch = String(raw.vod_year ?? '').match(/(19|20)\d{2}/);
  const year = yearMatch ? Number(yearMatch[0]) : 0;
  const category = fieldText(raw.type_name);
  const remarks = fieldText(raw.vod_remarks);
  const poster = fieldText(raw.vod_pic);
  const actors = fieldText(raw.vod_actor)
    .split(/[,，/]/)
    .map((a) => a.trim())
    .filter(Boolean)
    .slice(0, 8);
  const tags = (fieldText(raw.vod_class) || category)
    .split(/[,，/\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);

  return {
    id,
    sourceId: source.id,
    sourceName: source.name,
    title: raw.vod_name || '未命名影片',
    subtitle: fieldText(raw.vod_sub) || undefined,
    category: category || '影视',
    year,
    region: fieldText(raw.vod_area) || '未知地区',
    language: fieldText(raw.vod_lang) || '未知语言',
    rating: Number.isFinite(score) && score > 0 ? Math.min(10, Number(score.toFixed(1))) : 0,
    durationLabel: fieldText(raw.vod_duration) || remarks || '在线点播',
    remarks: remarks || undefined,
    director: fieldText(raw.vod_director) || '未知',
    actors,
    tags,
    synopsis: stripHtmlText(fieldText(raw.vod_content) || fieldText(raw.vod_blurb)) || '暂无剧情简介。',
    posterUrl: /^https?:\/\//i.test(poster) ? poster : undefined,
    accentTone: 'from-slate-800 via-zinc-900 to-neutral-950',
    lines: parsePlayLines(typeof raw.vod_play_from === 'string' ? raw.vod_play_from : '',
      typeof raw.vod_play_url === 'string' ? raw.vod_play_url : '', id),
    isRemote: true,
  };
}

function detailAction(source: VodSource) {
  return source.format === 'xml' ? 'videolist' : 'detail';
}

function buildVodApiUrl(baseUrl: string, params: Record<string, string | number>): string {
  const url = new URL(baseUrl);
  Object.entries(params).forEach(([k, v]) => {
    url.searchParams.set(k, String(v));
  });
  return url.toString();
}

export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(
    w.__TAURI_INTERNALS__ ||
    w.__TAURI__ ||
    window.location?.protocol === 'tauri:' ||
    window.location?.hostname === 'tauri.localhost'
  );
}

export function isCapacitorRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean };
  };
  return Boolean(
    w.Capacitor?.isNativePlatform?.() || window.location.protocol === 'capacitor:'
  );
}

export function isPackagedRuntime(): boolean {
  return isTauriRuntime() || isCapacitorRuntime();
}

async function invokeNetwork(command: string, args: Record<string, unknown>): Promise<string> {
  const w = window as unknown as {
    __TAURI__?: {
      core?: {
        invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
      };
    };
    __TAURI_INTERNALS__?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  };
  if (typeof w.__TAURI__?.core?.invoke === 'function') {
    return w.__TAURI__.core.invoke<string>(command, args);
  }
  if (typeof w.__TAURI_INTERNALS__?.invoke === 'function') {
    return w.__TAURI_INTERNALS__.invoke<string>(command, args);
  }
  throw new Error('桌面端原生请求通道未就绪');
}

export function logPlaybackEvent(event: ReturnType<typeof import('./playbackLog').playbackEvent>) {
  void invokeNetwork('log_playback_event', { event }).catch(() => {});
}

export async function tauriOpenExternalUrl(url: string): Promise<void> {
  const w = window as unknown as {
    __TAURI__?: {
      core?: {
        invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
      };
    };
    __TAURI_INTERNALS__?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  };
  if (typeof w.__TAURI__?.core?.invoke === 'function') {
    await w.__TAURI__.core.invoke<void>('open_external_url', { url });
    return;
  }
  if (typeof w.__TAURI_INTERNALS__?.invoke === 'function') {
    await w.__TAURI_INTERNALS__.invoke<void>('open_external_url', { url });
    return;
  }
  throw new Error('无法调用系统浏览器打开链接');
}

let cachedLocalMediaProxyBase: string | null = null;
let localMediaProxyBasePromise: Promise<string | null> | null = null;

export async function getTauriLocalMediaProxyBase(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  if (cachedLocalMediaProxyBase) return cachedLocalMediaProxyBase;
  if (localMediaProxyBasePromise) return localMediaProxyBasePromise;

  const w = window as unknown as {
    __TAURI__?: {
      core?: {
        invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
      };
    };
    __TAURI_INTERNALS__?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  };

  localMediaProxyBasePromise = (async () => {
    try {
      let base = '';
      if (typeof w.__TAURI__?.core?.invoke === 'function') {
        base = await w.__TAURI__.core.invoke<string>('get_local_media_proxy_base');
      } else if (typeof w.__TAURI_INTERNALS__?.invoke === 'function') {
        base = await w.__TAURI_INTERNALS__.invoke<string>('get_local_media_proxy_base');
      }
      if (base && base.startsWith('http://127.0.0.1:')) {
        cachedLocalMediaProxyBase = base.replace(/\/+$/, '');
        return cachedLocalMediaProxyBase;
      }
    } catch {
      // Fallback to direct WebView playback if relay is unavailable
    }
    localMediaProxyBasePromise = null;
    return null;
  })();

  return localMediaProxyBasePromise;
}

function looksLikeHtml(text: string) {
  return /^\s*<(?!\?xml\b|rss\b|sites\b|sources\b|!--)/i.test(text);
}

const searchDenied = /接口禁止关键词搜索|关键词请求暂时受限|网页HTML\(需要验证\)|HTTP\s*(403|405)\b/i;
function searchChallenge(url: string, text: string) {
  return new URL(url).searchParams.has('wd') && looksLikeHtml(text) &&
    /Just a moment|cf-chl-|captcha|安全验证|人机验证/i.test(text.slice(0, 8192));
}

function redactDiagnostic(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
      try {
        return new URL(match).hostname;
      } catch {
        return '[地址]';
      }
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

let requestSequence = 0;
async function readClientText(url: string, signal?: AbortSignal, apiRoute: VodSource['apiRoute'] = 'auto'): Promise<string> {
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => {
      reject(new DOMException('已取消', 'AbortError'));
      controller.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => {
      reject(new Error('源请求超时'));
      controller.abort();
    }, 42000);
  });
  try {
    let text: string;
    if (isTauriRuntime()) {
      try {
        const requestId = globalThis.crypto?.randomUUID?.() ?? Date.now() + '-' + (++requestSequence);
        const cancelNative = () => { void invokeNetwork('cancel_feed', {requestId}).catch(() => {}); };
        controller.signal.addEventListener('abort', cancelNative, { once: true });
        try {
          text = await Promise.race([invokeNetwork('native_fetch_text', { url, apiRoute, requestId }), stopped]);
        } finally {
          controller.signal.removeEventListener('abort', cancelNative);
        }
      } catch (nativeErr) {
        if (nativeErr instanceof DOMException && nativeErr.name === 'AbortError') {
          throw nativeErr;
        }
        // Skip WebView2 fallback when every native route already timed out to avoid adding extra hang to dead hosts.
        const nativeMsg = nativeErr instanceof Error ? nativeErr.message : String(nativeErr);
        if (new URL(url).searchParams.has('wd') && searchDenied.test(nativeMsg)) {
          throw new Error('关键词请求暂时受限');
        }
        const params = new URL(url).searchParams;
        const rejectedHint = ['area', 'year', 'lang'].some(key => params.has(key)) &&
          /HTTP (400|403|405|422)\b/.test(nativeMsg);
        const allTimedOut =
          nativeMsg.includes('超时') &&
          nativeMsg
            .split('；')
            .filter(Boolean)
            .every((part) => /:(?:建立连接)?超时(\(\d+ms\))?$/.test(part));
        if (!allTimedOut && !rejectedHint && apiRoute === 'auto') {
          // Fallback: try Chromium WebView2 fetch briefly (5s cap) in case WinHTTP/PAC
          // or Cloudflare TLS fingerprint succeeds where Rust failed.
          let fbTimer: ReturnType<typeof setTimeout> | undefined;
          let ok = false;
          try {
            const fbTimeout = new Promise<never>((_, reject) => {
              fbTimer = setTimeout(() => { reject(new Error('webview-timeout')); controller.abort(); }, 5000);
            });
            const fallbackReq = fetch(url, { signal: controller.signal })
              .then(async (res) => {
                if (!res.ok) return '';
                return res.text();
              })
              .finally(() => clearTimeout(fbTimer));
            const fallbackText = await Promise.race([fallbackReq, fbTimeout, stopped]);
            if (fallbackText.trim() && !looksLikeHtml(fallbackText)) {
              ok = true;
              return fallbackText;
            }
          } catch (fallbackErr) {
            if (fallbackErr instanceof DOMException && fallbackErr.name === 'AbortError') {
              throw fallbackErr;
            }
          } finally {
            clearTimeout(fbTimer);
            void invokeNetwork('log_webview_result', { url: new URL(url).origin, ok }).catch(() => {});
          }
        }
        throw nativeErr;
      }
    } else {
      const request = fetch(url, { signal: controller.signal }).then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      });
      text = await Promise.race([request, stopped]);
    }
    if (searchChallenge(url, text)) throw new Error('关键词请求暂时受限');
    if (!text.trim() || looksLikeHtml(text)) throw new Error('源未返回有效数据，请检查接口地址及格式');
    return text;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const cleaned = redactDiagnostic(rawMessage);
    if (cleaned.startsWith('源未返回') || cleaned === '源请求超时') throw error;
    if (
      cleaned.includes('系统默认:') ||
      cleaned.includes('IPv4直连:') ||
      cleaned.includes('代理:') ||
      cleaned.includes('直连:') ||
      cleaned.includes('系统TLS')
    ) {
      throw new Error(`源连接失败（${cleaned}）`);
    }
    const status = cleaned.match(/\bHTTP (\d{3})\b/);
    if (status) throw new Error(`源请求失败：${status[0]}`);
    if (cleaned && !/^(TypeError|Failed to fetch|Load failed)/i.test(cleaned)) {
      throw new Error(`源连接失败（${cleaned}）`);
    }
    throw new Error('源连接失败，请检查网络或接口地址');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function readFeed(source: VodSource, target: string, signal?: AbortSignal) {
  if (source.type !== 'maccms') {
    return { text: await readClientText(target, signal, source.apiRoute), endpoint: undefined, xml: false };
  }
  return readSharedFeed(source, target, signal, (url, stop) => isPackagedRuntime()
    ? readClientText(url, stop, source.apiRoute)
    : readWebFeed(url, source.useProxy, stop));
}

export async function refreshEpisodeUrl(source: VodSource, item: MediaItem, line: string,
  episode: string, signal: AbortSignal): Promise<string | undefined> {
  const prefix = source.id + '::';
  if (!item.id.startsWith(prefix) || source.id !== item.sourceId || !isRealMacCmsSource(source)) return;
  const ids = item.id.slice(prefix.length);
  if (!/^\d+$/.test(ids)) return;
  const data = await fetchJsonViaSource(source, buildVodApiUrl(source.url, { ac: detailAction(source), ids }), signal);
  const raw = data.list?.find(entry => String(entry.vod_id) === ids);
  if (!raw || signal.aborted) return;
  const updated = mapMacCmsItem(raw, source);
  if (updated.title !== item.title || conflictingYear(item, updated)) return;
  const matches = updated.lines.filter(l => l.name === line).flatMap(l => l.episodes.filter(e => !e.generatedName && e.name === episode));
  if (matches.length === 1) return matches[0].url;
}

async function fetchJsonViaSource(
  source: VodSource,
  targetUrl: string,
  signal?: AbortSignal
): Promise<MacCmsApiPayload> {
  const { text } = await readFeed(source, targetUrl, signal);
  return JSON.parse(text.replace(/^\uFEFF/, '').trim()) as MacCmsApiPayload;
}

async function readWebFeed(url: string, proxy: boolean, signal: AbortSignal) {
  if (!proxy) {
    try {
      const res = await fetch(url, { signal });
      if (res.ok) {
        const text = await res.text();
        if (text.trim() && !looksLikeHtml(text)) return text;
      }
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  const res = await fetch(`/api/proxy/vod?url=${encodeURIComponent(url)}`, { signal });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `HTTP ${res.status}`);
  }
  return res.text();
}

export async function probeVodSource(source: VodSource): Promise<ProbeResult> {
  const checkedAt = Date.now();
  if (source.type === 'builtin') {
    return {
      ok: true,
      status: 200,
      latencyMs: 1,
      detectedFormat: 'builtin-catalog',
      itemCount: CURATED_CATALOG.length,
      checkedAt,
    };
  }
  const start = performance.now();
  try {
    const testUrl =
      source.type === 'maccms'
        ? buildVodApiUrl(source.url, { ac: detailAction(source), pg: 1 })
        : source.url;

    if (isPackagedRuntime() || source.type === 'maccms') {
      const { text, endpoint, xml } = await readFeed(source, testUrl);
      const latencyMs = Math.round(performance.now() - start);
      const trimmed = text.replace(/^\uFEFF/, '').trim();
      let detectedFormat: ProbeResult['detectedFormat'] = 'unknown';
      let itemCount: number | undefined;
      if (trimmed.startsWith('#EXTM3U')) {
        detectedFormat = 'm3u8';
        itemCount = (trimmed.match(/^#EXTINF:/gm) || []).length;
      } else if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (Array.isArray(parsed.list)) {
          detectedFormat = xml ? 'maccms-xml' : 'maccms-json';
          itemCount = parsed.list.length;
        } else {
          detectedFormat = 'json';
        }
      } else {
        detectedFormat = 'text';
      }
      if (source.type === 'maccms' && !detectedFormat.startsWith('maccms-')) {
        throw new Error('接口未返回 MacCMS 片单');
      }
      clearSourceFailure(source);
      return {
        ok: true,
        status: 200,
        latencyMs,
        detectedFormat,
        endpoint,
        itemCount,
        checkedAt,
      };
    }

    const res = await fetch(`/api/probe?url=${encodeURIComponent(testUrl)}`);
    const data = (await res.json()) as Omit<ProbeResult, 'checkedAt'>;
    return {
      ...data,
      checkedAt,
    };
  } catch (err) {
    return {
      ok: false,
      status: Number(String(err).match(/HTTP (\d{3})/)?.[1] || 0),
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof SyntaxError ? '源响应不是有效 JSON' : err instanceof Error ? err.message : '测速失败',
      checkedAt,
    };
  }
}

// 仅在内存中短时复用成功片单及失败片库请求，离开片库后仍可命中；刷新后旧请求不能重新填充缓存。
const catalogPages = new Map<string, { expires: number; network: string; page: RemoteCatalogPage }>();
const catalogFailures = new Map<string, { expires: number; message: string }>();
const searchRestrictedUntil = new Map<string, { until: number; temporary: boolean }>();
let catalogGeneration = 0;
export function clearCatalogPageCache() {
  catalogGeneration++;
  catalogPages.clear();
  catalogFailures.clear();
  searchRestrictedUntil.clear();
  sourceCategoryCache.clear();
  categoryLimits.clear();
  unsupportedFilterHints.clear();
  alternativeSourceCache.clear();
}

export function clearSourceFailure(source: VodSource) {
  catalogFailures.delete(sourceNetworkKey(source));
}

// Windows proxy changes do not necessarily fire an online or connection event.
// Avoid overlapping IPC reads; no proxy address or other configuration leaves Rust.
export function watchNetwork(onChange: () => void) {
  let closed = false, checking = false;
  let revision: string | undefined;
  const connection = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
  let type = connection?.type;
  const recover = () => {
    clearCatalogPageCache();
    resetFeedNetwork();
    onChange();
  };
  const changed = () => {
    if (type === connection?.type) return;
    type = connection?.type;
    if (navigator.onLine !== false) recover();
  };
  const check = async () => {
    if (checking || closed) return;
    checking = true;
    try {
      const next = await invokeNetwork('network_revision', {});
      if (closed || typeof next !== 'string' || !next) return;
      if (revision !== undefined && revision !== next) recover();
      revision = next;
    } catch {
      // Older shells can still recover via online and connection events.
    } finally { checking = false; }
  };
  window.addEventListener('online', recover);
  connection?.addEventListener('change', changed);
  let timer: number | undefined;
  if (isTauriRuntime()) {
    void check();
    timer = window.setInterval(check, 2000);
    window.addEventListener('focus', check);
  }
  return () => {
    closed = true;
    window.clearInterval(timer);
    window.removeEventListener('focus', check);
    window.removeEventListener('online', recover);
    connection?.removeEventListener('change', changed);
  };
}

export async function fetchRemoteCatalog(
  source: VodSource,
  options: {
    page?: number;
    typeId?: string;
    fresh?: boolean;
    keyword?: string;
    year?: string;
    area?: string;
    lang?: string;
  } = {},
  signal?: AbortSignal
): Promise<RemoteCatalogPage> {
  if (source.type === 'builtin') {
    const kw = (options.keyword || '').trim().toLowerCase();
    const filtered = kw
      ? CURATED_CATALOG.filter(
        (item) =>
          item.title.toLowerCase().includes(kw) ||
          (item.subtitle || '').toLowerCase().includes(kw) ||
          item.tags.some((t) => t.toLowerCase().includes(kw)) ||
          item.director.toLowerCase().includes(kw)
      )
      : CURATED_CATALOG;
    return {
      items: filtered,
      categories: [],
      page: 1,
      pageCount: 1,
      total: filtered.length,
    };
  }

  if (source.type !== 'maccms') {
    throw new Error('当前源类型不支持分类浏览，请使用 MacCMS JSON 或 XML 采集接口');
  }

  const params: Record<string, string | number> = {
    ac: detailAction(source),
    pg: options.page || 1,
  };
  if (options.typeId) params.t = options.typeId;
  if (options.keyword) params.wd = options.keyword;
  if (options.year) params.year = options.year;
  if (options.area) params.area = options.area;
  if (options.lang) params.lang = options.lang;

  if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
  const targetUrl = buildVodApiUrl(source.url, params);
  const cacheKey = !options.keyword && isPackagedRuntime()
    ? JSON.stringify([sourceNetworkKey(source), source.name, targetUrl]) : '';
  const generation = catalogGeneration;
  if (cacheKey) {
    const hit = catalogPages.get(cacheKey);
    if (!options.fresh && hit && hit.expires > Date.now()) return hit.page;
    catalogPages.delete(cacheKey);
  }
  // Only throttle repeated unfiltered feed requests. Searches and filters are independent.
  const feedKey = cacheKey && !options.typeId && !options.area && !options.year && !options.lang
    ? sourceNetworkKey(source) : null;
  if (feedKey && !options.fresh) {
    const failed = catalogFailures.get(feedKey);
    if (failed && failed.expires > Date.now()) {
      throw new Error(failed.message);
    }
    catalogFailures.delete(feedKey);
  }
  let payload: MacCmsApiPayload;
  try {
    payload = await fetchJsonViaSource(source, targetUrl, signal);
    if (generation === catalogGeneration && !signal?.aborted) clearSourceFailure(source);
  } catch (err) {
    if (
      feedKey &&
      generation === catalogGeneration &&
      !(err instanceof DOMException && err.name === 'AbortError') &&
      !signal?.aborted
    ) {
      const message = err instanceof Error ? err.message : '源连接失败';
      catalogFailures.set(feedKey, { expires: Date.now() + 15_000, message });
      if (catalogFailures.size > 64) {
        catalogFailures.delete(catalogFailures.keys().next().value!);
      }
    }
    throw err;
  }
  let rawList = Array.isArray(payload.list) ? payload.list : [];

  // Some AppleCMS sites (e.g. certain resource stations) respond with ac=videolist
  if (rawList.length === 0 && !options.keyword && !options.typeId && !options.year && !options.area && !options.lang && (options.page || 1) === 1) {
    try {
      const altParams = { ...params, ac: params.ac === 'detail' ? 'videolist' : 'detail' };
      const altPayload = await fetchJsonViaSource(
        source,
        buildVodApiUrl(source.url, altParams),
        signal
      );
      if (Array.isArray(altPayload.list) && altPayload.list.length > 0) {
        payload = altPayload;
        rawList = altPayload.list;
      }
    } catch {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      // Keep original response
    }
  }

  const categories = Array.isArray(payload.class)
    ? payload.class
      .map((c) => ({ id: String(c.type_id), name: String(c.type_name || '').trim() }))
      .filter((c) => c.id && c.name)
    : [];

  if (categories.length > 0 && generation === catalogGeneration && !signal?.aborted && !sourceCategoryCache.has(sourceNetworkKey(source))) {
    sourceCategoryCache.set(sourceNetworkKey(source), categories);
  }

  const total = Number(payload.total) || rawList.length;
  const result: RemoteCatalogPage = {
    items: rawList.map((item) => mapMacCmsItem(item, source)),
    categories,
    page: Number(payload.page) || 1,
    pageCount: Number(payload.pagecount) || 1,
    total,
  };
  if (cacheKey && result.items.length && generation === catalogGeneration && !signal?.aborted) {
    catalogPages.set(cacheKey, { expires: Date.now() + 180_000, network: sourceNetworkKey(source), page: result });
    if (catalogPages.size > 96) catalogPages.delete(catalogPages.keys().next().value!);
  }
  return result;
}

export function isRealMacCmsSource(source: VodSource): boolean {
  if (!source.enabled || source.type !== 'maccms') return false;
  try {
    const host = new URL(source.url).hostname.toLowerCase();
    return host !== 'example.com' && host !== 'www.example.com';
  } catch {
    return false;
  }
}

const sourceCategoryCache = new Map<string, { id: string; name: string }[]>();

export async function fetchSourceCategories(
  source: VodSource,
  signal?: AbortSignal
): Promise<{ id: string; name: string }[]> {
  const key = sourceNetworkKey(source);
  if (sourceCategoryCache.has(key)) {
    return sourceCategoryCache.get(key)!;
  }
  const generation = catalogGeneration;
  async function readIndex() {
    const payload = await fetchJsonViaSource(
      source,
      buildVodApiUrl(source.url, { ac: 'list' }),
      signal
    );
    const cats = Array.isArray(payload.class)
      ? payload.class
        .map((c) => ({ id: String(c.type_id), name: String(c.type_name || '').trim() }))
        .filter((c) => c.id && c.name)
      : [];
    if (cats.length > 0) {
      if (generation === catalogGeneration && !signal?.aborted) sourceCategoryCache.set(key, cats);
    }
    return cats;
  }
  let retryIndex = false;
  try {
    const cats = await readIndex();
    if (cats.length) return cats;
  } catch (error) {
    if (signal?.aborted) return [];
    retryIndex = interruptedFeed(error);
  }

  // Fallback: some stations only return class list on ac=detail&pg=1
  try {
    const detail = await fetchRemoteCatalog(source, { page: 1 }, signal);
    if (detail.categories.length > 0) {
      return detail.categories;
    }
  } catch {
    // ignore fallback failure
  }
  if (retryIndex && generation === catalogGeneration && !signal?.aborted) {
    try {
      await waitForFeedRetry(signal);
      if (generation === catalogGeneration) return sourceCategoryCache.get(key) ?? await readIndex();
    } catch {
      // Feeds without a usable index can still be filtered by their mixed pages.
    }
  }
  return [];
}

const CHANNEL_KEYWORDS: Record<string, RegExp> = {
  电影: /电影|动作片|喜剧片|爱情片|科幻片|恐怖片|剧情片|战争片|灾难片|奇幻片|悬疑片|惊悚片|犯罪片|动画片|邵氏|歌舞片|传记片|冒险片|古装片|武侠片|伦理片|理论片|家庭片|故事片|院线片|魔幻片|枪战片|警匪片/,
  剧集: /连续剧|电视剧|剧集|国产剧|大陆剧|内地剧|香港剧|港剧|台湾剧|台剧|韩国剧|韩剧|欧美剧|美剧|英剧|日本剧|日剧|泰国剧|泰剧|海外剧|港台剧|日韩剧|其他剧|其它剧|网剧|新马剧|马泰剧/,
  动漫: /动漫|动画|番剧|国漫|日漫|卡通|漫剧/,
  综艺: /综艺|真人秀|脱口秀/,
  纪录片: /纪录|记录片|纪实/,
  短剧: /短剧|微剧|爽文|反转|都市日常|现代言情|古装仙侠|重生|穿越|脑洞|女恋|总裁|闪婚|离婚|漫剧|逆袭|赘婿|甜宠|战神|萌宝/,
  体育: /体育|足球|篮球|网球|斯诺克|排球|台球|乒乓球|羽毛球|奥运|中超|英超|西甲|欧冠|NBA/i,
};

function categoryMatches(name: string, channel: string) {
  if (channel === '电影' && /解说|预告|花絮|纪录|记录片|综艺|动漫|短剧|连续剧|电视剧/.test(name)) return false;
  if (channel === '剧集' && /短剧|微剧|漫剧|解说/.test(name)) return false;
  return CHANNEL_KEYWORDS[channel]?.test(name) ?? name.toLowerCase().includes(channel.toLowerCase());
}

const GENRE_ALIASES: Record<string, RegExp> = {
  动作: /动作|武侠|功夫|枪战|警匪/,
  喜剧: /喜剧|搞笑|幽默/,
  爱情: /爱情|言情|浪漫|甜宠/,
  科幻: /科幻|赛博|末世|星际/,
  奇幻: /奇幻|魔幻|玄幻|仙侠/,
  悬疑: /悬疑|推理|烧脑|侦探/,
  惊悚: /惊悚|悬疑|恐怖/,
  恐怖: /恐怖|鬼片|惊悚|灵异/,
  剧情: /剧情/,
  动画: /动画|动漫|番剧|卡通/,
  动漫: /动漫|动画|番剧/,
  战争: /战争|抗战|谍战|军事/,
  冒险: /冒险|探险/,
  家庭: /家庭|亲情|婚姻|伦理/,
  古装: /古装|历史|武侠|仙侠|宫廷/,
  犯罪: /犯罪|黑帮|警匪|刑侦/,
  纪录: /纪录|记录|纪实/,
};

export interface CatalogFilterCriteria {
  channel: string;
  genre: string;
  region: string;
  year: string;
  language: string;
}

export function matchChannel(item: MediaItem, channel: string): boolean {
  if (!channel || channel === '全部') return true;
  const category = item.category || '';
  if (categoryMatches(category, channel)) return true;
  if (/解说|预告|花絮/.test(category) ||
      Object.keys(CHANNEL_KEYWORDS).some(key => categoryMatches(category, key))) return false;
  return item.tags.some(tag => categoryMatches(tag, channel));
}

export function matchGenre(item: MediaItem, genre: string): boolean {
  if (!genre || genre === '全部') return true;
  const g = genre.trim();
  const hay = `${item.category} ${item.tags.join(' ')} ${item.title}`.toLowerCase();
  if (hay.includes(g.toLowerCase())) return true;
  const alias = GENRE_ALIASES[g];
  if (alias && alias.test(hay)) return true;
  return false;
}

export function matchRegion(item: MediaItem, region: string): boolean {
  if (!region || region === '全部') return true;
  const r = (item.region || '').trim();
  if (!r || r === '未知地区') return false;
  if (region === '其他') {
    const known = /中国|大陆|内地|国产|香港|台湾|港台|美国|欧美|日本|韩国|日韩|英国|法国|荷兰|china|usa|uk|japan|korea|france|netherlands/i;
    return !known.test(r);
  }
  if (region === '中国大陆') {
    return /大陆|内地|国产|china/i.test(r) || (/中国/.test(r) && !/^(中国)?(香港|台湾)$/i.test(r));
  }
  if (region === '中国香港') return /香港|港台|hk|hong\s*kong/i.test(r);
  if (region === '中国台湾') return /台湾|港台|tw|taiwan/i.test(r);
  if (region === '美国') return /美国|欧美|usa|\bus\b/i.test(r);
  if (region === '英国') return /英国|欧美|\buk\b|britain|england/i.test(r);
  if (region === '法国') return /法国|欧美|france/i.test(r);
  if (region === '荷兰') return /荷兰|欧美|netherlands/i.test(r);
  if (region === '日本') return /日本|日韩|japan/i.test(r);
  if (region === '韩国') return /韩国|日韩|korea/i.test(r);
  return r.toLowerCase().includes(region.toLowerCase());
}

export function matchYear(item: MediaItem, year: string): boolean {
  if (!year || year === '全部') return true;
  if (!item.year || item.year <= 0) return false;
  if (year === '90年代') return item.year >= 1990 && item.year <= 1999;
  if (year === '80年代') return item.year >= 1980 && item.year <= 1989;
  if (year === '70年代') return item.year >= 1970 && item.year <= 1979;
  if (year === '60年代') return item.year >= 1960 && item.year <= 1969;
  return String(item.year) === year;
}

export function matchLanguage(item: MediaItem, lang: string): boolean {
  if (!lang || lang === '全部') return true;
  const l = (item.language || '').trim();
  if (!l || l === '未知语言') return false;
  if (lang === '其他') {
    const known = /国语|普通话|汉语|中文|华语|mandarin|粤语|广东话|白话|cantonese|英语|英文|english|日语|日文|japanese|韩语|韩文|korean|无对白|无声|静音|默片/i;
    return !known.test(l);
  }
  if (lang === '国语') return /国语|普通话|汉语|中文|华语|mandarin/i.test(l);
  if (lang === '粤语') return /粤语|广东话|白话|cantonese/i.test(l);
  if (lang === '英语') return /英语|英文|english/i.test(l);
  if (lang === '日语') return /日语|日文|japanese/i.test(l);
  if (lang === '韩语') return /韩语|韩文|korean/i.test(l);
  if (lang === '无对白') return /无对白|无声|静音|默片/i.test(l);
  return l.toLowerCase().includes(lang.toLowerCase());
}

export function matchesCatalogFilters(
  item: MediaItem,
  criteria: Partial<CatalogFilterCriteria>,
  skip?: { channel?: boolean; genre?: boolean }
): boolean {
  if (!skip?.channel && criteria.channel && !matchChannel(item, criteria.channel)) return false;
  if (!skip?.genre && criteria.genre && !matchGenre(item, criteria.genre)) return false;
  if (criteria.region && !matchRegion(item, criteria.region)) return false;
  if (criteria.year && !matchYear(item, criteria.year)) return false;
  if (criteria.language && !matchLanguage(item, criteria.language)) return false;
  return true;
}

export function findMatchingTypeIdsDetailed(
  categories: { id: string; name: string }[],
  channel = '全部',
  genre = '全部'
): { typeIds: string[]; matchedChannel: boolean; matchedGenre: boolean } {
  if (!categories.length) {
    return { typeIds: [], matchedChannel: false, matchedGenre: false };
  }

  const genreRe =
    genre !== '全部'
      ? GENRE_ALIASES[genre] || new RegExp(genre.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : null;

  // Some APIs file titles under both broad and narrow names. Never discard
  // a parent or truncate the tail of the station's category list.
  const byChannel = channel === '全部' ? categories : categories.filter(c => categoryMatches(c.name, channel));
  const byGenre = genreRe ? byChannel.filter(c => genreRe.test(c.name)) : [];
  const chosen = byGenre.length ? byGenre : channel === '全部' ? [] : byChannel;
  return {
    typeIds: [...new Set(chosen.map(c => c.id))],
    matchedChannel: channel !== '全部' && chosen.length > 0,
    matchedGenre: byGenre.length > 0,
  };
}

export function findMatchingTypeIds(
  categories: { id: string; name: string }[],
  channel = '全部',
  genre = '全部'
): string[] {
  return findMatchingTypeIdsDetailed(categories, channel, genre).typeIds;
}

export interface SourceTotalBreakdown {
  id: string;
  name: string;
  total: number;
}

export interface FailedSourceInfo {
  id: string;
  name: string;
  error: string;
  retryPage?: { page: number; typeId?: string; year?: string; area?: string; lang?: string };
}

export class CategoryLoadError extends Error {
  constructor(readonly failures: FailedSourceInfo[]) {
    super(failures[0].error);
  }
}

export interface AggregatedCatalogResult {
  items: MediaItem[];
  categories: { id: string; name: string }[];
  page: number;
  pageCount: number;
  total: number;
  sourceTotals: SourceTotalBreakdown[];
  failedSources?: FailedSourceInfo[];
  matchedByTypeId: boolean;
  matchedChannelByTypeId: boolean;
  matchedGenreByTypeId: boolean;
}

export interface ScanCatalogResult extends AggregatedCatalogResult {
  nextPage: number;
  scannedPages: number;
  exhausted: boolean;
}

interface TaggedRequestMeta {
  sourceId: string;
  sourceName: string;
  typeId?: string;
}

function summarizePerSourceTotals(
  settled: PromiseSettledResult<RemoteCatalogPage>[],
  metas: TaggedRequestMeta[]
): {
  totalSum: number;
  sourceTotals: SourceTotalBreakdown[];
  maxPageCount: number;
} {
  // Group totals per sourceId, distinguishing multi-typeId sums vs multi-page max
  const grouped = new Map<
    string,
    { name: string; byTypeId: Map<string, number>; feedMax: number }
  >();
  let maxPageCount = 1;

  settled.forEach((res, idx) => {
    if (res.status !== 'fulfilled') return;
    const meta = metas[idx];
    maxPageCount = Math.max(maxPageCount, res.value.pageCount);
    const current = grouped.get(meta.sourceId) || {
      name: meta.sourceName,
      byTypeId: new Map<string, number>(),
      feedMax: 0,
    };
    if (meta.typeId) {
      const prev = current.byTypeId.get(meta.typeId) || 0;
      current.byTypeId.set(meta.typeId, Math.max(prev, res.value.total));
    } else {
      current.feedMax = Math.max(current.feedMax, res.value.total);
    }
    grouped.set(meta.sourceId, current);
  });

  const sourceTotals: SourceTotalBreakdown[] = [];
  let totalSum = 0;

  grouped.forEach((entry, id) => {
    let sourceTotal = entry.feedMax;
    if (entry.byTypeId.size > 0) {
      let typeSum = 0;
      entry.byTypeId.forEach((v) => {
        typeSum += v;
      });
      sourceTotal = Math.max(sourceTotal, typeSum);
    }
    sourceTotals.push({ id, name: entry.name, total: sourceTotal });
    totalSum += sourceTotal;
  });

  return { totalSum, sourceTotals, maxPageCount };
}

export async function fetchAggregatedMacCmsCatalog(
  macCmsSources: VodSource[],
  page = 1,
  signal?: AbortSignal,
  filterOptions?: {
    channel?: string;
    genre?: string;
    onFirstItems?: (
      items: MediaItem[],
      meta?: { total: number; pageCount: number; sourceTotals: SourceTotalBreakdown[] }
    ) => void;
    onPartialResult?: (partial: AggregatedCatalogResult) => void;
  }
): Promise<AggregatedCatalogResult> {
  if (macCmsSources.length === 0) {
    return {
      items: [],
      categories: [],
      page: 1,
      pageCount: 1,
      total: 0,
      sourceTotals: [],
      matchedByTypeId: false,
      matchedChannelByTypeId: false,
      matchedGenreByTypeId: false,
    };
  }

  const channel = filterOptions?.channel || '全部';
  const genre = filterOptions?.genre || '全部';
  if (channel !== '全部' || genre !== '全部') {
    return scanCatalogWithFilters(macCmsSources,
      { channel, genre, year: '全部', region: '全部', language: '全部' },
      { startPage: page, maxRounds: 1, pagesPerSourcePerRound: 1, signal,
        onPartialResult: filterOptions?.onPartialResult });
  }
  const requests: Promise<RemoteCatalogPage>[] = [];
  const metas: TaggedRequestMeta[] = [];
  // When 3+ sources are enabled on home feed, fetch 1 page per source (already 60–80+ items)
  // so slow direct connections aren't saturated by 2x parallel requests.
  const pagesPerSource = macCmsSources.length >= 3 ? 1 : 2;

  const buildSnapshot = (
    settledList: (PromiseSettledResult<RemoteCatalogPage> | null)[],
    includePendingFailed: boolean
  ): { result: AggregatedCatalogResult; firstError: string | null } => {
    const seenIds = new Set<string>();
    const items: MediaItem[] = [];
    const categoryMap = new Map<string, string>();
    const sourceStatus = new Map<string, { name: string; ok: boolean; error?: string }>();
    const presentSettled: PromiseSettledResult<RemoteCatalogPage>[] = [];
    const presentMetas: TaggedRequestMeta[] = [];
    let firstError: string | null = null;

    settledList.forEach((res, idx) => {
      if (!res) return;
      const meta = metas[idx];
      presentSettled.push(res);
      presentMetas.push(meta);
      const st = sourceStatus.get(meta.sourceId) || { name: meta.sourceName, ok: false };
      if (res.status === 'fulfilled') {
        st.ok = true;
        res.value.items.forEach((item) => {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            items.push(item);
          }
        });
        res.value.categories.forEach((c) => {
          if (!categoryMap.has(c.name)) categoryMap.set(c.name, c.id);
        });
      } else {
        const msg = res.reason instanceof Error ? res.reason.message : '远端源加载失败';
        if (!st.error) st.error = msg;
        if (!firstError) firstError = msg;
      }
      sourceStatus.set(meta.sourceId, st);
    });

    const failedSources: FailedSourceInfo[] = [];
    if (includePendingFailed) {
      sourceStatus.forEach((st, id) => {
        if (!st.ok) {
          failedSources.push({ id, name: st.name, error: st.error || '连接失败' });
        }
      });
    } else {
      // During progressive streaming, report a source as failed once ALL its requests settled with error
      const totalReqsPerSource = new Map<string, number>();
      const settledReqsPerSource = new Map<string, number>();
      metas.forEach((m, idx) => {
        totalReqsPerSource.set(m.sourceId, (totalReqsPerSource.get(m.sourceId) || 0) + 1);
        if (settledList[idx]) {
          settledReqsPerSource.set(m.sourceId, (settledReqsPerSource.get(m.sourceId) || 0) + 1);
        }
      });
      sourceStatus.forEach((st, id) => {
        if (!st.ok && settledReqsPerSource.get(id) === totalReqsPerSource.get(id)) {
          failedSources.push({ id, name: st.name, error: st.error || '连接失败' });
        }
      });
    }

    const { totalSum, sourceTotals, maxPageCount } = summarizePerSourceTotals(
      presentSettled,
      presentMetas
    );
    const dedupedItems = dedupeMediaItems(items);
    const pageCount =
      pagesPerSource === 1
        ? maxPageCount
        : Math.max(1, Math.ceil(maxPageCount / 2));

    return {
      firstError,
      result: {
        items: dedupedItems,
        categories: Array.from(categoryMap.entries()).map(([name, id]) => ({ id, name })),
        page,
        pageCount,
        total: totalSum || dedupedItems.length,
        sourceTotals,
        failedSources: failedSources.length > 0 ? failedSources : undefined,
        matchedByTypeId: false,
        matchedChannelByTypeId: false,
        matchedGenreByTypeId: false,
      },
    };
  };

  let onFirstItems = filterOptions?.onFirstItems;
  macCmsSources.forEach((src) => {
    const p1 = pagesPerSource === 1 ? page : (page - 1) * 2 + 1;
    const firstPage = fetchRemoteCatalog(src, { page: p1 }, signal);
    // Preview the first non-empty front page without waiting for slower sources or page 2.
    requests.push(onFirstItems ? firstPage.then((result) => {
      if (onFirstItems && result.items.length && !signal?.aborted) {
        onFirstItems(dedupeMediaItems(result.items), {
          total: result.total,
          pageCount:
            pagesPerSource === 1
              ? Math.max(1, result.pageCount)
              : Math.max(1, Math.ceil(result.pageCount / 2)),
          sourceTotals:
            result.total > 0 ? [{ id: src.id, name: src.name, total: result.total }] : [],
        });
        onFirstItems = undefined;
      }
      return result;
    }) : firstPage);
    metas.push({ sourceId: src.id, sourceName: src.name });
    if (pagesPerSource === 2) {
      requests.push(fetchRemoteCatalog(src, { page: p1 + 1 }, signal));
      metas.push({ sourceId: src.id, sourceName: src.name });
    }
  });
  const onPartialResult = filterOptions?.onPartialResult;
  const liveSettled: (PromiseSettledResult<RemoteCatalogPage> | null)[] = Array(
    requests.length
  ).fill(null);

  const trackedRequests = onPartialResult
    ? requests.map((req, idx) =>
        req.then(
          (value) => {
            liveSettled[idx] = { status: 'fulfilled', value };
            if (!signal?.aborted) {
              const { result } = buildSnapshot(liveSettled, false);
              if (result.items.length > 0 || (result.failedSources && result.failedSources.length > 0)) {
                onPartialResult(result);
              }
            }
            return value;
          },
          (reason) => {
            liveSettled[idx] = { status: 'rejected', reason };
            if (!signal?.aborted) {
              const { result } = buildSnapshot(liveSettled, false);
              if (result.items.length > 0 || (result.failedSources && result.failedSources.length > 0)) {
                onPartialResult(result);
              }
            }
            throw reason;
          }
        )
      )
    : requests;

  const settled = await Promise.allSettled(trackedRequests);
  const { result, firstError } = buildSnapshot(settled, true);

  if (result.items.length === 0 && firstError) {
    throw new Error(firstError);
  }

  return result;
}

// Page limits are tied to the actual endpoint, category and server-side filters.
// A category ending on page 1 must neither be fetched again nor end its siblings.
const categoryLimits = new Map<string, { pages: number; total: number; expires: number }>();
// Learn only after the same category succeeds without an optional hint. Source
// configuration changes and an explicit catalog refresh both reset this state.
const unsupportedFilterHints = new Map<string, number>();

// The native client has already tried the permitted routes. Only a connection
// interruption merits another attempt here, never a rejected query or bad data.
function interruptedFeed(error: unknown) {
  if (!(error instanceof Error) || error.name === 'AbortError') return false;
  const message = error.message;
  return !/HTTP \d{3}|证书|业务错误|验证|禁止|无效|字段不完整/.test(message) &&
    /TLS握手失败|连接被重置|连接被中断|连接意外断开|源连接失败，请检查网络|Failed to fetch|Load failed/.test(message);
}

function waitForFeedRetry(signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, 800);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function scanCatalogWithFilters(
  macCmsSources: VodSource[],
  criteria: CatalogFilterCriteria,
  options: {
    startPage?: number;
    explicitTypeId?: string;
    targetCount?: number;
    maxRounds?: number;
    pagesPerSourcePerRound?: number;
    existingIds?: Set<string>;
    signal?: AbortSignal;
    onProgress?: (info: { scannedPages: number; matchedCount: number; items: MediaItem[] }) => void;
    onPartialResult?: (partial: AggregatedCatalogResult) => void;
  } = {}
): Promise<ScanCatalogResult> {
  const start = Math.max(1, options.startPage || 1);
  const signal = options.signal;
  const generation = catalogGeneration;
  const { channel, genre, year, region, language } = criteria;
  // Use the same hint on every page. Some feeds ignore it, so always verify locally.
  const hint = /^\d{4}$/.test(year) ? { year }
    : region !== '全部' && region !== '其他' ? { area: region.replace(/^中国/, '') }
    : language !== '全部' && language !== '其他' ? { lang: language } : {};
  const seen = new Set(options.existingIds);
  const collected: MediaItem[] = [];
  const categories = new Map<string, string>();
  const totals = new Map<string, SourceTotalBreakdown>();
  const failures = new Map<string, FailedSourceInfo>();
  let maxPageCount = 1;
  let cursor = start;
  let hasTypes = false;
  let allChannel = channel !== '全部';
  let allGenre = genre !== '全部';
  let success = false;

  const snapshot = (): AggregatedCatalogResult => {
    const items = macCmsSources.length > 1 ? dedupeMediaItems(collected) : [...collected];
    const sourceTotals = [...totals.values()];
    return {
      items, page: start, pageCount: maxPageCount,
      categories: Array.from(categories, ([id, name]) => ({ id, name })),
      total: sourceTotals.reduce((sum, row) => sum + row.total, 0) || items.length,
      sourceTotals,
      failedSources: failures.size ? [...failures.values()] : undefined,
      matchedByTypeId: hasTypes,
      matchedChannelByTypeId: allChannel,
      matchedGenreByTypeId: allGenre,
    };
  };

  async function planFor(source: VodSource) {
    const explicit = macCmsSources.length === 1 && options.explicitTypeId;
    const cats = !explicit && (channel !== '全部' || genre !== '全部')
      ? await fetchSourceCategories(source, signal) : [];
    signal?.throwIfAborted();
    cats.forEach(c => categories.set(c.id, c.name));
    const match = explicit
      ? { typeIds: [explicit], matchedChannel: true, matchedGenre: false }
      : findMatchingTypeIdsDetailed(cats, channel, genre);
    hasTypes ||= match.typeIds.length > 0;
    allChannel &&= match.matchedChannel;
    allGenre &&= match.matchedGenre;
    const targets = (match.typeIds.length ? match.typeIds : [undefined]).map(typeId => {
      const key = JSON.stringify([sourceNetworkKey(source), typeId, hint]);
      const previous = categoryLimits.get(key);
      const limit = start > 1 && previous && previous.expires > Date.now() ? previous : undefined;
      if (limit) maxPageCount = Math.max(maxPageCount, limit.pages);
      return { key, typeId, limit };
    });
    return { source, targets, match };
  }

  const plans = macCmsSources.map(planFor);
  const concurrency = macCmsSources.length === 1 ? 4 : 2;
  // One cursor for every source. Mixing strides used to skip pages of the
  // categorized feeds when another feed had no usable category list.
  const multipleCategories = plans.length === 1
    ? (await plans[0]).targets.length > 1
    : channel !== '全部' || genre !== '全部';
  const stride = Math.max(1, options.pagesPerSourcePerRound ?? (multipleCategories ? 1 : concurrency));
  let progress = 0;

  async function readRound(plan: Awaited<ReturnType<typeof planFor>>) {
    const { source, targets, match } = plan;
    const hintKey = JSON.stringify([sourceNetworkKey(source), Object.keys(hint)]);
    const queue: { pg: number; target: typeof targets[number] }[] = [];
    for (let pg = cursor; pg < cursor + stride; pg++) {
      for (const target of targets) {
        if (!target.limit || pg <= target.limit.pages) queue.push({ pg, target });
      }
    }
    const updateTotal = () => totals.set(source.id, {
      id: source.id, name: source.name,
      total: targets.reduce((sum, t) => sum + (t.limit?.total || 0), 0),
    });
    if (!queue.length) {
      updateTotal();
      return;
    }
    const interrupted: typeof queue = [];
    let next = 0;
    async function worker(jobs: typeof queue, retrying: boolean) {
      while (next < jobs.length) {
        signal?.throwIfAborted();
        const { pg, target } = jobs[next++];
        if (target.limit && pg > target.limit.pages) continue;
        let result: RemoteCatalogPage;
        const pageOptions = { page: pg, typeId: target.typeId };
        const optional = (unsupportedFilterHints.get(hintKey) ?? 0) > Date.now() ? {} : hint;
        let request = { ...pageOptions, ...optional };
        try {
          try {
            result = await fetchRemoteCatalog(source, retrying ? { ...request, fresh: true } : request, signal);
          } catch (error) {
            signal?.throwIfAborted();
            if (!Object.keys(optional).length || !(error instanceof Error) ||
                !/业务错误|HTTP (400|403|405|422)\b/.test(error.message)) throw error;
            request = pageOptions;
            result = await fetchRemoteCatalog(source, retrying ? { ...request, fresh: true } : request, signal);
            if (generation === catalogGeneration && !signal?.aborted) {
              unsupportedFilterHints.set(hintKey, Date.now() + 10 * 60_000);
              if (unsupportedFilterHints.size > 256) unsupportedFilterHints.delete(unsupportedFilterHints.keys().next().value!);
            }
          }
        } catch (error) {
          signal?.throwIfAborted();
          const transient = interruptedFeed(error);
          if (transient && !retrying) {
            interrupted.push({ pg, target });
            continue;
          }
          failures.set(source.id, {
            id: source.id, name: source.name,
            error: error instanceof Error ? error.message : '分类请求失败',
            retryPage: request,
          });
          if (transient) return;
          continue;
        }
        signal?.throwIfAborted();
        success = true;
        // An out-of-range empty page may report pagecount=0 and total=0.
        if (pg === 1 || result.items.length || result.total) {
          target.limit = { pages: result.pageCount, total: result.total, expires: Date.now() + 180_000 };
          if (generation === catalogGeneration) {
            categoryLimits.set(target.key, target.limit);
            if (categoryLimits.size > 512) categoryLimits.delete(categoryLimits.keys().next().value!);
          }
        }
        maxPageCount = Math.max(maxPageCount, result.pageCount);
        updateTotal();
        result.categories.forEach(c => categories.set(c.id, c.name));
        const before = collected.length;
        for (const item of result.items) {
          if (seen.has(item.id) || !matchesCatalogFilters(item, criteria, {
            channel: match.matchedChannel, genre: match.matchedGenre,
          })) continue;
          seen.add(item.id);
          collected.push(item);
        }
        if (collected.length > before) {
          progress = Math.max(progress, pg - start + 1);
          options.onProgress?.({
            scannedPages: progress, matchedCount: collected.length, items: [...collected],
          });
          options.onPartialResult?.(snapshot());
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker(queue, false)));
    // Keep successful pages visible. Replay only interrupted pages, one at a
    // time per source, and stop the replay if connectivity is still down.
    if (interrupted.length) {
      await waitForFeedRetry(signal);
      next = 0;
      await worker(interrupted, true);
    }
  }

  for (let round = 0; round < (options.maxRounds ?? 4); round++) {
    signal?.throwIfAborted();
    // A fast source can start sending posters while another source is still loading its index.
    await Promise.all(plans.map(async plan => readRound(await plan)));
    signal?.throwIfAborted();
    if (!success && failures.size) throw new CategoryLoadError([...failures.values()]);
    cursor += stride;
    options.onProgress?.({
      scannedPages: Math.max(0, Math.min(cursor - 1, maxPageCount) - start + 1),
      matchedCount: collected.length, items: [...collected],
    });
    if (cursor > maxPageCount || collected.length >= (options.targetCount ?? 20)) break;
  }

  return {
    ...snapshot(), nextPage: cursor,
    scannedPages: Math.max(0, Math.min(cursor - 1, maxPageCount) - start + 1),
    exhausted: cursor > maxPageCount,
  };
}

// Reuse transient rejections briefly for automatic lookups only. An explicit
// search must be able to recover immediately, even without an online event.
async function keywordSearch(source: VodSource, keyword: string, signal?: AbortSignal, automatic = false): Promise<MediaItem[] | undefined> {
  const key = sourceNetworkKey(source);
  const restriction = searchRestrictedUntil.get(key);
  if (catalogOnlyFeed(source) || (restriction && restriction.until > Date.now() && (automatic || !restriction.temporary))) return;
  const generation = catalogGeneration;
  try {
    const result = await fetchRemoteCatalog(source, { keyword, page: 1 }, signal);
    if (generation === catalogGeneration && !signal?.aborted) searchRestrictedUntil.delete(key);
    return result.items;
  } catch (err) {
    if (signal?.aborted || !(err instanceof Error && searchDenied.test(err.message))) throw err;
    if (generation === catalogGeneration) {
      if (searchRestrictedUntil.size >= 128) searchRestrictedUntil.clear();
      const temporary = !err.message.split('；').every(message => message.includes('接口禁止关键词搜索'));
      searchRestrictedUntil.set(key, { until: Date.now() + (temporary ? 3000 : 10 * 60_000), temporary });
    }
  }
}

// Search pages already in memory, then at most two pages of an open catalogue.
// Category IDs and playback addresses always come from the target feed.
async function matchCatalog(
  source: VodSource, matches: (item: MediaItem) => boolean, hint: MediaItem | undefined, signal?: AbortSignal
): Promise<MediaItem[]> {
  signal?.throwIfAborted();
  const network = sourceNetworkKey(source);
  const hits = new Map<string, MediaItem>();
  const collect = (page: RemoteCatalogPage) => {
    for (const item of page.items) if (matches(item)) hits.set(item.id, item);
  };
  for (const entry of catalogPages.values()) {
    if (entry.network === network && entry.expires > Date.now()) collect(entry.page);
  }
  if (hits.size) return [...hits.values()];

  let typeId: string | undefined;
  if (hint?.category && hint.category !== '影视') {
    const categories = await fetchSourceCategories(source, signal);
    signal?.throwIfAborted();
    typeId = categories.find(c => c.name === hint.category)?.id;
    if (!typeId) {
      const aliases = [['台湾综艺', '香港综艺', '港台综艺'], ['内地综艺', '大陆综艺'],
        ['日剧', '日本剧'], ['港剧', '香港剧'], ['韩剧', '韩国剧'], ['台剧', '台湾剧'],
        ['国产剧', '大陆剧', '内地剧']].find(group => group.includes(hint.category));
      const related = categories.filter(c => aliases?.includes(c.name));
      if (related.length === 1) typeId = related[0].id;
    }
    if (!typeId) {
      const channel = Object.keys(CHANNEL_KEYWORDS).find(name => matchChannel(hint, name));
      const possible = findMatchingTypeIds(categories, channel ?? hint.category);
      if (possible.length === 1) typeId = possible[0];
    }
  }
  const first = await fetchRemoteCatalog(source, { page: 1, typeId }, signal);
  collect(first);
  if (!hits.size && first.pageCount > 1) {
    collect(await fetchRemoteCatalog(source, { page: 2, typeId }, signal));
  }
  signal?.throwIfAborted();
  return [...hits.values()];
}

export async function searchAllSources(
  keyword: string,
  sources: VodSource[],
  signal?: AbortSignal,
  onResult?: (result: SourceSearchResult) => void
): Promise<SourceSearchResult[]> {
  const q = keyword.trim().toLowerCase();
  if (!q) return [];

  const enabled = sources.filter(
    (s) => s.enabled && (s.type === 'builtin' || isRealMacCmsSource(s))
  );

  const start = performance.now();
  const remote = enabled.map(s => s.type === 'maccms' ? keywordSearch(s, keyword, signal) : Promise.resolve([]));
  // A matching title from another source can suggest a category. Never wait for a slow
  // source beyond this budget, and never send search terms to catalogue-only feeds.
  const categoryHint = new Promise<MediaItem | undefined>(resolve => {
    const finish = (item?: MediaItem) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(item);
    };
    const stop = () => finish();
    const timer = setTimeout(stop, 2500);
    signal?.addEventListener('abort', stop, { once: true });
    let remaining = remote.length;
    if (!remaining || signal?.aborted) stop();
    for (const request of remote) {
      void request.catch(() => undefined).then(items => {
        const match = items?.find(item => normalizeMediaTitle(item.title) === normalizeMediaTitle(keyword))
          ?? items?.find(item => item.title.toLowerCase().includes(q));
        if (match || --remaining === 0) finish(match);
      });
    }
  });
  const searchOne = async (source: VodSource, index: number): Promise<SourceSearchResult> => {
      if (source.id === BUILTIN_SOURCE_ID || source.type === 'builtin') {
        const items = CURATED_CATALOG.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            (item.subtitle || '').toLowerCase().includes(q) ||
            item.category.toLowerCase().includes(q) ||
            item.region.toLowerCase().includes(q) ||
            item.director.toLowerCase().includes(q) ||
            item.tags.some((t) => t.toLowerCase().includes(q)) ||
            item.actors.some((a) => a.toLowerCase().includes(q))
        );
        return {
          sourceId: source.id,
          sourceName: source.name,
          items,
          latencyMs: Math.round(performance.now() - start),
        };
      }

      const found = await remote[index];
      const items = found ?? await matchCatalog(source, item =>
        [item.title, item.subtitle, item.director, ...item.actors, ...item.tags]
          .some(field => field?.toLowerCase().includes(q)), await categoryHint, signal);
      return {
        sourceId: source.id,
        sourceName: source.name,
        items,
        catalogOnly: found === undefined,
        latencyMs: Math.round(performance.now() - start),
      };
  };
  return Promise.all(enabled.map(async (source, index) => {
    const result = await searchOne(source, index).catch((reason: unknown): SourceSearchResult => ({
      sourceId: source.id,
      sourceName: source.name,
      items: [],
      latencyMs: Math.round(performance.now() - start),
      error: reason instanceof Error ? reason.message : '搜索超时或失败',
    }));
    if (!signal?.aborted) onResult?.(result);
    return result;
  }));
}

export interface AlternativeSourceMatch {
  sourceId: string;
  sourceName: string;
  item: MediaItem;
  latencyMs: number;
  isCurrent: boolean;
}

const TITLE_SUFFIX_RE =
  /[\s·\-_:：]*[(\[（【]?\s*(?:hd|bd|4k|1080p|720p|tc|ts|cam|国语版?|粤语版?|英语版?|中字|中英双字|抢先版|完整版|未删减版?|修复版|导演剪辑版|剧场版|加长版|纯净版|高清|(?:19|20)\d{2})\s*[)\]）】]?$/gi;

export function extractSearchTitle(rawTitle: string): string {
  let clean = (rawTitle || '').trim();
  // Repeatedly strip trailing quality/edition/year tags
  for (let i = 0; i < 4; i += 1) {
    const next = clean.replace(TITLE_SUFFIX_RE, '').trim();
    if (next === clean || next.length === 0) break;
    clean = next;
  }
  return clean || rawTitle.trim();
}

export function normalizeMediaTitle(rawTitle: string): string {
  return extractSearchTitle(rawTitle)
    .toLowerCase()
    .replace(/[\s·\-_:：,，.。!！?？'"《》()（）[\]【】/\\]/g, '');
}

function getMediaDedupeScore(item: MediaItem): number {
  let score = 0;
  if (item.posterUrl) score += 20;
  score += Math.min(10, item.lines.length * 3);
  const epCount = item.lines[0]?.episodes.length || 0;
  score += Math.min(10, epCount > 1 ? 4 + Math.floor(epCount / 10) : 2);
  if (item.rating > 0) score += 5;
  // Prefer cleaner title without redundant parenthetical year like （1978）
  if (!/[(\[（【]\s*(?:19|20)\d{2}\s*[)\]）】]/.test(item.title)) score += 3;
  return score;
}

export function dedupeMediaItems(items: MediaItem[]): MediaItem[] {
  const bestByKey = new Map<string, { item: MediaItem; score: number; index: number }>();

  items.forEach((item, idx) => {
    const normTitle = normalizeMediaTitle(item.title);
    const key = normTitle
      ? `${normTitle}::${item.year > 0 ? item.year : (item.region || '').trim()}`
      : item.id;
    const score = getMediaDedupeScore(item);
    const existing = bestByKey.get(key);
    if (!existing) {
      bestByKey.set(key, { item, score, index: idx });
    } else if (score > existing.score) {
      bestByKey.set(key, { item, score, index: existing.index });
    }
  });

  return Array.from(bestByKey.values())
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.item);
}

const alternativeSourceCache = new Map<
  string,
  { timestamp: number; matches: AlternativeSourceMatch[] }
>();
const ALT_CACHE_TTL_MS = 5 * 60 * 1000;

function conflictingYear(a: MediaItem, b: MediaItem) {
  return a.year > 0 && b.year > 0 && a.year !== b.year;
}

function pickBestTitleMatch(
  candidates: MediaItem[],
  targetItem: MediaItem,
  targetNorm: string
): MediaItem | null {
  return candidates
    .filter(c => targetNorm && normalizeMediaTitle(c.title) === targetNorm && !conflictingYear(targetItem, c))
    .sort((a, b) => score(b) - score(a))[0] ?? null;

  function score(c: MediaItem) {
    return (targetItem.year && c.year === targetItem.year ? 15 : 0)
      + (c.lines.length ? 8 : 0)
      + (c.lines.some(l => l.format === 'hls') ? 5 : 0);
  }
}

export interface SourceLookup {
  sourceId: string;
  match?: AlternativeSourceMatch;
  message?: string;
}

async function lookupSource(src: VodSource, current: MediaItem, signal?: AbortSignal): Promise<SourceLookup> {
  const start = performance.now();
  const target = normalizeMediaTitle(current.title);
  const sourceId = src.id;
  const found = await keywordSearch(src, extractSearchTitle(current.title), signal, true);
  const candidates = found ?? await matchCatalog(src, item =>
    normalizeMediaTitle(item.title) === target && !conflictingYear(current, item), current, signal);

  let best = pickBestTitleMatch(candidates, current, target);
  if (!best) return { sourceId, message: found === undefined ? '片单内未找到' : '未搜到同名影片' };
  if (!best.lines.length) {
    const ids = best.id.slice(sourceId.length + 2);
    if (/^\d+$/.test(ids)) {
      const data = await fetchJsonViaSource(src, buildVodApiUrl(src.url, { ac: detailAction(src), ids }), signal);
      const raw = data.list?.find(row => String(row.vod_id) === ids);
      if (raw && normalizeMediaTitle(raw.vod_name || '') === target) {
        const detail = mapMacCmsItem(raw, src);
        if (conflictingYear(current, detail) || conflictingYear(best, detail)) return { sourceId, message: '年份不符' };
        best = { ...detail, year: detail.year || best.year };
      }
    }
    if (!best.lines.length) return { sourceId, message: '无播放地址' };
  }

  return { sourceId, match: {
    sourceId, sourceName: src.name, item: best, isCurrent: false,
    latencyMs: Math.round(performance.now() - start),
  } };
}

export async function findAlternativeSourcesForMedia(
  currentItem: MediaItem,
  sources: VodSource[],
  options: { signal?: AbortSignal; forceRefresh?: boolean; onResult?: (result: SourceLookup) => void } = {}
): Promise<AlternativeSourceMatch[]> {
  const current: AlternativeSourceMatch = {
    sourceId: currentItem.sourceId, sourceName: currentItem.sourceName, item: currentItem,
    latencyMs: 0, isCurrent: true,
  };
  const others = sources.filter(s => isRealMacCmsSource(s) && s.id !== currentItem.sourceId);
  if (!currentItem.isRemote || others.length === 0) return [current];

  const generation = catalogGeneration;
  const cacheKey = JSON.stringify([currentItem.id, currentItem.title, currentItem.year,
    others.map(s => [sourceNetworkKey(s), s.name])]);
  const cached = alternativeSourceCache.get(cacheKey);
  if (!options.forceRefresh && cached && Date.now() - cached.timestamp < ALT_CACHE_TTL_MS) {
    for (const match of cached.matches) options.onResult?.({ sourceId: match.sourceId, match });
    return [current, ...cached.matches];
  }

  const results = await Promise.all(others.map(async src => {
    let result: SourceLookup;
    try {
      result = await lookupSource(src, currentItem, options.signal);
    } catch {
      result = { sourceId: src.id, message: '检索失败，可刷新' };
    }
    if (!options.signal?.aborted) options.onResult?.(result);
    return result;
  }));
  const matches = results.flatMap(r => r.match ? [r.match] : []);
  // Never cache a partial list. Refresh and network changes must retry missing results.
  if (generation === catalogGeneration && !options.signal?.aborted) {
    if (matches.length === others.length) {
      if (alternativeSourceCache.size >= 64) alternativeSourceCache.clear();
      alternativeSourceCache.set(cacheKey, { timestamp: Date.now(), matches });
    } else {
      alternativeSourceCache.delete(cacheKey);
    }
  }
  return [current, ...matches];
}

export interface SourceImportSummary {
  sources: VodSource[];
  format: 'wind-movie' | 'tvbox';
  skippedCount: number;
  tvboxSpiderCount: number;
}

/**
 * Strips // line comments and /* *\/ block comments outside JSON strings,
 * plus trailing commas — very common in community TVBox JSON configs.
 */
function stripJsonCommentsAndTrailingCommas(input: string): string {
  const src = input.replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escape = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }

    out += ch;
  }

  return out.replace(/,\s*([}\]])/g, '$1').trim();
}

function parseJsonLoose(raw: string): unknown {
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, '').trim());
  } catch {
    const cleaned = stripJsonCommentsAndTrailingCommas(raw);
    return JSON.parse(cleaned);
  }
}

export function parseSourceImportDetailed(raw: string, address?: string): SourceImportSummary {
  const parsed = raw.trimStart().startsWith('<') ? xmlSourceList(raw, address) : parseJsonLoose(raw);

  // Format 1: TVBox config ({ sites: [...] })
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as { sites?: unknown }).sites)
  ) {
    const sites = (parsed as { sites: unknown[] }).sites;
    const sources: VodSource[] = [];
    let skippedCount = 0;
    let tvboxSpiderCount = 0;

    sites.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') {
        skippedCount += 1;
        return;
      }
      const site = entry as Record<string, unknown>;
      const rawName = typeof site.name === 'string' ? site.name.trim() : '';
      const rawApi = typeof site.api === 'string' ? site.api.trim() : '';
      const rawKey = typeof site.key === 'string' ? site.key.trim() : `tvbox-${idx}`;
      const siteType = Number(site.type);

      if (!rawName || !rawApi) {
        skippedCount += 1;
        return;
      }

      if ((siteType === 0 || siteType === 1) && /^https?:\/\//i.test(rawApi)) {
        const xml = siteType === 0 || hasXmlApiHint(rawApi);
        sources.push({
          id: `tvbox-${rawKey}-${Date.now()}-${idx}`,
          name: rawName,
          type: 'maccms',
          provider: 'tvbox',
          ...(xml ? { format: 'xml' as const } : {}),
          url: rawApi,
          enabled: true,
          useProxy: true,
          priority: (siteType === 0 ? 20 : 10) + idx,
          description: `从 TVBox 配置导入（MacCMS ${xml ? 'XML' : 'JSON'} 采集接口）`,
        });
        return;
      }

      // Direct M3U8 playlist if present
      if (/^https?:\/\/.*\.m3u8(\?|$)/i.test(rawApi)) {
        sources.push({
          id: `tvbox-${rawKey}-${Date.now()}-${idx}`,
          name: rawName,
          type: 'm3u8',
          url: rawApi,
          enabled: true,
          useProxy: false,
          priority: 30 + idx,
          description: '从 TVBox 配置导入（M3U8 列表）',
        });
        return;
      }

      // HTTP(S) JS / JAR spider rules (type=3 or type=4) — keep disabled safely
      if (/^https?:\/\//i.test(rawApi) && (siteType === 3 || siteType === 4)) {
        tvboxSpiderCount += 1;
        sources.push({
          id: `tvbox-${rawKey}-${Date.now()}-${idx}`,
          name: rawName,
          type: 'js-rule',
          url: rawApi,
          enabled: false,
          useProxy: true,
          priority: 50 + idx,
          description: `TVBox 扩展规则（type=${siteType}，浏览器端不支持直接运行原生 Spider/JS 脚本，已安全停用）`,
        });
        return;
      }

      // Skip non-HTTP pseudo APIs like csp_XPath / csp_AppYs / etc.
      if (rawApi.startsWith('csp_')) {
        tvboxSpiderCount += 1;
      }
      skippedCount += 1;
    });

    return {
      sources,
      format: 'tvbox',
      skippedCount,
      tvboxSpiderCount,
    };
  }

  // Format 2: wind-movie array or { sources: [...] }
  let list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' &&
      parsed &&
      Array.isArray((parsed as { sources?: unknown }).sources)
      ? (parsed as { sources: unknown[] }).sources
      : null;

  // Like XML RSS, a single catalog needs its original URL to load future pages.
  // Never interpret the individual films as source definitions.
  if (!list && parsed && typeof parsed === 'object' && ('list' in parsed || 'class' in parsed)) {
    if (!address) throw new Error('这是 JSON 片单，请用接口地址添加数据源');
    const query = new URLSearchParams('ac=list');
    if (inspectFeed(raw, query) !== 'valid' && inspectFeed(raw, new URLSearchParams()) !== 'valid') {
      throw new Error('未找到有效的 MacCMS 分类或影片');
    }
    list = [{ name: new URL(address).hostname, url: address }];
  }
  if (!list) {
    throw new Error('无法识别的 JSON 格式：请粘贴源数组、{ "sources": [...] } 或 TVBox { "sites": [...] } 配置');
  }

  let skippedCount = 0;
  const sources = list
    .map((entry, idx): VodSource | null => {
      if (!entry || typeof entry !== 'object') {
        skippedCount += 1;
        return null;
      }
      const obj = entry as Record<string, unknown>;
      const url =
        typeof obj.url === 'string'
          ? obj.url.trim()
          : typeof obj.api === 'string'
            ? obj.api.trim()
            : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!url || !name || !/^https?:\/\//i.test(url)) {
        skippedCount += 1;
        return null;
      }
      const rawType = typeof obj.type === 'string' ? obj.type : 'maccms';
      const type =
        rawType === 'builtin' || rawType === 'm3u8' || rawType === 'js-rule'
          ? rawType
          : 'maccms';
      const backupUrls = type === 'maccms' ? validBackupUrls(url, obj.backupUrls) : [];
      return {
        id:
          typeof obj.id === 'string' && obj.id.trim()
            ? obj.id.trim()
            : `imported-${Date.now()}-${idx}`,
        name,
        type,
        ...(type === 'maccms' && (rawType === 'xml' || obj.format === 'xml' || hasXmlApiHint(url))
          ? { format: 'xml' as const } : {}),
        ...(type === 'maccms' && obj.provider === 'tvbox' ? {provider: 'tvbox' as const} : {}),
        url,
        enabled: obj.enabled !== false,
        useProxy: obj.useProxy !== false,
        ...(backupUrls.length ? { backupUrls } : {}),
        ...(obj.apiRoute === 'direct' || obj.apiRoute === 'system' || obj.apiRoute === 'auto'
          ? { apiRoute: obj.apiRoute } : {}),
        ...(obj.playbackRoute === 'direct' ? { playbackRoute: 'direct' as const } : {}),
        priority: typeof obj.priority === 'number' ? obj.priority : 10 + idx,
        description: typeof obj.description === 'string' ? obj.description : undefined,
      };
    })
    .filter((s): s is VodSource => s !== null);

  return {
    sources,
    format: 'wind-movie',
    skippedCount,
    tvboxSpiderCount: 0,
  };
}

export function validateSourceImportJson(raw: string): VodSource[] {
  return parseSourceImportDetailed(raw).sources;
}

export async function fetchAndParseSourceImportUrl(
  configUrl: string
): Promise<SourceImportSummary> {
  const trimmed = configUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('订阅地址必须以 http:// 或 https:// 开头');
  }

  if (isPackagedRuntime()) return parseSourceImportDetailed(await readClientText(trimmed), trimmed);

  const proxyUrl = `/api/proxy/config?url=${encodeURIComponent(trimmed)}`;
  const res = await fetch(proxyUrl);
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(errBody?.error || `读取订阅地址失败（HTTP ${res.status}）`);
  }
  const text = await res.text();
  return parseSourceImportDetailed(text, trimmed);
}
