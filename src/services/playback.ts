// 普通视频交给系统按需读取，避免本机 HLS 转发器缓存整个文件。
export function clientMediaUrl(raw: string, hls: boolean, base: string | null | undefined): string {
    if (!hls || !/^https?:\/\//i.test(raw)) return raw;
    if (base === undefined) return '';
    return base ? `${base}/media?url=${encodeURIComponent(raw)}` : raw;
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
    const source = marker === 'local' ? '本机转发' : marker === 'upstream' ? '上游响应'
        : marker === 'transport' ? '网络连接' : '来源未确认';
    return `${source} · ${fragment ? '视频分片' : '播放列表'} · HTTP ${status}`;
}
