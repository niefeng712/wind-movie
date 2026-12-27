// 普通视频交给系统按需读取，避免本机 HLS 转发器缓存整个文件。
export function clientMediaUrl(raw: string, hls: boolean, base: string | null | undefined, _sourceUrl?: string): string {
    if (!hls || !/^https?:\/\//i.test(raw)) return raw;
    if (base === undefined) return '';
    if (!base) return raw;
    // 所有导入的 HLS 入口均走本机自动网络选择，保留上游完整播放地址与签名参数。
    return `${base}/media?route=auto&url=${encodeURIComponent(raw)}`;
}

export function preferNativeHls(mobile: boolean, support: CanPlayTypeResult): boolean {
    return mobile && support === 'probably';
}

// 仅使用本机响应头中的固定标记，不展示请求地址、响应正文或异常内容。
export function mediaDiagnostic(status: number, fragment: boolean, details: unknown): string {
    const response = details as { getResponseHeader?: (name: string) => string | null; headers?: Headers } | null;
    let marker: string | null | undefined;
    try {
        marker = response?.getResponseHeader?.('X-Wind-Origin') ?? response?.headers?.get('X-Wind-Origin');
    } catch {
        marker = null;
    }
    const source = marker === 'geo-blocked' ? '地区限制（仅限中国大陆网络，请关闭代理或将该域名设为直连/换其他片源）'
        : marker === 'local' ? '本机转发'
            : marker === 'upstream' ? '上游响应'
                : marker === 'transport' ? '网络连接' : '来源未确认';
    return `${source} · ${fragment ? '视频分片' : '播放列表'} · HTTP ${status}`;
}

export interface SwitchLineCandidate {
    id: string;
    format: string;
    episodes: { id: string; name: string }[];
}

export function resolveSwitchSourceEpisode(
    lines: SwitchLineCandidate[],
    preferredEpisodeIndex: number,
    resumeTimeSec: number
): {
    lineId?: string;
    episodeId?: string;
    resumeTime: number;
    switchNotice?: string;
} {
    const safeIdx = Math.max(0, preferredEpisodeIndex);
    const preferredLine =
        lines.find((l) => l.format === 'hls' && l.episodes.length > safeIdx) ||
        lines.find((l) => l.episodes.length > safeIdx) ||
        lines.find((l) => l.format === 'hls') ||
        lines[0];

    if (!preferredLine || preferredLine.episodes.length === 0) {
        return {
            lineId: preferredLine?.id,
            episodeId: undefined,
            resumeTime: 0,
            switchNotice: '目标片源暂无可用剧集，请重新选择其他片源。',
        };
    }

    if (preferredLine.episodes.length > safeIdx) {
        return {
            lineId: preferredLine.id,
            episodeId: preferredLine.episodes[safeIdx].id,
            resumeTime: resumeTimeSec > 5 ? resumeTimeSec : 0,
        };
    }

    return {
        lineId: preferredLine.id,
        episodeId: preferredLine.episodes[0].id,
        resumeTime: 0,
        switchNotice: `目标片源仅收录 ${preferredLine.episodes.length} 集，未找到第 ${safeIdx + 1} 集，已重置播放进度，请在下方手动选择剧集。`,
    };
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
