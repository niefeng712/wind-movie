import { useEffect, useMemo, useState } from 'react';
import { Database, Loader2, RefreshCw } from 'lucide-react';
import { resolveSwitchSourceEpisode, type EpisodeSelection } from '../services/playback';
import { findAlternativeSourcesForMedia, isRealMacCmsSource, type SourceLookup } from '../services/vodAdapter';
import type { MediaItem, VodSource } from '../types/movie';
import { formatTransferSpeed, type SpeedReading } from '../services/sourceSpeed';

interface Choice {
  sourceId: string;
  name: string;
  label: string;
  current?: boolean;
  item?: MediaItem;
  selection?: EpisodeSelection;
}

export function useSourceChoices(item: MediaItem | null, sources: VodSource[], episodeName?: string) {
  const [refresh, setRefresh] = useState(0);
  const [lookup, setLookup] = useState<{ item: MediaItem; sources: VodSource[]; results: Map<string, SourceLookup> }>();
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setLookup(undefined);
    if (!item?.isRemote) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    setLoading(true);
    void findAlternativeSourcesForMedia(item, sources, {
      signal, forceRefresh: refresh > 0,
      onResult: result => {
        if (!signal.aborted) setLookup(prev => ({
          item, sources, results: new Map(prev?.results).set(result.sourceId, result),
        }));
      },
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [item, sources, refresh]);

  const choices = useMemo(() => {
    if (!item?.isRemote) return [];
    const rows: Choice[] = [{ sourceId: item.sourceId, name: item.sourceName, label: '当前', current: true }];
    for (const source of sources) {
      if (source.id === item.sourceId || !isRealMacCmsSource(source)) continue;
      // Effects run after render. Never offer the previous item's candidates
      // in the render that starts a new lookup.
      const result = lookup?.item === item && lookup.sources === sources ? lookup.results.get(source.id) : undefined;
      if (!result?.match) continue;
      const row: Choice = { sourceId: source.id, name: source.name,
        label: result?.message ?? (loading || !result ? '检索中' : '检索失败') };
      const target = result?.match?.item;
      if (target) {
        const selection = episodeName === undefined ? undefined : resolveSwitchSourceEpisode(target.lines, episodeName);
        if (episodeName !== undefined && !selection) {
          continue;
        } else {
          const episode = selection && target.lines.find(line => line.id === selection.lineId)?.episodes.find(ep => ep.id === selection.episodeId);
          if (selection && !episode?.url) continue;
          if (!selection && !target.lines.some(line => line.episodes.some(ep => ep.url))) continue;
          row.item = target;
          row.selection = selection;
          const count = target.lines[0]?.episodes.length ?? 0;
          row.label = selection ? '' : count > 1 ? count + '集' : target.lines.length + '线';
        }
      }
      if (row.item) rows.push(row);
    }
    return rows;
  }, [item, sources, lookup, loading, episodeName]);

  return { choices, loading, reload: () => setRefresh(t => t + 1) };
}

export function SourceSwitcher({ state, onSelect, sidebar = false, speeds }: {
  state: ReturnType<typeof useSourceChoices>;
  onSelect: (item: MediaItem, selection?: EpisodeSelection) => void;
  sidebar?: boolean;
  speeds?: Record<string, SpeedReading>;
}) {
  const { choices, loading, reload } = state;
  if (!choices.length) return null;
  const available = choices.filter(row => row.current || row.item).length;
  return (
    <section aria-label="片源切换" className={sidebar ? 'mb-4 border-b border-hairline pb-4' : 'border-t border-hairline px-6 py-4 sm:px-8'}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Database className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-ink">片源切换</h3>
          <span className="text-[11px] text-ink-subtle tabular-nums">{available} 个片源</span>
        </div>
        <button type="button" disabled={loading} onClick={reload} title="重新检索各源同名影片"
          className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-ink-muted hover:text-ink disabled:opacity-40">
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
          刷新
        </button>
      </div>
      <div className={sidebar ? 'mt-2.5 flex flex-col gap-1.5' : 'mt-2.5 flex flex-wrap gap-2'}>
        {choices.map(({ sourceId, name, label, item, selection, current }) => (
          <button key={sourceId} type="button" disabled={!item} onClick={() => item && onSelect(item, selection)}
            className={'flex min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs ' +
              (current ? 'border-accent bg-accent/10 font-semibold text-accent' :
                item ? 'cursor-pointer border-hairline bg-canvas text-ink hover:border-accent/60 hover:bg-surface-hover' :
                  'border-hairline text-ink-muted')}>
            <span className="truncate" title={name}>{name}</span>
            {label && <span className="shrink-0 text-[11px] opacity-80">{label}</span>}
            {speeds && <span className="shrink-0 text-[11px] opacity-80" title="实测视频下载速度；备用源为有限分片采样，受当前网络、缓存和正在播放的占用影响">
              {speeds[sourceId]?.state === 'ready'
                ? `${(speeds[sourceId] as Extract<SpeedReading, { state: 'ready' }>).sample ? '采样 ' : ''}${formatTransferSpeed((speeds[sourceId] as Extract<SpeedReading, { state: 'ready' }>).bytesPerSecond)}`
                : speeds[sourceId]?.state === 'measuring' ? '测速中' : speeds[sourceId]?.state === 'unavailable' ? '暂无法测速' : current ? '等待视频数据' : '测速中'}
            </span>}
          </button>
        ))}
      </div>
    </section>
  );
}
