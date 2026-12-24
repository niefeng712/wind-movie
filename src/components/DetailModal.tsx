import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  BookmarkCheck,
  Database,
  Film,
  Loader2,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import { formatTime } from '../services/storage';
import {
  findAlternativeSourcesForMedia,
  isRealMacCmsSource,
  type AlternativeSourceMatch,
} from '../services/vodAdapter';
import type {
  BookmarkStatus,
  MediaItem,
  SkipConfig,
  VodSource,
  WatchHistoryItem,
} from '../types/movie';

interface DetailModalProps {
  item: MediaItem | null;
  sources: VodSource[];
  historyEntry?: WatchHistoryItem;
  bookmarkStatus?: BookmarkStatus;
  skipConfig: SkipConfig;
  onClose: () => void;
  onPlay: (item: MediaItem, lineId?: string, episodeId?: string) => void;
  onSwitchSourceItem: (nextItem: MediaItem) => void;
  onSetBookmarkStatus: (item: MediaItem, status: BookmarkStatus | null) => void;
  onUpdateSkipConfig: (mediaId: string, config: SkipConfig) => void;
}

const BOOKMARK_OPTIONS: { value: BookmarkStatus; label: string }[] = [
  { value: 'watching', label: '在看' },
  { value: 'plan', label: '想看' },
  { value: 'completed', label: '已看' },
];

export function DetailModal({
  item,
  sources,
  historyEntry,
  bookmarkStatus,
  skipConfig,
  onClose,
  onPlay,
  onSwitchSourceItem,
  onSetBookmarkStatus,
  onUpdateSkipConfig,
}: DetailModalProps) {
  const [selectedLineId, setSelectedLineId] = useState('');
  const [imgFailed, setImgFailed] = useState(false);
  const [altSources, setAltSources] = useState<AlternativeSourceMatch[]>([]);
  const [loadingAltSources, setLoadingAltSources] = useState(false);
  const [altRefreshTick, setAltRefreshTick] = useState(0);
  const forceAltRefreshRef = useRef(false);

  const realMacCmsSourceCount = useMemo(
    () => sources.filter(isRealMacCmsSource).length,
    [sources]
  );

  useEffect(() => {
    if (item) {
      setSelectedLineId(historyEntry?.lineId || item.lines[0]?.id || '');
      setImgFailed(false);
    }
  }, [item, historyEntry]);

  useEffect(() => {
    if (!item) {
      setAltSources([]);
      setLoadingAltSources(false);
      return;
    }

    if (!item.isRemote || realMacCmsSourceCount <= 1) {
      setAltSources([
        {
          sourceId: item.sourceId,
          sourceName: item.sourceName,
          item,
          latencyMs: 0,
          isCurrent: true,
        },
      ]);
      setLoadingAltSources(false);
      return;
    }

    const controller = new AbortController();
    setLoadingAltSources(true);

    const forceRefresh = forceAltRefreshRef.current;
    forceAltRefreshRef.current = false;

    findAlternativeSourcesForMedia(item, sources, {
      signal: controller.signal,
      forceRefresh,
    })
      .then((matches) => {
        if (!controller.signal.aborted) {
          setAltSources(matches);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setAltSources([
            {
              sourceId: item.sourceId,
              sourceName: item.sourceName,
              item,
              latencyMs: 0,
              isCurrent: true,
            },
          ]);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingAltSources(false);
      });

    return () => controller.abort();
  }, [
    item?.id,
    item?.title,
    item?.sourceId,
    item?.sourceName,
    item?.isRemote,
    sources,
    realMacCmsSourceCount,
    altRefreshTick,
  ]);

  useEffect(() => {
    if (!item) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [item, onClose]);

  if (!item) return null;

  const activeLine =
    item.lines.find((l) => l.id === selectedLineId) || item.lines[0];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`${item.title} 详情`}
      onClick={onClose}
    >
      <div
        className="relative max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-hairline bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭详情"
          className="absolute right-4 top-4 z-10 flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-hairline bg-canvas/80 text-ink transition-colors hover:bg-surface-hover"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>

        <div className="grid grid-cols-1 gap-6 p-6 sm:grid-cols-[200px_1fr] sm:p-8">
          {/* Poster */}
          <div className="aspect-[3/4] w-44 overflow-hidden rounded-xl border border-hairline bg-canvas sm:w-full">
            {item.posterUrl && !imgFailed ? (
              <img
                src={item.posterUrl}
                alt={item.title}
                referrerPolicy="no-referrer"
                onError={() => setImgFailed(true)}
                className="h-full w-full object-cover"
              />
            ) : (
              <div
                className={`flex h-full w-full flex-col items-center justify-center bg-gradient-to-br ${
                  item.accentTone || 'from-slate-800 via-zinc-900 to-neutral-950'
                } p-4 text-center text-white`}
              >
                <Film className="mb-2 h-8 w-8 text-amber-400/80" aria-hidden="true" />
                <span className="font-display text-base font-semibold">{item.title}</span>
              </div>
            )}
          </div>

          {/* Info */}
          <div className="flex flex-col">
            <p className="text-xs text-ink-muted tabular-nums">
              {item.category} · {item.year} · {item.region} · {item.language}
            </p>
            <h2 className="mt-1.5 font-display text-2xl font-bold tracking-tight text-ink sm:text-3xl">
              {item.title}
            </h2>
            {item.subtitle && (
              <p className="mt-0.5 text-sm text-ink-muted">{item.subtitle}</p>
            )}

            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-muted tabular-nums">
              {item.rating > 0 && (
                <span className="font-semibold text-accent">
                  评分 {item.rating.toFixed(1)}
                </span>
              )}
              <span>{item.durationLabel}</span>
              <span>
                来源：{item.sourceName}
                {!loadingAltSources && altSources.length > 1
                  ? `（共 ${altSources.length} 个片源）`
                  : ''}
              </span>
            </div>

            <p className="mt-4 text-sm leading-relaxed text-ink-muted">
              {item.synopsis}
            </p>

            <div className="mt-4 space-y-1 text-xs text-ink-muted">
              <p>
                <span className="text-ink">导演：</span>
                {item.director}
              </p>
              {item.actors.length > 0 && (
                <p>
                  <span className="text-ink">主演：</span>
                  {item.actors.join(' / ')}
                </p>
              )}
            </div>

            {/* Actions */}
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() =>
                  onPlay(
                    item,
                    historyEntry?.lineId || activeLine?.id,
                    historyEntry?.episodeId || activeLine?.episodes[0]?.id
                  )
                }
                className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-accent px-5 py-2.5 text-sm font-semibold text-accent-ink transition-opacity hover:opacity-90"
              >
                <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                <span>
                  {historyEntry && historyEntry.currentTime > 5
                    ? `续播 ${historyEntry.episodeName} (${formatTime(historyEntry.currentTime)})`
                    : '立即播放'}
                </span>
              </button>

              <div className="flex items-center gap-1 rounded-lg border border-hairline bg-canvas p-1">
                {BOOKMARK_OPTIONS.map((opt) => {
                  const active = bookmarkStatus === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() =>
                        onSetBookmarkStatus(item, active ? null : opt.value)
                      }
                      className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? 'bg-surface text-accent shadow-xs'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {active ? (
                        <BookmarkCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        opt.value === 'watching' && (
                          <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
                        )
                      )}
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Multi-Source Switcher (synced with PlayerView) */}
        {item.isRemote && realMacCmsSourceCount > 1 && (
          <div className="border-t border-hairline px-6 py-4 sm:px-8">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Database className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-ink">片源切换</h3>
                <span className="font-mono text-[11px] text-ink-subtle tabular-nums">
                  {loadingAltSources
                    ? '检索中'
                    : `${altSources.length}/${realMacCmsSourceCount}`}
                </span>
              </div>
              <button
                type="button"
                disabled={loadingAltSources}
                onClick={() => {
                  forceAltRefreshRef.current = true;
                  setAltRefreshTick((t) => t + 1);
                }}
                title="重新检索各源同名影片"
                className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-ink-muted transition-colors hover:text-ink disabled:opacity-40"
              >
                {loadingAltSources ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                )}
                <span>刷新</span>
              </button>
            </div>

            <div className="mt-2.5 flex flex-wrap gap-2">
              {altSources.map((srcMatch) => {
                const isCurrent =
                  srcMatch.sourceId === item.sourceId || srcMatch.item.id === item.id;
                const epCount = srcMatch.item.lines[0]?.episodes.length || 0;
                return (
                  <button
                    key={srcMatch.sourceId}
                    type="button"
                    disabled={isCurrent}
                    onClick={() => {
                      if (isCurrent) return;
                      onSwitchSourceItem(srcMatch.item);
                    }}
                    className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs transition-colors ${
                      isCurrent
                        ? 'cursor-default border-accent bg-accent/10 font-semibold text-accent'
                        : 'cursor-pointer border-hairline bg-canvas text-ink hover:border-accent/60 hover:bg-surface-hover'
                    }`}
                  >
                    <span>{srcMatch.sourceName}</span>
                    <span className="font-mono text-[11px] tabular-nums opacity-75">
                      {isCurrent
                        ? '当前'
                        : epCount > 1
                          ? `${epCount}集${srcMatch.latencyMs > 0 ? ` · ${srcMatch.latencyMs}ms` : ''}`
                          : `${srcMatch.item.lines.length}线${srcMatch.latencyMs > 0 ? ` · ${srcMatch.latencyMs}ms` : ''}`}
                    </span>
                  </button>
                );
              })}
              {!loadingAltSources && altSources.length === 1 && (
                <p className="self-center text-[11px] text-ink-subtle">
                  暂未在其他已启用源中找到同名影片
                </p>
              )}
            </div>
          </div>
        )}

        {/* Lines & Episodes */}
        {item.lines.length > 0 && activeLine && (
          <div className="border-t border-hairline px-6 py-5 sm:px-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-ink">选择线路与剧集</h3>
              <div className="flex flex-wrap items-center gap-1 rounded-lg border border-hairline bg-canvas p-1">
                {item.lines.map((line) => (
                  <button
                    key={line.id}
                    type="button"
                    onClick={() => setSelectedLineId(line.id)}
                    className={`cursor-pointer whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                      line.id === activeLine.id
                        ? 'bg-surface text-ink shadow-xs'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    {line.name}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
              {activeLine.episodes.map((ep) => {
                const isLast = historyEntry?.episodeId === ep.id;
                return (
                  <button
                    key={ep.id}
                    type="button"
                    onClick={() => onPlay(item, activeLine.id, ep.id)}
                    className={`cursor-pointer truncate rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                      isLast
                        ? 'border-accent bg-accent/10 text-accent'
                        : 'border-hairline bg-canvas text-ink hover:border-ink-subtle hover:bg-surface-hover'
                    }`}
                  >
                    {ep.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Per-title skip intro/outro */}
        <div className="border-t border-hairline px-6 py-4 sm:px-8">
          <div className="flex flex-wrap items-center gap-6 text-xs text-ink-muted">
            <span className="font-medium text-ink">本片跳过设置</span>
            <label className="flex items-center gap-2">
              <span>片头跳过</span>
              <input
                type="number"
                min={0}
                max={600}
                value={skipConfig.introSeconds}
                onChange={(e) =>
                  onUpdateSkipConfig(item.id, {
                    ...skipConfig,
                    introSeconds: Math.max(0, Math.min(600, Number(e.target.value) || 0)),
                  })
                }
                className="w-16 rounded-md border border-hairline bg-canvas px-2 py-1 text-center font-mono text-ink tabular-nums focus:border-accent focus:outline-none"
              />
              <span>秒</span>
            </label>
            <label className="flex items-center gap-2">
              <span>片尾提前切集</span>
              <input
                type="number"
                min={0}
                max={600}
                value={skipConfig.outroSeconds}
                onChange={(e) =>
                  onUpdateSkipConfig(item.id, {
                    ...skipConfig,
                    outroSeconds: Math.max(0, Math.min(600, Number(e.target.value) || 0)),
                  })
                }
                className="w-16 rounded-md border border-hairline bg-canvas px-2 py-1 text-center font-mono text-ink tabular-nums focus:border-accent focus:outline-none"
              />
              <span>秒</span>
            </label>
          </div>
        </div>
      </div>
    </div>
  );
}
