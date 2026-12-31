// 普通视频交给系统按需读取，避免本机 HLS 转发器缓存整个文件。
export function clientMediaUrl(raw: string, hls: boolean, base: string | null | undefined, playbackRoute?: 'auto' | 'direct'): string {
    if (!hls || !/^https?:\/\//i.test(raw)) return raw;
    if (base === undefined) return '';
    if (!base) return raw;
    return `${base}/media?route=${playbackRoute ?? 'auto'}&playlist=1&url=${encodeURIComponent(raw)}`;
}

// An explicit episode extension overrides the line's first sample. Query
// parameters can contain unrelated filenames and must not choose a decoder.
export function isHlsMedia(url: string, format?: string) {
    const path = url.split(/[?#]/, 1)[0];
    if (/\.(mp4|webm|mkv|flv)$/i.test(path)) return false;
    return /\.m3u8$/i.test(path) || format === 'hls';
}

export function createProgressWatch() {
    let position: number | undefined;
    let since = 0;
    return (time: number, playing: boolean, now: number) => {
        // A short seek can start and finish between successive timer ticks.
        if (!playing || position === undefined || Math.abs(time - position) > .05) {
            position = playing ? time : undefined;
            since = now;
        }
        return now - since > 30000;
    };
}

export function preferNativeHls(mobile: boolean, support: CanPlayTypeResult): boolean {
    return mobile && support === 'probably';
}

function mediaOrigin(details: unknown) {
    const response = details as { getResponseHeader?: (name: string) => string | null; headers?: Headers } | null;
    try {
        return response?.getResponseHeader?.('X-Wind-Origin') ?? response?.headers?.get('X-Wind-Origin');
    } catch {
        return null;
    }
}

export function isRegionBlocked(details: unknown) {
    return mediaOrigin(details) === 'geo-blocked';
}

// Show only the hostname of the failed relay request. Paths and queries can contain signatures.
function relayMediaHost(details: unknown, base?: string | null) {
    if (!base) return;
    try {
        const response = details as { responseURL?: string; url?: string };
        const relay = new URL(response.responseURL || response.url || '');
        if (relay.origin !== base || relay.pathname !== '/media') return;
        const media = new URL(relay.searchParams.get('url') || '');
        if (/^https?:$/.test(media.protocol) && /^[a-z0-9.-]+$/i.test(media.hostname)) return media.hostname;
    } catch {
        return;
    }
}

export function mediaDiagnostic(status: number, fragment: boolean, details: unknown, base?: string | null): string {
    const marker = mediaOrigin(details);
    const stage = `${fragment ? '视频分片' : '播放列表'} · HTTP ${status}`;
    if (marker === 'geo-blocked') {
        const host = relayMediaHost(details, base);
        const tip = host ? `若在中国大陆使用代理，请将 ${host} 设为直连后重试，或切换片源。` : '请在支持的地区播放或切换片源。';
        return `地区限制 · ${tip} ${stage}`;
    }
    const source = marker === 'local' ? '本机转发'
            : marker === 'upstream' ? '上游响应'
                : marker === 'transport' ? '网络连接' : '来源未确认';
    const host = fragment && status === 502 ? relayMediaHost(details, base) : undefined;
    if (host && marker === 'transport') return `${source} · ${stage} · ${host} 连接失败，请重试或切换片源。`;
    if (host && marker === 'upstream') return `${source} · ${stage} · ${host} 返回网关错误，请稍后重试。`;
    return `${source} · ${stage}`;
}

export interface SwitchLineCandidate {
    id: string;
    format: string;
    episodes: { id: string; name: string; url?: string; generatedName?: boolean }[];
}

export interface EpisodeSelection {
    lineId: string;
    episodeId: string;
}

export interface PlaybackHandoff {
    automatic: boolean;
    failedSourceIds: string[];
    volume: number;
    muted: boolean;
    rate: number;
}

// Keep edition and part labels. A bonus or second half on the same date is a different episode.
function episodeKey(label: string): string {
    const text = label.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const date = text.match(/^第?((?:19|20)\d{2})(?:[-./年](\d{1,2})[-./月](\d{1,2})日?|(\d{2})(\d{2}))(?:期)?(.*)$/);
    if (date) {
        const [, year, m, d, mm, dd, part] = date;
        return ['date', year, Number(m || mm), Number(d || dd), part].join(':');
    }
    const numbered = text.match(/^(?:第|ep?)?(\d{1,5})(?:集|话|期)?$/);
    if (numbered) return 'episode:' + Number(numbered[1]);
    if (/^(?:正片|全集|hd|bd|高清|蓝光|超清|1080p|720p|4k)$/.test(text)) return 'feature';
    return text ? 'label:' + text : '';
}

export function resolveSwitchSourceEpisode(
    lines: SwitchLineCandidate[], currentName: string
): EpisodeSelection | undefined {
    const key = episodeKey(currentName);
    if (!key) return;
    for (const line of lines) {
        const matches = line.episodes.filter(ep => !ep.generatedName && episodeKey(ep.name) === key);
        const first = matches[0];
        // Repeated feed rows are safe only when the literal label and the
        // entire playback URL agree. Keep distinct editions/URLs ambiguous.
        if (matches.length === 1 || (first?.url && matches.every(ep => ep.name === first.name && ep.url === first.url))) {
            return { lineId: line.id, episodeId: first.id };
        }
    }
}

// Count only the contiguous range at the playhead. A later range after a seek
// does not make the current fragment playable.
export function bufferedAhead(ranges: TimeRanges, time: number): number {
    for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= time + 0.05 && ranges.end(i) > time) {
            return ranges.end(i) - time;
        }
    }
    return 0;
}

export function refillTarget(remaining: number, rate: number) {
    return Math.min(12, 6 * Math.max(1, rate), Math.max(0, remaining - 0.25));
}
