import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { BUILTIN_SOURCE_ID, CURATED_CATALOG } from '../data/catalog';
import { fetchRemoteCatalog } from '../services/vodAdapter';
import type { MediaItem, VodSource, WatchHistoryItem } from '../types/movie';
import { PosterCard } from './PosterCard';

interface CatalogViewProps {
  sources: VodSource[];
  history: WatchHistoryItem[];
  onPlay: (item: MediaItem) => void;
  onOpenDetail: (item: MediaItem) => void;
}

type SortKey = 'default' | 'rating' | 'year' | 'title';

export function CatalogView({
  sources,
  history,
  onPlay,
  onOpenDetail,
}: CatalogViewProps) {
  const browsableSources = useMemo(
    () => sources.filter((s) => s.enabled && (s.type === 'builtin' || s.type === 'maccms')),
    [sources]
  );

  const [selectedSourceId, setSelectedSourceId] = useState(
    browsableSources[0]?.id || BUILTIN_SOURCE_ID
  );
  const [category, setCategory] = useState('全部');
  const [remoteTypeId, setRemoteTypeId] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [page, setPage] = useState(1);

  const [remoteItems, setRemoteItems] = useState<MediaItem[]>([]);
  const [remoteCategories, setRemoteCategories] = useState<{ id: string; name: string }[]>([]);
  const [pageCount, setPageCount] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const activeSource = useMemo(
    () => browsableSources.find((s) => s.id === selectedSourceId) || browsableSources[0],
    [browsableSources, selectedSourceId]
  );

  const isBuiltin = !activeSource || activeSource.type === 'builtin';

  useEffect(() => {
    if (!activeSource || activeSource.type === 'builtin') {
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetchRemoteCatalog(
      activeSource,
      { page, typeId: remoteTypeId || undefined },
      controller.signal
    )
      .then((res) => {
        setRemoteItems(res.items);
        if (res.categories.length > 0) setRemoteCategories(res.categories);
        setPageCount(res.pageCount);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载远端片库失败');
        setRemoteItems([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [activeSource, page, remoteTypeId, refreshTick]);

  const builtinCategories = useMemo(() => {
    const set = new Set<string>(CURATED_CATALOG.map((i) => i.category));
    return ['全部', ...Array.from(set)];
  }, []);

  const displayedItems = useMemo(() => {
    const base = isBuiltin
      ? CURATED_CATALOG.filter((i) => category === '全部' || i.category === category)
      : remoteItems;

    const copy = [...base];
    if (sortBy === 'rating') copy.sort((a, b) => b.rating - a.rating);
    else if (sortBy === 'year') copy.sort((a, b) => b.year - a.year);
    else if (sortBy === 'title') copy.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
    return copy;
  }, [isBuiltin, category, remoteItems, sortBy]);

  const historyMap = useMemo(() => {
    const map = new Map<string, number>();
    history.forEach((h) => {
      if (h.duration > 0) map.set(h.mediaId, (h.currentTime / h.duration) * 100);
    });
    return map;
  }, [history]);

  return (
    <div className="mx-auto max-w-[1440px] px-5 py-8 sm:px-8">
      <div className="flex flex-col justify-between gap-4 border-b border-hairline pb-6 sm:flex-row sm:items-end">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-ink">片库</h1>
          <p className="mt-1 text-sm text-ink-muted tabular-nums">
            共 {displayedItems.length} 部影片 · 当前数据源：{activeSource?.name || '内置精选'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Source Switcher */}
          <select
            aria-label="选择数据源"
            value={activeSource?.id || BUILTIN_SOURCE_ID}
            onChange={(e) => {
              setSelectedSourceId(e.target.value);
              setCategory('全部');
              setRemoteTypeId('');
              setPage(1);
            }}
            className="cursor-pointer rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink focus:border-accent focus:outline-none"
          >
            {browsableSources.map((src) => (
              <option key={src.id} value={src.id}>
                {src.name}
              </option>
            ))}
          </select>

          {/* Sort Switcher */}
          <select
            aria-label="排序方式"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortKey)}
            className="cursor-pointer rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink focus:border-accent focus:outline-none"
          >
            <option value="default">默认排序</option>
            <option value="rating">评分最高</option>
            <option value="year">年份最新</option>
            <option value="title">片名排序</option>
          </select>
        </div>
      </div>

      {/* Category Filter Bar */}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        {isBuiltin
          ? builtinCategories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`cursor-pointer whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  category === cat
                    ? 'bg-accent text-accent-ink'
                    : 'border border-hairline bg-surface text-ink-muted hover:text-ink'
                }`}
              >
                {cat}
              </button>
            ))
          : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setRemoteTypeId('');
                    setPage(1);
                  }}
                  className={`cursor-pointer whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    remoteTypeId === ''
                      ? 'bg-accent text-accent-ink'
                      : 'border border-hairline bg-surface text-ink-muted hover:text-ink'
                  }`}
                >
                  全部
                </button>
                {remoteCategories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => {
                      setRemoteTypeId(cat.id);
                      setPage(1);
                    }}
                    className={`cursor-pointer whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors ${
                      remoteTypeId === cat.id
                        ? 'bg-accent text-accent-ink'
                        : 'border border-hairline bg-surface text-ink-muted hover:text-ink'
                    }`}
                  >
                    {cat.name}
                  </button>
                ))}
              </>
            )}
      </div>

      {/* States */}
      {loading && (
        <div className="mt-8 grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div key={idx} className="animate-pulse">
              <div className="aspect-[3/4] rounded-xl bg-surface" />
              <div className="mt-3 h-4 w-3/4 rounded bg-surface" />
              <div className="mt-2 h-3 w-1/2 rounded bg-surface" />
            </div>
          ))}
        </div>
      )}

      {!loading && error && (
        <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-hairline bg-surface px-6 py-16 text-center">
          <AlertCircle className="mb-3 h-8 w-8 text-accent" aria-hidden="true" />
          <p className="text-sm font-medium text-ink">无法读取远端片库</p>
          <p className="mt-1 max-w-md text-xs text-ink-muted">{error}</p>
          <button
            type="button"
            onClick={() => setRefreshTick((t) => t + 1)}
            className="mt-5 inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>重试加载</span>
          </button>
        </div>
      )}

      {!loading && !error && displayedItems.length === 0 && (
        <div className="mt-10 rounded-2xl border border-hairline bg-surface px-6 py-16 text-center">
          <p className="text-sm font-medium text-ink">当前筛选下暂无影片</p>
          <p className="mt-1 text-xs text-ink-muted">切换分类或数据源后再试</p>
        </div>
      )}

      {!loading && !error && displayedItems.length > 0 && (
        <div className="mt-8 grid grid-cols-2 gap-x-5 gap-y-8 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {displayedItems.map((item) => (
            <PosterCard
              key={item.id}
              item={item}
              progressPercent={historyMap.get(item.id)}
              onPlay={onPlay}
              onOpenDetail={onOpenDetail}
            />
          ))}
        </div>
      )}

      {/* Remote pagination */}
      {!isBuiltin && !loading && !error && pageCount > 1 && (
        <div className="mt-10 flex items-center justify-center gap-4">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-hairline bg-surface px-4 py-2 text-xs font-medium text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            <span>上一页</span>
          </button>
          <span className="font-mono text-xs text-ink-muted tabular-nums">
            {page} / {pageCount}
          </span>
          <button
            type="button"
            disabled={page >= pageCount}
            onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-hairline bg-surface px-4 py-2 text-xs font-medium text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span>下一页</span>
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
