// 普通视频交给系统按需读取，避免本机 HLS 转发器缓存整个文件。
export function clientMediaUrl(raw: string, hls: boolean, base: string | null | undefined): string {
    if (!hls || !/^https?:\/\//i.test(raw)) return raw;
    if (base === undefined) return '';
    return base ? `${base}/media?url=${encodeURIComponent(raw)}` : raw;
}

export function preferNativeHls(mobile: boolean, support: CanPlayTypeResult): boolean {
    return mobile && support === 'probably';
}
