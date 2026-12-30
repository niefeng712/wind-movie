export type SpeedReading = { state: 'measuring' | 'unavailable' } | { state: 'ready'; bytesPerSecond: number; sampledAt: number; sample: boolean };

export function formatTransferSpeed(bytesPerSecond: number) {
  return bytesPerSecond >= 1024 * 1024
    ? `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
    : `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
}

// Measure video bytes, never the catalog API. Limit both time and traffic, and
// cancel the body even when the origin ignores Range.
export async function probeMediaSpeed(raw: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<number> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) cancel();
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 8000);
  try {
    let url = raw;
    let variant = false;
    for (let depth = 0; depth < 4; depth++) {
      const started = performance.now();
      const parsed = new URL(url, 'https://sample.invalid');
      const relay = parsed.pathname === '/media' && parsed.searchParams.has('route');
      const path = relay ? (parsed.searchParams.get('url') || '').split(/[?#]/)[0] : parsed.pathname;
      const manifest = variant || /\.m3u8$/i.test(path) || (relay && parsed.searchParams.has('playlist'));
      const range = !manifest && (depth > 0 || /\.(mp4|webm|mkv|flv|ts|m4s)$/i.test(path));
      const response = await request(url, { signal: controller.signal,
        headers: range ? { Range: 'bytes=0-262143' } : {}, cache: 'no-store' });
      if (!response.ok) throw Error('测速请求失败');
      const reader = response.body?.getReader();
      if (!reader) throw Error('当前播放内核无法测速');
      let bytes = new Uint8Array(0);
      let length = 0;
      let playlist: boolean | undefined;
      try {
        while (length < 262144) {
          const result = await reader.read();
          if (result.done) break;
          const chunk = result.value.subarray(0, 262144 - length);
          const next = new Uint8Array(length + chunk.length);
          next.set(bytes); next.set(chunk, length); bytes = next;
          length = bytes.length;
          if (playlist === undefined && length >= 8) {
            playlist = new TextDecoder().decode(bytes.subarray(0, 32)).replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U');
          }
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (controller.signal.aborted) throw Error('已取消');
      const text = new TextDecoder().decode(bytes);
      if (playlist || text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
        const lines = text.split(/\r?\n/).map(line => line.trim());
        const uri = lines.find(line => line && !line.startsWith('#'));
        if (!uri || lines.some(line => line.startsWith('#EXT-X-BYTERANGE'))) throw Error('无法有限采样');
        const next = new URL(uri, response.url || url);
        if (!/^https?:$/.test(next.protocol)) throw Error('不支持的地址');
        variant = lines.slice(0, lines.indexOf(uri)).some(line => line.startsWith('#EXT-X-STREAM-INF:'));
        url = next.href;
        continue;
      }
      if (length < 8 || /^\s*</.test(text.slice(0, 80))) throw Error('未取得视频数据');
      return length * 1000 / Math.max(1, performance.now() - started);
    }
    throw Error('播放列表层级过深');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    controller.abort();
  }
}
