import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import express, { type Request, type Response } from 'express';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const REQUEST_TIMEOUT_MS = 9000;
const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4MB cap for JSON/M3U8 responses

function isPrivateIp(address: string): boolean {
  if (net.isIPv4(address)) {
    const parts = address.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(address)) {
    const normalized = address.toLowerCase();
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    if (normalized.startsWith('fe80:')) return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateIp(normalized.slice('::ffff:'.length));
    }
    return false;
  }
  return true;
}

async function validateExternalUrl(rawUrl: string): Promise<URL> {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('缺少有效的 URL 参数');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL 格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http 或 https 协议');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('禁止访问内网或本地地址');
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error('禁止访问私有 IP 地址');
    }
  } else {
    try {
      const records = await dns.lookup(hostname, { all: true });
      if (!records.length || records.some((r) => isPrivateIp(r.address))) {
        throw new Error('目标域名解析到受限地址');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('受限地址')) {
        throw err;
      }
      throw new Error('域名解析失败，请检查源地址是否正确');
    }
  }
  return parsed;
}

async function fetchWithTimeout(
  url: URL,
  accept?: string,
  extraHeaders?: Record<string, string>
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: accept || 'application/json, text/plain, */*',
        ...extraHeaders,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function readTextCapped(res: globalThis.Response, capBytes = MAX_BODY_BYTES): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > capBytes) {
        await reader.cancel();
        throw new Error('响应内容超过大小限制');
      }
      chunks.push(value);
    }
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

function toProxyMediaUrl(absUrl: string): string {
  if (/\.m3u8(\?|#|$)/i.test(absUrl)) {
    return `/api/proxy/m3u8?url=${encodeURIComponent(absUrl)}`;
  }
  return `/api/proxy/media?url=${encodeURIComponent(absUrl)}`;
}

function rewriteM3u8Content(content: string, baseUrl: string): string {
  const lines = content.split(/\r?\n/);
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." inside tags like #EXT-X-KEY or #EXT-X-MAP
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          try {
            const abs = new URL(uri, baseUrl).toString();
            return `URI="${toProxyMediaUrl(abs)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        return toProxyMediaUrl(abs);
      } catch {
        return line;
      }
    })
    .join('\n');
}

async function createServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, name: 'wind-movie', title: '風的影视屋' });
  });

  // Source connectivity & latency probe
  app.get('/api/probe', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const start = Date.now();
    try {
      const target = await validateExternalUrl(rawUrl);
      const upstream = await fetchWithTimeout(target);
      const latencyMs = Date.now() - start;
      const contentType = upstream.headers.get('content-type') || '';
      const text = await readTextCapped(upstream, 512 * 1024);

      let detectedFormat: 'maccms-json' | 'm3u8' | 'json' | 'text' | 'unknown' = 'unknown';
      let itemCount: number | undefined;

      const trimmed = text.replace(/^\uFEFF/, '').trim();
      if (trimmed.startsWith('#EXTM3U')) {
        detectedFormat = 'm3u8';
        itemCount = (trimmed.match(/^#EXTINF:/gm) || []).length;
      } else if (contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (Array.isArray(parsed.list)) {
            detectedFormat = 'maccms-json';
            itemCount = parsed.list.length;
          } else {
            detectedFormat = 'json';
          }
        } catch {
          detectedFormat = 'text';
        }
      } else {
        detectedFormat = 'text';
      }

      res.json({
        ok: upstream.ok,
        status: upstream.status,
        latencyMs,
        contentType,
        detectedFormat,
        itemCount,
      });
    } catch (err) {
      const latencyMs = Date.now() - start;
      const message =
        err instanceof Error
          ? err.name === 'AbortError'
            ? '请求超时（超过 9 秒）'
            : err.message
          : '连接失败';
      res.status(502).json({
        ok: false,
        status: 0,
        latencyMs,
        error: message,
      });
    }
  });

  // MacCMS JSON/XML proxy (solves CORS & mixed-content errors)
  app.get('/api/proxy/vod', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    try {
      const target = await validateExternalUrl(rawUrl);
      const upstream = await fetchWithTimeout(target, 'application/json, application/xml, text/xml, text/plain, */*');
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `源站返回错误状态 HTTP ${upstream.status}`,
        });
        return;
      }
      const text = await readTextCapped(upstream);
      const cleaned = text.replace(/^\uFEFF/, '').trim();
      // Never render untrusted markup. The client parses and validates XML before accepting a feed.
      if (/^<(?:\?xml|rss\b|!--)/i.test(cleaned)) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.type('text/plain').send(cleaned);
        return;
      }
      let data: unknown;
      try {
        data = JSON.parse(cleaned);
      } catch {
        res.status(502).json({ error: '源站未返回有效的 JSON 或 XML 片单' });
        return;
      }
      res.setHeader('Cache-Control', 'public, max-age=120');
      res.json(data);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.name === 'AbortError'
            ? '源站响应超时'
            : err.message
          : '代理请求失败';
      res.status(502).json({ error: message });
    }
  });

  // Remote config text proxy (TVBox JSON and XML source lists)
  app.get('/api/proxy/config', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    try {
      const target = await validateExternalUrl(rawUrl);
      const upstream = await fetchWithTimeout(target, 'application/json, application/xml, text/xml, text/plain, */*');
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `订阅地址返回错误状态 HTTP ${upstream.status}`,
        });
        return;
      }
      const text = await readTextCapped(upstream);
      const cleaned = text.replace(/^\uFEFF/, '');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(cleaned);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.name === 'AbortError'
            ? '订阅地址响应超时'
            : err.message
          : '获取订阅配置失败';
      res.status(502).json({ error: message });
    }
  });

  // M3U8 playlist proxy with absolute URL rewriting
  app.get('/api/proxy/m3u8', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    try {
      const target = await validateExternalUrl(rawUrl);
      const upstream = await fetchWithTimeout(
        target,
        'application/vnd.apple.mpegurl, application/x-mpegurl, text/plain, */*',
        { Referer: `${target.origin}/` }
      );
      if (!upstream.ok) {
        const preview = await readTextCapped(upstream, 4096).catch(() => '');
        const regionBlocked = /region has been denied|geo|forbidden/i.test(preview);
        const message =
          upstream.status === 403 && regionBlocked
            ? '源站拦截了中转服务器地区（403），请切换为「直连播放」'
            : upstream.status === 404
            ? '源站返回 404（该片源地址已失效或仅限特定网络访问）'
            : `Upstream error: ${upstream.status}`;
        res.status(upstream.status).json({ error: message, status: upstream.status });
        return;
      }
      const text = await readTextCapped(upstream);
      if (!text.trim().startsWith('#EXTM3U')) {
        res.status(502).json({ error: '目标内容不是有效的 M3U8 播放列表' });
        return;
      }
      const rewritten = rewriteM3u8Content(text, upstream.url || target.toString());
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(rewritten);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.name === 'AbortError'
            ? '播放列表请求超时'
            : err.message
          : '播放列表代理失败';
      res.status(502).json({ error: message });
    }
  });

  // Streaming media proxy for HLS segments (.ts/.m4s), keys, and MP4 streams
  app.get('/api/proxy/media', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), 25000);
    req.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const target = await validateExternalUrl(rawUrl);
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: '*/*',
        Referer: `${target.origin}/`,
      };
      if (typeof req.headers.range === 'string' && req.headers.range.trim()) {
        headers.Range = req.headers.range;
      }

      const upstream = await fetch(target.toString(), {
        method: 'GET',
        redirect: 'follow',
        signal: abortController.signal,
        headers,
      });

      clearTimeout(timer);
      res.status(upstream.status);

      const contentType = upstream.headers.get('content-type');
      const contentLength = upstream.headers.get('content-length');
      const contentRange = upstream.headers.get('content-range');
      const acceptRanges = upstream.headers.get('accept-ranges');
      if (contentType) res.setHeader('Content-Type', contentType);
      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (contentRange) res.setHeader('Content-Range', contentRange);
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
      res.setHeader('Cache-Control', 'public, max-age=300');

      if (!upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeReadableStream);
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502);
        res.end();
      });
      nodeStream.pipe(res);
    } catch (err) {
      clearTimeout(timer);
      if (res.headersSent || abortController.signal.aborted && res.writableEnded) return;
      const message =
        err instanceof Error
          ? err.name === 'AbortError'
            ? '媒体分片请求超时'
            : err.message
          : '媒体分片代理失败';
      res.status(502).json({ error: message });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`wind-movie (風的影视屋) server listening on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
