import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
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

async function fetchWithTimeout(url: URL, accept?: string): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'wind-movie/3.0 (+https://github.com/niefeng712)',
        Accept: accept || 'application/json, text/plain, */*',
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
            return `URI="${abs}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        return new URL(trimmed, baseUrl).toString();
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

  // MacCMS v10 VOD JSON proxy (solves CORS & mixed-content errors)
  app.get('/api/proxy/vod', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    try {
      const target = await validateExternalUrl(rawUrl);
      const upstream = await fetchWithTimeout(target, 'application/json, text/plain, */*');
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `源站返回错误状态 HTTP ${upstream.status}`,
        });
        return;
      }
      const text = await readTextCapped(upstream);
      const cleaned = text.replace(/^\uFEFF/, '').trim();
      let data: unknown;
      try {
        data = JSON.parse(cleaned);
      } catch {
        res.status(502).json({ error: '源站返回的不是有效的 JSON 数据（请确认接口地址是否以 /api.php/provide/vod/ 结尾）' });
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

  // Remote config text proxy (supports TVBox JSON configs with comments)
  app.get('/api/proxy/config', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    try {
      const target = await validateExternalUrl(rawUrl);
      const upstream = await fetchWithTimeout(target, 'application/json, text/plain, */*');
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `订阅地址返回错误状态 HTTP ${upstream.status}`,
        });
        return;
      }
      const text = await readTextCapped(upstream);
      const cleaned = text.replace(/^\uFEFF/, '');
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
        'application/vnd.apple.mpegurl, application/x-mpegurl, text/plain, */*'
      );
      if (!upstream.ok) {
        res.status(upstream.status).type('text/plain').send(`Upstream error: ${upstream.status}`);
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
