import { useEffect, useRef, useState } from 'react';
import { Clock, Film, Play, Search, X } from 'lucide-react';
import { searchAllSources } from '../services/vodAdapter';
import type { MediaItem, SourceSearchResult, VodSource } from '../types/movie';

interface SearchModalProps {
  open: boolean;
  sources: VodSource[];
  searchHistory: string[];
  onClose: () => void;
  onSaveSearchTerm: (term: string) => void;
  onClearSearchHistory: () => void;
  onPlay: (item: MediaItem) => void;
  onOpenDetail: (item: MediaItem) => void;
}

export function SearchModal({
  open,
  sources,
  searchHistory,
  onClose,
  onSaveSearchTerm,
  onClearSearchHistory,
  onPlay,
  onOpenDetail,
}: SearchModalProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<SourceSearchResult[]>([]);
  const [search, setSearch] = useState<{ term: string } | null>(null);
  const [timedOut, setTimedOut] = useState(false);

  const resetSearch = () => {
    setSearch(null);
    setLoading(false);
    setResults([]);
    setTimedOut(false);
  };

  useEffect(() => {
    if (open) {
      const focus = window.setTimeout(() => inputRef.current?.focus(), 40);
      return () => window.clearTimeout(focus);
    } else {
      setQuery('');
      resetSearch();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const executeSearch = (term: string) => {
    const clean = term.trim();
    if (!clean) return;
    setQuery(clean);
    setSearch({ term: clean });
    onSaveSearchTerm(clean);
  };

  useEffect(() => {
    if (!open || !search) return;
    setLoading(true);
    setResults([]);
    setTimedOut(false);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      controller.abort();
      setLoading(false);
      setTimedOut(true);
    }, 20000);
    void searchAllSources(search.term, sources, controller.signal, result => {
      if (!controller.signal.aborted) setResults(rows => [...rows, result]);
    }).finally(() => {
      window.clearTimeout(timer);
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, search, sources]);

  if (!open) return null;

  const totalCount = results.reduce((sum, r) => sum + r.items.length, 0);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/75 px-4 pt-16 pb-8 backdrop-blur-sm sm:pt-24"
      style={{ left: 'var(--player-dock-width, 0px)' }}
      role="dialog"
      aria-modal="true"
      aria-label="多源聚合搜索"
      onClick={onClose}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-hairline bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            executeSearch(query);
          }}
          className="flex items-center gap-3 border-b border-hairline px-5 py-4"
        >
          <Search className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => { setQuery(e.target.value); if (search) resetSearch(); }}
            placeholder="搜索片名、导演、主演或标签，并发检索全部启用源..."
            className="flex-1 bg-transparent text-sm text-ink placeholder:text-ink-subtle focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                resetSearch();
                inputRef.current?.focus();
              }}
              aria-label="清空搜索词"
              className="cursor-pointer rounded p-1 text-ink-muted hover:text-ink"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
          <button
            type="submit"
            className="cursor-pointer whitespace-nowrap rounded-lg bg-accent px-4 py-1.5 text-xs font-semibold text-accent-ink hover:opacity-90"
          >
            搜索
          </button>
        </form>

        <div className="flex-1 overflow-y-auto p-5">
          {!search && (
            <div>
              {searchHistory.length > 0 && (
                <div className="mb-6">
                  <div className="mb-2.5 flex items-center justify-between text-xs text-ink-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                      最近搜索
                    </span>
                    <button
                      type="button"
                      onClick={onClearSearchHistory}
                      className="cursor-pointer hover:text-ink"
                    >
                      清空
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {searchHistory.map((term) => (
                      <button
                        key={term}
                        type="button"
                        onClick={() => executeSearch(term)}
                        className="cursor-pointer rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink hover:bg-surface-hover"
                      >
                        {term}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <p className="mb-2.5 text-xs text-ink-muted">推荐试搜</p>
                <div className="flex flex-wrap gap-2">
                  {['辛特尔', '科幻', '动画', '风起春山', '钢铁之泪', '纪录片'].map((kw) => (
                    <button
                      key={kw}
                      type="button"
                      onClick={() => executeSearch(kw)}
                      className="cursor-pointer rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink-muted hover:text-ink"
                    >
                      {kw}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {loading && (
            <div role="status" className="pb-4 text-center text-xs text-ink-muted">
              正在并发检索已启用的数据源...
            </div>
          )}

          {timedOut && <p role="status" className="pb-4 text-xs text-ink-muted">部分片源响应超时，已保留返回的结果。</p>}
          {search && (results.length > 0 || !loading) && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted tabular-nums">
                <span>共命中 {totalCount} 条结果</span>
                <div className="flex flex-wrap gap-3">
                  {results.map((r) => (
                    <span key={r.sourceId}>
                      {r.sourceName}：
                      {r.error ? (
                        <span className="text-rose-500">失败</span>
                      ) : (
                        <span className="font-mono text-ink">
                          {r.catalogOnly && '片单内 '}{r.items.length} ({r.latencyMs}ms)
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              </div>

              {results.some(r => r.catalogOnly) && (
                <p className="text-xs text-ink-muted">标有“片单内”的源只查最近加载的片单和相关分类，结果可能不全。</p>
              )}
              {totalCount === 0 && !loading && !timedOut ? (
                <div className="py-10 text-center text-sm text-ink-muted">
                  {results.length > 0 && results.every(r => r.error) ? '片源连接失败，请稍后重试。' : `未找到与「${search.term}」相关的影片`}
                </div>
              ) : (
                results
                  .filter((r) => r.items.length > 0)
                  .map((group) => (
                    <div key={group.sourceId}>
                      <h3 className="mb-3 text-xs font-semibold text-ink-muted">
                        {group.sourceName}
                      </h3>
                      <div className="space-y-2">
                        {group.items.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-4 rounded-xl border border-hairline bg-canvas p-3 transition-colors hover:bg-surface-hover"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onOpenDetail(item);
                              }}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
                            >
                              <div className="aspect-[3/4] w-11 shrink-0 overflow-hidden rounded-md border border-hairline bg-surface">
                                {item.posterUrl ? (
                                  <img
                                    src={item.posterUrl}
                                    alt={item.title}
                                    referrerPolicy="no-referrer"
                                    className="h-full w-full object-cover"
                                  />
                                ) : (
                                  <div
                                    className={`flex h-full w-full items-center justify-center bg-gradient-to-br ${
                                      item.accentTone || 'from-slate-800 to-zinc-950'
                                    }`}
                                  >
                                    <Film className="h-4 w-4 text-amber-400/80" aria-hidden="true" />
                                  </div>
                                )}
                              </div>
                              <div className="min-w-0">
                                <p className="truncate text-sm font-semibold text-ink">
                                  {item.title}
                                </p>
                                <p className="truncate text-xs text-ink-muted tabular-nums">
                                  {item.year} · {item.region} · {item.category}
                                  {item.rating > 0 ? ` · ${item.rating.toFixed(1)} 分` : ''}
                                </p>
                              </div>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onPlay(item);
                              }}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-ink"
                            >
                              <Play className="h-3 w-3 fill-current" aria-hidden="true" />
                              <span>播放</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
