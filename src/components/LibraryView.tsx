import { useMemo, useState } from 'react';
import { ChevronRight, Clock, Film, Play, Trash2 } from 'lucide-react';
import { CURATED_CATALOG } from '../data/catalog';
import { formatTime } from '../services/storage';
import type {
  BookmarkItem,
  BookmarkStatus,
  MediaItem,
  WatchHistoryItem,
} from '../types/movie';

interface LibraryViewProps {
  mode: 'bookmarks' | 'history';
  bookmarks: BookmarkItem[];
  history: WatchHistoryItem[];
  onPlay: (item: MediaItem, lineId?: string, episodeId?: string) => void;
  onOpenDetail: (item: MediaItem) => void;
  onRemoveBookmark: (mediaId: string) => void;
  onUpdateBookmarkStatus: (mediaId: string, status: BookmarkStatus) => void;
  onRemoveHistory: (mediaId: string) => void;
  onClearHistory: () => void;
  onGoDiscover: () => void;
}

const STATUS_LABELS: Record<BookmarkStatus | 'all', string> = {
  all: '全部',
  watching: '在看',
  plan: '想看',
  completed: '已看',
};

export function LibraryView({
  mode,
  bookmarks,
  history,
  onPlay,
  onOpenDetail,
  onRemoveBookmark,
  onUpdateBookmarkStatus,
  onRemoveHistory,
  onClearHistory,
  onGoDiscover,
}: LibraryViewProps) {
  const [statusFilter, setStatusFilter] = useState<BookmarkStatus | 'all'>('all');

  const resolveMedia = (mediaId: string, snapshot?: MediaItem): MediaItem | undefined => {
    return snapshot || CURATED_CATALOG.find((c) => c.id === mediaId);
  };

  const filteredBookmarks = useMemo(() => {
    if (statusFilter === 'all') return bookmarks;
    return bookmarks.filter((b) => b.status === statusFilter);
  }, [bookmarks, statusFilter]);

  if (mode === 'bookmarks') {
    return (
      <div className="mx-auto max-w-[1440px] px-5 py-8 sm:px-8">
        <div className="flex flex-col justify-between gap-4 border-b border-hairline pb-6 sm:flex-row sm:items-end">
          <div>
            <h1 className="font-display text-3xl font-bold tracking-tight text-ink">追剧</h1>
            <p className="mt-1 text-sm text-ink-muted tabular-nums">
              已收藏 {bookmarks.length} 部影片 · 数据保存于本地浏览器，可在源管理中导出备份
            </p>
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-hairline bg-surface p-1">
            {(['all', 'watching', 'plan', 'completed'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  statusFilter === st
                    ? 'bg-accent text-accent-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {STATUS_LABELS[st]}
              </button>
            ))}
          </div>
        </div>

        {filteredBookmarks.length === 0 ? (
          <div className="mt-10 rounded-2xl border border-hairline bg-surface px-6 py-16 text-center">
            <p className="text-sm font-medium text-ink">追剧列表还是空的</p>
            <p className="mt-1 text-xs text-ink-muted">在影片详情或播放页点击「追剧」，即可在此集中管理</p>
            <button
              type="button"
              onClick={onGoDiscover}
              className="mt-5 cursor-pointer rounded-lg bg-accent px-5 py-2 text-xs font-semibold text-accent-ink"
            >
              去首页找片
            </button>
          </div>
        ) : (
          <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filteredBookmarks.map((bm) => {
              const media = resolveMedia(bm.mediaId, bm.mediaSnapshot);
              return (
                <article
                  key={bm.mediaId}
                  className="flex gap-4 rounded-xl border border-hairline bg-surface p-3"
                >
                  <div className="aspect-[3/4] w-20 shrink-0 overflow-hidden rounded-lg border border-hairline bg-canvas">
                    {bm.posterUrl ? (
                      <img
                        src={bm.posterUrl}
                        alt={bm.title}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div
                        className={`flex h-full w-full items-center justify-center bg-gradient-to-br ${
                          bm.accentTone || 'from-slate-800 to-zinc-950'
                        }`}
                      >
                        <Film className="h-5 w-5 text-amber-400/80" aria-hidden="true" />
                      </div>
                    )}
                  </div>

                  <div className="flex min-w-0 flex-1 flex-col justify-between">
                    <div>
                      <h2 className="truncate text-sm font-semibold text-ink">{bm.title}</h2>
                      <p className="mt-1 text-xs text-ink-muted tabular-nums">
                        {bm.category} · {bm.year}
                        {bm.rating > 0 ? ` · ${bm.rating.toFixed(1)} 分` : ''}
                      </p>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <select
                        aria-label={`${bm.title} 观看状态`}
                        value={bm.status}
                        onChange={(e) =>
                          onUpdateBookmarkStatus(bm.mediaId, e.target.value as BookmarkStatus)
                        }
                        className="cursor-pointer rounded border border-hairline bg-canvas px-2 py-1 text-xs text-ink focus:outline-none"
                      >
                        <option value="watching">在看</option>
                        <option value="plan">想看</option>
                        <option value="completed">已看</option>
                      </select>

                      <div className="flex items-center gap-1.5">
                        {media && (
                          <button
                            type="button"
                            onClick={() => onPlay(media)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-xs font-semibold text-accent-ink"
                          >
                            <Play className="h-3 w-3 fill-current" aria-hidden="true" />
                            <span>播放</span>
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`取消收藏 ${bm.title}`}
                          onClick={() => onRemoveBookmark(bm.mediaId)}
                          className="cursor-pointer rounded-md p-1.5 text-ink-muted hover:bg-surface-hover hover:text-ink"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1440px] px-5 py-8 sm:px-8">
      <div className="flex flex-col justify-between gap-4 border-b border-hairline pb-6 @[640px]:flex-row @[640px]:items-end">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-ink">历史</h1>
          <p className="mt-1 text-sm text-ink-muted tabular-nums">
            共 {history.length} 条播放记录 · 点击海报或片名进入播放页，可选集或换源
          </p>
        </div>

        {history.length > 0 && (
          <button
            type="button"
            onClick={onClearHistory}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 self-start rounded-lg border border-hairline bg-surface px-3.5 py-2 text-xs font-medium text-ink-muted transition-colors hover:text-ink @[640px]:self-auto"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>清空历史</span>
          </button>
        )}
      </div>

      {history.length === 0 ? (
        <div className="mt-10 rounded-2xl border border-hairline bg-surface px-6 py-16 text-center">
          <Clock className="mx-auto mb-3 h-7 w-7 text-ink-subtle" aria-hidden="true" />
          <p className="text-sm font-medium text-ink">暂无观看历史</p>
          <p className="mt-1 text-xs text-ink-muted">开始播放任意影片后，此处会自动保存你的精确续播进度</p>
          <button
            type="button"
            onClick={onGoDiscover}
            className="mt-5 cursor-pointer rounded-lg bg-accent px-5 py-2 text-xs font-semibold text-accent-ink"
          >
            去首页找片
          </button>
        </div>
      ) : (
        <div className="mt-6 divide-y divide-hairline overflow-hidden rounded-2xl border border-hairline bg-surface">
          {history.map((entry) => {
            const media = resolveMedia(entry.mediaId, entry.mediaSnapshot);
            const pct =
              entry.duration > 0
                ? Math.min(100, Math.round((entry.currentTime / entry.duration) * 100))
                : 0;
            return (
              <div
                key={entry.mediaId}
                className="flex flex-col gap-4 p-4 transition-colors hover:bg-surface-hover/50 @[640px]:flex-row @[640px]:items-center"
              >
                <button
                  type="button"
                  disabled={!media}
                  aria-label={media ? `打开 ${entry.title} 播放页` : undefined}
                  onClick={() => media && onOpenDetail(media)}
                  className="group flex min-w-0 items-center gap-4 rounded-lg text-left enabled:cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent @[640px]:flex-1"
                >
                  <span className="aspect-[3/4] w-14 shrink-0 overflow-hidden rounded-lg border border-hairline bg-canvas">
                    {entry.posterUrl ? (
                      <img
                        src={entry.posterUrl}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <span
                        className={`flex h-full w-full items-center justify-center bg-gradient-to-br ${
                          entry.accentTone || 'from-slate-800 to-zinc-950'
                        }`}
                      >
                        <Film className="h-4 w-4 text-amber-400/80" aria-hidden="true" />
                      </span>
                    )}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-ink group-enabled:group-hover:text-accent">{entry.title}</span>
                      {media && (
                        <span className="inline-flex shrink-0 items-center text-xs font-medium text-accent">
                          播放页<ChevronRight className="size-3.5" aria-hidden="true" />
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-ink-muted tabular-nums">
                      {entry.episodeName} · {entry.lineName}
                    </span>
                    <span className="mt-2 flex items-center gap-3">
                      <span className="h-1 min-w-0 max-w-44 flex-1 overflow-hidden rounded-full bg-hairline">
                        <span className="block h-full bg-accent" style={{ width: `${pct}%` }} />
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                        {formatTime(entry.currentTime)}
                        {entry.duration > 0 ? ` / ${formatTime(entry.duration)}` : ''}
                      </span>
                    </span>
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-2 self-end @[640px]:self-auto">
                  {media && (
                    <button
                      type="button"
                      onClick={() => onPlay(media, entry.lineId, entry.episodeId)}
                      className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink hover:opacity-90"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      <span>继续播放</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`删除 ${entry.title} 历史记录`}
                    onClick={() => onRemoveHistory(entry.mediaId)}
                    className="cursor-pointer rounded-lg p-2 text-ink-muted hover:bg-canvas hover:text-ink"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
