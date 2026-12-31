export type SpeedReading = { state: 'measuring' | 'unavailable' } | { state: 'ready'; bytesPerSecond: number; sampledAt: number; sample: boolean };

export function formatTransferSpeed(bytesPerSecond: number) {
  return bytesPerSecond >= 1024 * 1024
    ? `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
    : `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
}

export type SpeedSample = { id: string; url: string; hls: boolean; fallback?: string };

// The desktop relay serves probes and playback from one origin, where the
// browser allows about six connections. Keep the rest free for video.
export function createSpeedSampler(report: (id: string, reading: SpeedReading) => void,
  probe = (url: string, signal: AbortSignal, hls: boolean) => probeMediaSpeed(url, signal, fetch, hls),
  limit = 3) {
  const controller = new AbortController();
  const entries = new Map<string, { ids: Set<string>; reading: SpeedReading }>();
  const queue: SpeedSample[] = [];
  let running = 0;
  function drain() {
    while (running < limit && queue.length && !controller.signal.aborted) {
      const { url, hls, fallback } = queue.shift()!;
      running++;
      void probe(url, controller.signal, hls).catch(error => {
        if (!fallback || controller.signal.aborted) throw error;
        return probe(fallback, controller.signal, hls);
      }).then(
        (bytesPerSecond): SpeedReading => ({ state: 'ready', bytesPerSecond, sampledAt: Date.now(), sample: true }),
        (): SpeedReading => ({ state: 'unavailable' }),
      ).then(reading => {
        running--;
        if (controller.signal.aborted) return;
        const entry = entries.get(url)!;
        entry.reading = reading;
        for (const id of entry.ids) report(id, reading);
        drain();
      });
    }
  }
  return {
    // Repeated calls are expected. Each address is sampled once.
    add(samples: SpeedSample[]) {
      if (controller.signal.aborted) return;
      for (const sample of samples) {
        let entry = entries.get(sample.url);
        if (!entry) {
          entry = { ids: new Set(), reading: { state: 'measuring' } };
          entries.set(sample.url, entry);
          queue.push(sample);
        }
        if (!entry.ids.has(sample.id)) {
          entry.ids.add(sample.id);
          report(sample.id, entry.reading);
        }
      }
      drain();
    },
    stop: () => controller.abort(),
  };
}

// Measure video bytes, never the catalog API. Limit both time and traffic, and
// cancel the body even when the origin ignores Range.
export async function probeMediaSpeed(raw: string, signal: AbortSignal, request: typeof fetch = fetch,
  playlistRequest = /\.m3u8(?:[?#]|$)/i.test(raw) || /[?&]playlist=1&/.test(raw)): Promise<number> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) cancel();
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 8000);
  try {
    let url = raw;
    for (let depth = 0; depth < 4; depth++) {
      const started = performance.now();
      const response = await request(url, { signal: controller.signal,
        headers: playlistRequest ? undefined : { Range: 'bytes=0-262143' }, cache: 'no-store' });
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
        playlistRequest = !lines.some(line => line.startsWith('#EXTINF:'));
        url = next.href;
        continue;
      }
      if (!length || /^\s*</.test(text.slice(0, 80))) throw Error('未取得视频数据');
      return length * 1000 / Math.max(1, performance.now() - started);
    }
    throw Error('播放列表层级过深');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    controller.abort();
  }
}
