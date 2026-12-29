import type { VodSource } from '../types/movie';
import { fetchRemoteCatalog, getTauriLocalMediaProxyBase, isTauriRuntime } from './vodAdapter';
import { clientMediaUrl, mediaDiagnostic } from './playback';

// Request one HLS sample only on explicit user action. Never persist signed URLs.
export async function probePlayback(source: VodSource): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  let stage = '片库接口';
  try {
    const page = await fetchRemoteCatalog(source, { page: 1, fresh: true }, controller.signal);
    const sample = page.items.flatMap(item => item.lines)
      .find(line => line.format === 'hls' && line.episodes.length)?.episodes[0].url;
    if (!sample) return '首页没有可测的 HLS 样本';
    stage = '播放列表';
    const base = await getTauriLocalMediaProxyBase();
    if (isTauriRuntime() && !base) return '本机播放服务未就绪';
    let url = clientMediaUrl(sample, true, base, source.playbackRoute);
    for (let level = 0; level < 4; level++) {
      const fragment = stage === '首个分片';
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) return stage + '地址无效';
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) return mediaDiagnostic(response.status, fragment, response, base);
      if (fragment) {
        const reader = response.body?.getReader();
        const bytes = reader ? (await reader.read()).value : new Uint8Array(await response.arrayBuffer());
        if (reader) await reader.cancel().catch(() => {});
        if (!bytes?.length || /text\/html/i.test(response.headers.get('Content-Type') || '') ||
            /^\s*</.test(new TextDecoder().decode(bytes.slice(0, 64)))) return '首个分片无效';
        return '样本播放列表和首个分片可读取';
      }
      const text = (await response.text()).trim();
      if (!text.startsWith('#EXTM3U')) return '播放列表格式无效';
      const next = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'));
      if (!next) return '播放列表为空';
      url = new URL(next, response.url || url).href;
      if (/^#EXTINF:/m.test(text)) stage = '首个分片';
    }
    return '播放列表嵌套过多';
  } catch {
    return stage + (controller.signal.aborted ? '超时' : '请求失败');
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
