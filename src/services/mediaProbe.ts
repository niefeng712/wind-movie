import type { VodSource } from '../types/movie';
import { fetchRemoteCatalog, getTauriLocalMediaProxyBase } from './vodAdapter';
import { clientMediaUrl, mediaDiagnostic } from './playback';

// Request one HLS sample only on explicit user action. Never persist signed URLs.
async function readSample(start: string, base: string | null, signal: AbortSignal) {
  let stage = '播放列表';
  const report = (message: string, ok = false) => ({ message, ok });
  try {
    let url = start;
    for (let level = 0; level < 4; level++) {
      const fragment = stage === '首个分片';
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) return report(stage + '地址无效');
      const response = await fetch(url, { signal });
      if (!response.ok) return report(mediaDiagnostic(response.status, fragment, response, base));
      if (fragment) {
        const reader = response.body?.getReader();
        const bytes = reader ? (await reader.read()).value : new Uint8Array(await response.arrayBuffer());
        if (reader) await reader.cancel().catch(() => {});
        if (!bytes?.length || /text\/html/i.test(response.headers.get('Content-Type') || '') ||
            /^\s*</.test(new TextDecoder().decode(bytes.slice(0, 64)))) return report('首个分片无效');
        return report('样本播放列表和首个分片可读取', true);
      }
      const text = (await response.text()).trim();
      if (!text.startsWith('#EXTM3U')) return report('播放列表格式无效');
      const next = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'));
      if (!next) return report('播放列表为空');
      url = new URL(next, response.url || url).href;
      if (/^#EXTINF:/m.test(text)) stage = '首个分片';
    }
    return report('播放列表嵌套过多');
  } catch {
    return report(stage + (signal.aborted ? '超时' : '请求失败'));
  }
}

// Follows playback: the address itself first, then the desktop relay.
export async function probePlayback(source: VodSource): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    const page = await fetchRemoteCatalog(source, { page: 1, fresh: true }, controller.signal);
    const sample = page.items.flatMap(item => item.lines)
      .find(line => line.format === 'hls' && line.episodes.length)?.episodes[0].url;
    if (!sample) return '首页没有可测的 HLS 样本';
    const base = await getTauriLocalMediaProxyBase();
    const relayOnly = source.playbackRoute === 'direct' && !!base;
    const direct = relayOnly ? undefined : await readSample(sample, null, controller.signal);
    if (direct && (direct.ok || !base)) return direct.message;
    const relayed = await readSample(
      clientMediaUrl(sample, true, base, source.playbackRoute, 'sample'), base, controller.signal);
    if (!direct) return relayed.message;
    return relayed.ok ? '直接播放失败，本机中转可读取样本'
      : `直接播放：${direct.message}；本机中转：${relayed.message}`;
  } catch {
    return '片库接口' + (controller.signal.aborted ? '超时' : '请求失败');
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
