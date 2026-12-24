import { BUILTIN_SOURCE_ID, CURATED_CATALOG } from '../data/catalog';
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

function parsePlayLines(playFrom = '', playUrl = '', fallbackId: string): PlaySourceLine[] {
  const lineNames = playFrom
    .split('$$$')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawGroups = playUrl
    .split('$$$')
    .map((s) => s.trim())
    .filter(Boolean);

  const lines: PlaySourceLine[] = [];

  rawGroups.forEach((group, groupIdx) => {
    const episodes: Episode[] = [];
    const entries = group
      .split('#')
      .map((s) => s.trim())
      .filter(Boolean);

    entries.forEach((entry, epIdx) => {
      const parts = entry.split('$');
      const label = parts.length >= 2 ? parts[0].trim() : `第 ${epIdx + 1} 集`;
      const url = (parts.length >= 2 ? parts.slice(1).join('$') : parts[0]).trim();
      if (url && /^https?:\/\//i.test(url)) {
        episodes.push({
          id: `${fallbackId}-l${groupIdx}-e${epIdx}`,
          name: label || `第 ${epIdx + 1} 集`,
          url,
        });
      }
    });

    if (episodes.length > 0) {
      const sampleUrl = episodes[0].url.toLowerCase();
      const format: 'hls' | 'mp4' = sampleUrl.includes('.mp4') ? 'mp4' : 'hls';
      lines.push({
        id: `${fallbackId}-line-${groupIdx}`,
        name: lineNames[groupIdx] || `线路 ${groupIdx + 1}`,
        format,
        episodes,
      });
    }
  });

  // Prioritize HLS lines first for smooth web playback
  return lines.sort((a, b) => (a.format === 'hls' ? -1 : 1) - (b.format === 'hls' ? -1 : 1));
}

function mapMacCmsItem(raw: MacCmsRawItem, source: VodSource): MediaItem {
  const rawId = String(raw.vod_id ?? Math.random().toString(36).slice(2));
  const id = `${source.id}::${rawId}`;
  const score = Number(raw.vod_douban_score || raw.vod_score || 0);
  const yearMatch = String(raw.vod_year ?? '').match(/(19|20)\d{2}/);
  const year = yearMatch ? Number(yearMatch[0]) : 0;
  const actors = (raw.vod_actor || '')
    .split(/[,，/]/)
    .map((a) => a.trim())
    .filter(Boolean)
    .slice(0, 8);
  const tags = (raw.vod_class || raw.type_name || '')
    .split(/[,，/\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);

  return {
    id,
    sourceId: source.id,
    sourceName: source.name,
    title: raw.vod_name || '未命名影片',
    subtitle: raw.vod_sub || undefined,
    category: raw.type_name || '影视',
    year,
    region: raw.vod_area || '未知地区',
    language: raw.vod_lang || '未知语言',
    rating: Number.isFinite(score) && score > 0 ? Math.min(10, Number(score.toFixed(1))) : 0,
    durationLabel: raw.vod_duration || raw.vod_remarks || '在线点播',
    remarks: raw.vod_remarks || undefined,
    director: raw.vod_director || '未知',
    actors,
    tags,
    synopsis: stripHtmlText(raw.vod_content || raw.vod_blurb) || '暂无剧情简介。',
    posterUrl: raw.vod_pic && /^https?:\/\//i.test(raw.vod_pic) ? raw.vod_pic : undefined,
    accentTone: 'from-slate-800 via-zinc-900 to-neutral-950',
    lines: parsePlayLines(raw.vod_play_from, raw.vod_play_url, id),
    isRemote: true,
  };
}

function buildVodApiUrl(baseUrl: string, params: Record<string, string | number>): string {
  const url = new URL(baseUrl);
  Object.entries(params).forEach(([k, v]) => {
    url.searchParams.set(k, String(v));
  });
  return url.toString();
}

async function fetchJsonViaSource(
  source: VodSource,
  targetUrl: string,
  signal?: AbortSignal
): Promise<MacCmsApiPayload> {
  const proxyUrl = `/api/proxy/vod?url=${encodeURIComponent(targetUrl)}`;

  if (source.useProxy) {
    const res = await fetch(proxyUrl, { signal });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(errBody?.error || `HTTP ${res.status}`);
    }
    return (await res.json()) as MacCmsApiPayload;
  }

  // Try direct fetch first; automatically fall back to built-in CORS relay if blocked
  try {
    const directRes = await fetch(targetUrl, { signal });
    if (!directRes.ok) {
      throw new Error(`HTTP ${directRes.status}`);
    }
    const text = (await directRes.text()).replace(/^\uFEFF/, '').trim();
    return JSON.parse(text) as MacCmsApiPayload;
  } catch (err) {
    if (signal?.aborted) throw err;
    const proxyRes = await fetch(proxyUrl, { signal });
    if (!proxyRes.ok) {
      const errBody = (await proxyRes.json().catch(() => null)) as { error?: string } | null;
      throw new Error(errBody?.error || `HTTP ${proxyRes.status}`);
    }
    return (await proxyRes.json()) as MacCmsApiPayload;
  }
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
        ? buildVodApiUrl(source.url, { ac: 'detail', pg: 1 })
        : source.url;
    const res = await fetch(`/api/probe?url=${encodeURIComponent(testUrl)}`);
    const data = (await res.json()) as Omit<ProbeResult, 'checkedAt'>;
    return {
      ...data,
      checkedAt,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : '测速失败',
      checkedAt,
    };
  }
}

export async function fetchRemoteCatalog(
  source: VodSource,
  options: {
    page?: number;
    typeId?: string;
    keyword?: string;
    year?: string;
    area?: string;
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
    throw new Error('当前源类型不支持分类浏览，请使用 MacCMS v10 JSON 接口源');
  }

  const params: Record<string, string | number> = {
    ac: 'detail',
    pg: options.page || 1,
  };
  if (options.typeId) params.t = options.typeId;
  if (options.keyword) params.wd = options.keyword;

  let payload = await fetchJsonViaSource(
    source,
    buildVodApiUrl(source.url, params),
    signal
  );
  let rawList = Array.isArray(payload.list) ? payload.list : [];

  // Some AppleCMS sites (e.g. certain resource stations) respond with ac=videolist
  if (rawList.length === 0) {
    try {
      const altParams = { ...params, ac: 'videolist' };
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
      // Keep original response
    }
  }

  return {
    items: rawList.map((item) => mapMacCmsItem(item, source)),
    categories: Array.isArray(payload.class)
      ? payload.class.map((c) => ({ id: String(c.type_id), name: c.type_name }))
      : [],
    page: Number(payload.page) || 1,
    pageCount: Number(payload.pagecount) || 1,
    total: Number(payload.total) || rawList.length,
  };
}

export async function fetchAggregatedMacCmsCatalog(
  macCmsSources: VodSource[],
  page = 1,
  signal?: AbortSignal
): Promise<RemoteCatalogPage> {
  if (macCmsSources.length === 0) {
    return { items: [], categories: [], page: 1, pageCount: 1, total: 0 };
  }

  const settled = await Promise.allSettled(
    macCmsSources.map((src) => fetchRemoteCatalog(src, { page }, signal))
  );

  const items: MediaItem[] = [];
  const categoryMap = new Map<string, string>();
  let maxPageCount = 1;
  let totalSum = 0;
  let firstError: string | null = null;

  settled.forEach((res) => {
    if (res.status === 'fulfilled') {
      items.push(...res.value.items);
      maxPageCount = Math.max(maxPageCount, res.value.pageCount);
      totalSum += res.value.total;
      res.value.categories.forEach((c) => {
        if (!categoryMap.has(c.name)) categoryMap.set(c.name, c.id);
      });
    } else if (!firstError) {
      firstError = res.reason instanceof Error ? res.reason.message : '远端源加载失败';
    }
  });

  if (items.length === 0 && firstError) {
    throw new Error(firstError);
  }

  return {
    items,
    categories: Array.from(categoryMap.entries()).map(([name, id]) => ({ id, name })),
    page,
    pageCount: maxPageCount,
    total: totalSum || items.length,
  };
}

export async function searchAllSources(
  keyword: string,
  sources: VodSource[],
  signal?: AbortSignal
): Promise<SourceSearchResult[]> {
  const q = keyword.trim().toLowerCase();
  if (!q) return [];

  const enabled = sources.filter(
    (s) => s.enabled && (s.type === 'builtin' || s.type === 'maccms')
  );

  const settled = await Promise.allSettled(
    enabled.map(async (source): Promise<SourceSearchResult> => {
      const start = performance.now();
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

      const page = await fetchRemoteCatalog(source, { keyword, page: 1 }, signal);
      return {
        sourceId: source.id,
        sourceName: source.name,
        items: page.items,
        latencyMs: Math.round(performance.now() - start),
      };
    })
  );

  return settled.map((result, idx) => {
    const source = enabled[idx];
    if (result.status === 'fulfilled') return result.value;
    return {
      sourceId: source.id,
      sourceName: source.name,
      items: [],
      latencyMs: 0,
      error: result.reason instanceof Error ? result.reason.message : '搜索超时或失败',
    };
  });
}

export function validateSourceImportJson(raw: string): VodSource[] {
  const parsed = JSON.parse(raw) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed && Array.isArray((parsed as { sources?: unknown }).sources)
      ? (parsed as { sources: unknown[] }).sources
      : null;

  if (!list) {
    throw new Error('JSON 必须是源数组，或包含 sources 数组的对象');
  }

  return list
    .map((entry, idx): VodSource | null => {
      if (!entry || typeof entry !== 'object') return null;
      const obj = entry as Record<string, unknown>;
      const url = typeof obj.url === 'string' ? obj.url.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!url || !name) return null;
      const rawType = typeof obj.type === 'string' ? obj.type : 'maccms';
      const type =
        rawType === 'builtin' || rawType === 'm3u8' || rawType === 'js-rule'
          ? rawType
          : 'maccms';
      return {
        id:
          typeof obj.id === 'string' && obj.id.trim()
            ? obj.id.trim()
            : `imported-${Date.now()}-${idx}`,
        name,
        type,
        url,
        enabled: obj.enabled !== false,
        useProxy: obj.useProxy !== false,
        priority: typeof obj.priority === 'number' ? obj.priority : 10 + idx,
        description: typeof obj.description === 'string' ? obj.description : undefined,
      };
    })
    .filter((s): s is VodSource => s !== null);
}
