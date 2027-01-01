import { mediaOrigin, relayMediaHost } from './playback';

// Local correlation only. Never derive the number from an episode, feed or URL.
let sequence = 0;
export function nextPlaybackTrace() {
  return ++sequence;
}

type PlaybackAction =
  | '播放请求失败' | '请求异常（非致命）' | '播放停滞' | '原生视频失败' | '改用本机中转'
  | '开始刷新地址' | '刷新地址已变化' | '刷新地址未变' | '刷新无匹配地址' | '刷新接口失败'
  | '网络重连' | '尝试解码恢复' | '网络变化重试' | '手动重试' | '当前源播放失败'
  | '自动同集换源' | '无可用同集备用源' | '恢复播放';

// Local inputs may contain sensitive data. Only playbackEvent's result crosses IPC.
type Failure = {
  stage?: string;
  reason?: string;
  status?: number;
  elapsedMs?: number;
  details?: unknown;
  url?: string;
};

export function hlsFailure(data: {
  details: string; type?: string; response?: { code?: number; url?: string } | null;
  frag?: { url?: string } | null; networkDetails?: unknown; url?: string;
  stats?: { loading: { start: number; end: number } } | null;
}): Failure {
  const detail = data.details || '';
  const stage = detail.startsWith('key') ? '密钥'
    : detail.startsWith('level') || detail.startsWith('audioTrack') ? '子清单'
    : detail.startsWith('manifest') ? '播放列表'
    : /decrypt|parsing/i.test(detail) || data.type === 'mediaError' ? '解码'
    : data.frag || detail.startsWith('frag') ? '视频分片' : '播放器';
  const reason = /timeout/i.test(detail) ? '超时'
    : /decrypt/i.test(detail) ? '解密失败'
    : /parsing/i.test(detail) ? '解析失败'
    : /codec/i.test(detail) ? '格式不支持'
    : /bufferAppend|bufferFull/i.test(detail) ? '缓冲写入失败'
    : /loadError/i.test(detail) ? '加载失败'
    : data.type === 'mediaError' ? '解码异常'
    : data.type === 'networkError' ? '网络异常' : '未知错误';
  const loading = data.stats?.loading;
  const elapsedMs = loading && loading.start > 0
    ? Math.round((loading.end || performance.now()) - loading.start) : undefined;
  return {
    stage, reason, elapsedMs, details: data.networkDetails,
    status: data.response?.code ?? (data.type === 'networkError' || /load|timeout/i.test(detail) ? 0 : undefined),
    url: data.response?.url || data.url || data.frag?.url,
  };
}

function hostname(raw?: string) {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (/^https?:$/.test(url.protocol)) return url.hostname;
  } catch { /* No raw URL in diagnostics. */ }
}

export function playbackEvent(trace: number, raw: string, relay: string | null, action: PlaybackAction,
  failure: Failure = {}) {
  const { stage, reason, elapsedMs, status, details } = failure;
  const marker = relay ? mediaOrigin(details) : undefined;
  const host = relay
    ? relayMediaHost(details, relay) || relayMediaHost({ url: failure.url }, relay) || hostname(raw)
    : hostname(failure.url) || hostname(raw);
  return {
    trace, action, route: relay ? '本机中转' : 'WebView',
    host: host && /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/i.test(host) ? host : undefined,
    stage, reason, status,
    elapsedMs: elapsedMs !== undefined && Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 ? elapsedMs : undefined,
    origin: marker && ['upstream', 'local', 'transport', 'geo-blocked'].includes(marker) ? marker : undefined,
  };
}
