import type { VodSource } from '../types/movie';
import { isTauriRuntime } from './vodAdapter';

type SaveArgs = { kind: 'sources' | 'backup'; content: string };
type SaveResult = { cancelled: boolean; path?: string };
type Desktop = { invoke: (command: string, args: SaveArgs) => Promise<SaveResult> };
type Mobile = {
  getPlatform?: () => string;
  nativePromise: (plugin: string, method: string, args: SaveArgs) => Promise<SaveResult>;
};

export async function saveJsonFile(args: SaveArgs): Promise<string> {
  const w = window as unknown as {
    __TAURI__?: { core?: Desktop }; __TAURI_INTERNALS__?: Desktop; Capacitor?: Mobile;
  };
  const name = args.kind === 'sources' ? '源文件' : '完整备份';
  let result: SaveResult;
  if (isTauriRuntime()) {
    const bridge = w.__TAURI__?.core ?? w.__TAURI_INTERNALS__;
    if (!bridge) throw new Error('无法打开保存对话框');
    result = await bridge.invoke('save_json_file', args);
  } else if (w.Capacitor?.getPlatform?.() === 'android') {
    result = await w.Capacitor.nativePromise('WindExport', 'save', args);
  } else {
    const url = URL.createObjectURL(new Blob([args.content], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = args.kind === 'sources' ? 'wind-movie-sources.json' :
      `wind-movie-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    try { link.click(); } finally {
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
    return `已请求下载${name}，请查看浏览器下载记录`;
  }
  if (result?.cancelled === true) return '已取消保存';
  if (result?.cancelled !== false) throw new Error('未收到保存结果');
  return name + '已保存' + (result.path ? '到 ' + result.path : '');
}

// Preserve local settings and history. A reused ID with a different URL must not join two libraries.
export function newSources(existing: VodSource[], incoming: VodSource[]) {
  const urls = new Set(existing.map(s => s.url));
  const ids = new Set(existing.map(s => s.id));
  const added: VodSource[] = [];
  for (const source of incoming) {
    if (urls.has(source.url)) continue;
    urls.add(source.url);
    let id = source.id;
    for (let i = 1; ids.has(id); i++) id = source.id + '-' + i;
    ids.add(id);
    added.push({ ...source, id });
  }
  return added;
}
