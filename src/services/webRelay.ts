function toProxyMediaUrl(absUrl: string, playlist = false): string {
  if (playlist || /\.m3u8$/i.test(new URL(absUrl).pathname)) {
    return `/api/proxy/m3u8?url=${encodeURIComponent(absUrl)}`;
  }
  return `/api/proxy/media?url=${encodeURIComponent(absUrl)}`;
}

export function rewriteM3u8Content(content: string, baseUrl: string): string {
  let variant = false;
  const lines = content.split(/\r?\n/);
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXT-X-STREAM-INF:')) variant = true;
        const playlist = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(trimmed);
        // Rewrite URI="..." inside tags like #EXT-X-KEY or #EXT-X-MAP
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          try {
            const abs = new URL(uri, baseUrl).toString();
            return `URI="${toProxyMediaUrl(abs, playlist)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      const playlist = variant;
      variant = false;
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        return toProxyMediaUrl(abs, playlist);
      } catch {
        return line;
      }
    })
    .join('\n');
}

// Time only an outstanding upstream read. Pauses due to client backpressure
// must not cut off an otherwise healthy long stream.
export async function readWithIdleTimeout(reader: ReadableStreamDefaultReader<Uint8Array>, ms = 15_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('媒体传输超时'));
      void reader.cancel().catch(() => {});
    }, ms);
  });
  try { return await Promise.race([reader.read(), deadline]); }
  finally { clearTimeout(timer); }
}
