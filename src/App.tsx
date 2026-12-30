import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowRight, Cast, Play } from 'lucide-react';
import { CatalogView } from './components/CatalogView';
import { DetailModal } from './components/DetailModal';
import { Footer } from './components/Footer';
import { HeroShowcase } from './components/HeroShowcase';
import { LibraryView } from './components/LibraryView';
import { Navbar } from './components/Navbar';
import { PlayerView } from './components/PlayerView';
import { usePlayerDock } from './services/playerDock';
import { PosterCard } from './components/PosterCard';
import { SearchModal } from './components/SearchModal';
import { SourceManagerView } from './components/SourceManagerView';
import {
  DEFAULT_GENRES,
  DEFAULT_SETTINGS,
  DEFAULT_SOURCES,
} from './data/catalog';
import {
  formatTime,
  loadBookmarks,
  loadDanmaku,
  loadGenres,
  loadHistory,
  loadSearchHistory,
  loadSettings,
  loadSkipConfigs,
  loadSources,
  saveBookmarks,
  saveDanmaku,
  saveGenres,
  saveHistory,
  saveSearchHistory,
  saveSettings,
  saveSkipConfigs,
  saveSources,
  type BackupPayload,
} from './services/storage';
import {
  clearCatalogPageCache,
  fetchAggregatedMacCmsCatalog,
  isRealMacCmsSource,
  isTauriRuntime,
  watchNetwork,
} from './services/vodAdapter';
import type { EpisodeSelection, PlaybackHandoff } from './services/playback';
import type {
  AppSettings,
  AppView,
  BookmarkItem,
  BookmarkStatus,
  DanmakuNote,
  MediaItem,
  SkipConfig,
  VodSource,
  WatchHistoryItem,
} from './types/movie';

interface ActivePlayback {
  item: MediaItem;
  lineId?: string;
  episodeId?: string;
  resumeTime?: number;
  failedSourceIds?: string[];
  preferences?: PlaybackHandoff;
}

export default function App() {
  const desktop = useMemo(() => isTauriRuntime(), []);
  const [view, setView] = useState<AppView>('discover');
  const [hasVisitedCatalog, setHasVisitedCatalog] = useState(false);
  const [previousView, setPreviousView] = useState<AppView>('discover');
  const [heroIndex, setHeroIndex] = useState(0);

  useEffect(() => {
    if (view === 'catalog') setHasVisitedCatalog(true);
  }, [view]);

  // Persisted states
  const [sources, setSources] = useState<VodSource[]>(() => loadSources());
  const [genres, setGenres] = useState<string[]>(() => loadGenres());
  const [history, setHistory] = useState<WatchHistoryItem[]>(() => loadHistory());
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>(() => loadBookmarks());
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [searchHistory, setSearchHistory] = useState<string[]>(() => loadSearchHistory());
  const [skipConfigs, setSkipConfigs] = useState<Record<string, SkipConfig>>(() =>
    loadSkipConfigs()
  );
  const [danmakuNotes, setDanmakuNotes] = useState<DanmakuNote[]>(() => loadDanmaku());

  // Overlay states
  const [searchOpen, setSearchOpen] = useState(false);
  const [detailItem, setDetailItem] = useState<MediaItem | null>(null);
  const [detailControlsHost, setDetailControlsHost] = useState<HTMLDivElement | null>(null);
  const [playback, setPlayback] = useState<ActivePlayback | null>(null);
  const detailPlaybackActive = Boolean(desktop && detailItem && detailItem.id === playback?.item.id);
  const mini = Boolean(!desktop && playback && (view !== 'player' || searchOpen || detailItem));
  const dock = usePlayerDock(desktop);
  const browserRef = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef<Partial<Record<AppView, number>>>({});
  useLayoutEffect(() => {
    browserRef.current?.scrollTo({ top: scrollPositions.current[view] ?? 0, behavior: 'instant' });
  }, [view]);

  // Sync Tailwind v4 dark class
  useEffect(() => {
    document.documentElement.classList.toggle('dark', settings.theme === 'dark');
  }, [settings.theme]);

  // Persist changes
  useEffect(() => saveSources(sources), [sources]);
  useEffect(() => saveGenres(genres), [genres]);
  useEffect(() => saveHistory(history), [history]);
  useEffect(() => saveBookmarks(bookmarks), [bookmarks]);
  useEffect(() => saveSettings(settings), [settings]);
  useEffect(() => saveSearchHistory(searchHistory), [searchHistory]);
  useEffect(() => saveSkipConfigs(skipConfigs), [skipConfigs]);
  useEffect(() => saveDanmaku(danmakuNotes), [danmakuNotes]);

  // Global keyboard shortcuts for search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (e.key === '/' && !isTyping && !searchOpen && !detailItem) {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen, detailItem]);

  // Real AppleCMS home feed for Discover page
  // Probe diagnostics change independently of the feeds used for browsing.
  const feedConfig = JSON.stringify(sources.map(({lastProbe: _probe, ...s}) => s));
  const [networkEpoch, setNetworkEpoch] = useState(0);
  useEffect(() => watchNetwork(() => {
    setNetworkEpoch(n => n + 1);
    // Exclusions prevent loops within a network, but a failed source might be
    // the only working source after a proxy change.
    setPlayback(current => current?.failedSourceIds?.length ? { ...current, failedSourceIds: [] } : current);
  }), []);
  // Restart discovery, searches and alternative lookups together on a new network.
  const browsingSources = useMemo(() => JSON.parse(feedConfig) as VodSource[], [feedConfig, networkEpoch]);
  const macCmsSources = useMemo(
    () => browsingSources.filter(isRealMacCmsSource),
    [browsingSources]
  );
  const [discover, setDiscover] = useState<{
    sources: VodSource[];
    items: MediaItem[];
    error?: string;
  } | null>(null);
  const [discoverRefreshTick, setDiscoverRefreshTick] = useState(0);

  useEffect(() => {
    if (macCmsSources.length === 0) return;
    const controller = new AbortController();
    const showItems = (items: MediaItem[]) => {
      if (!controller.signal.aborted) setDiscover({ sources: macCmsSources, items });
    };
    fetchAggregatedMacCmsCatalog(macCmsSources, 1, controller.signal, { onFirstItems: showItems })
      .then((res) => showItems(res.items))
      .catch((err) => {
        if (controller.signal.aborted) return;
        setDiscover({
          sources: macCmsSources,
          items: [],
          error: err instanceof Error && err.message ? err.message : '读取导入源失败',
        });
      });
    return () => controller.abort();
  }, [macCmsSources, discoverRefreshTick]);

  // Ignore the previous source selection immediately, even before effect cleanup.
  const currentDiscover = discover?.sources === macCmsSources ? discover : null;
  const discoverPool = currentDiscover?.items ?? [];
  const discoverSourceNames = Array.from(new Set(discoverPool.map((item) => item.sourceName))).join('、');
  const featuredItems = discoverPool.slice(0, 4);
  const discoverHistory = history.filter((entry) =>
    entry.mediaSnapshot && macCmsSources.some((source) => source.id === entry.sourceId)
  ).slice(0, 4);

  useEffect(() => {
    if (heroIndex >= featuredItems.length) {
      setHeroIndex(0);
    }
  }, [heroIndex, featuredItems.length]);

  const historyMap = useMemo(() => {
    const map = new Map<string, WatchHistoryItem>();
    history.forEach((h) => map.set(h.mediaId, h));
    return map;
  }, [history]);

  const bookmarkMap = useMemo(() => {
    const map = new Map<string, BookmarkItem>();
    bookmarks.forEach((b) => map.set(b.mediaId, b));
    return map;
  }, [bookmarks]);

  const navigate = (nextView: AppView) => {
    scrollPositions.current[view] = browserRef.current?.scrollTop ?? 0;
    setView(nextView);
    setDetailItem(null);
  };

  const handlePlay = useCallback(
    (item: MediaItem, lineId?: string, episodeId?: string) => {
      const existing = historyMap.get(item.id);
      const targetLineId = lineId || existing?.lineId || item.lines[0]?.id;
      const targetEpId =
        episodeId ||
        existing?.episodeId ||
        item.lines.find((l) => l.id === targetLineId)?.episodes[0]?.id ||
        item.lines[0]?.episodes[0]?.id;

      const resumeTime =
        existing &&
          existing.episodeId === targetEpId &&
          existing.currentTime > 5 &&
          (existing.duration === 0 || existing.currentTime < existing.duration - 15)
          ? existing.currentTime
          : 0;

      if (view !== 'player') {
        setPreviousView(view);
      }
      if (!desktop) setDetailItem(null);
      setSearchOpen(false);
      setPlayback({
        item,
        lineId: targetLineId,
        episodeId: targetEpId,
        resumeTime,
      });
      // Selecting another film while browsing replaces the docked playback,
      // leaving the catalog, filters, page and scroll position in place.
      if (!desktop && (!playback || view === 'player')) {
        scrollPositions.current[view] = browserRef.current?.scrollTop ?? 0;
        setView('player');
        scrollPositions.current.player = 0;
      }
    },
    [historyMap, view, playback, desktop]
  );

  const handleSwitchSourceItem = useCallback(
    (item: MediaItem, selection: EpisodeSelection, resumeTime: number, handoff?: PlaybackHandoff) => {
      if (desktop) setDetailItem(current => current?.id === playback?.item.id ? item : current);
      setPlayback({ item, ...selection, resumeTime,
        failedSourceIds: handoff?.automatic ? handoff.failedSourceIds : [], preferences: handoff,
      });
    },
    [desktop, playback?.item.id]
  );

  const handleSaveHistory = useCallback((entry: WatchHistoryItem) => {
    setHistory((prev) => {
      const filtered = prev.filter((item) => item.mediaId !== entry.mediaId);
      return [entry, ...filtered].slice(0, 120);
    });
  }, []);

  const handleToggleBookmark = useCallback((item: MediaItem) => {
    setBookmarks((prev) => {
      const exists = prev.some((b) => b.mediaId === item.id);
      if (exists) {
        return prev.filter((b) => b.mediaId !== item.id);
      }
      const next: BookmarkItem = {
        mediaId: item.id,
        sourceId: item.sourceId,
        title: item.title,
        category: item.category,
        year: item.year,
        rating: item.rating,
        posterUrl: item.posterUrl,
        accentTone: item.accentTone,
        status: 'watching',
        addedAt: Date.now(),
        mediaSnapshot: item,
      };
      return [next, ...prev];
    });
  }, []);

  const handleSetBookmarkStatus = useCallback(
    (item: MediaItem, status: BookmarkStatus | null) => {
      setBookmarks((prev) => {
        if (!status) return prev.filter((b) => b.mediaId !== item.id);
        const existing = prev.find((b) => b.mediaId === item.id);
        if (existing) {
          return prev.map((b) => (b.mediaId === item.id ? { ...b, status } : b));
        }
        return [
          {
            mediaId: item.id,
            sourceId: item.sourceId,
            title: item.title,
            category: item.category,
            year: item.year,
            rating: item.rating,
            posterUrl: item.posterUrl,
            accentTone: item.accentTone,
            status,
            addedAt: Date.now(),
            mediaSnapshot: item,
          },
          ...prev,
        ];
      });
    },
    []
  );

  const handleUpdateSkipConfig = useCallback((mediaId: string, config: SkipConfig) => {
    setSkipConfigs((prev) => ({ ...prev, [mediaId]: config }));
  }, []);

  const handleAddDanmaku = useCallback(
    (mediaId: string, episodeId: string, timeSec: number, text: string) => {
      setDanmakuNotes((prev) => [
        ...prev,
        {
          id: `dm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          mediaId,
          episodeId,
          timeSec,
          text,
          createdAt: Date.now(),
        },
      ]);
    },
    []
  );

  const handleSaveSearchTerm = useCallback((term: string) => {
    setSearchHistory((prev) => [term, ...prev.filter((t) => t !== term)].slice(0, 12));
  }, []);

  const handleRestoreBackup = useCallback((payload: BackupPayload) => {
    setSources(payload.sources);
    if (Array.isArray(payload.genres)) {
      setGenres(payload.genres);
    }
    setBookmarks(payload.bookmarks);
    setHistory(payload.history);
    setSettings(payload.settings);
    setSkipConfigs(payload.skipConfigs);
  }, []);

  const handleResetAll = useCallback(() => {
    setSources(DEFAULT_SOURCES);
    setGenres(DEFAULT_GENRES);
    setBookmarks([]);
    setHistory([]);
    setSettings(DEFAULT_SETTINGS);
    setSkipConfigs({});
    setSearchHistory([]);
    setDanmakuNotes([]);
  }, []);

  const player = playback && (
    <PlayerView
      key={JSON.stringify([playback.item.id, playback.lineId, playback.episodeId])}
      mini={mini}
      dockWidth={dock.width}
      browserControlsHost={detailPlaybackActive ? detailControlsHost : null}
      onRestore={() => {
        setSearchOpen(false);
        if (view !== 'player') setPreviousView(view);
        navigate('player');
      }}
      onStop={() => {
        setPlayback(null);
        if (view === 'player') navigate(previousView);
      }}
      item={playback.item}
      sources={browsingSources}
      initialLineId={playback.lineId}
      initialEpisodeId={playback.episodeId}
      initialResumeTime={playback.resumeTime}
      networkEpoch={networkEpoch}
      failedSourceIds={playback.failedSourceIds ?? []}
      initialPreferences={playback.preferences}
      isBookmarked={bookmarkMap.has(playback.item.id)}
      skipConfig={skipConfigs[playback.item.id] || {
        introSeconds: settings.defaultSkipIntro,
        outroSeconds: settings.defaultSkipOutro,
      }}
      settings={settings}
      danmakuNotes={danmakuNotes}
      onBack={() => navigate(previousView)}
      onToggleBookmark={handleToggleBookmark}
      onUpdateSkipConfig={handleUpdateSkipConfig}
      onSaveHistory={handleSaveHistory}
      onAddDanmaku={handleAddDanmaku}
      onSwitchSourceItem={handleSwitchSourceItem}
    />
  );

  return (
    <div className="h-dvh overflow-hidden bg-canvas text-ink"
      style={{ '--player-dock-width': `${dock.width}px` } as CSSProperties}>
      {desktop && <section aria-label="播放器区域" style={{ width: dock.width }}
        className="fixed inset-y-0 left-0 z-[60] overflow-y-auto border-r border-hairline bg-surface">
        {player || <div className="flex min-h-full flex-col">
          <div className="flex h-16 shrink-0 items-center border-b border-hairline px-4 text-sm font-semibold">播放器</div>
          <div className="flex flex-1 flex-col items-center justify-center gap-4 bg-black p-6 text-center text-white/60">
            <Play className="size-12" aria-hidden="true" />
            <p>从右侧选择影片开始播放</p>
          </div>
          <div className="flex h-14 shrink-0 items-center justify-between px-4 text-sm text-ink-muted">
            <span>尚未选择影片</span>
            <button type="button" disabled className="inline-flex items-center gap-2 opacity-50"><Cast className="size-4" />投屏</button>
          </div>
        </div>}
      </section>}
    <div ref={browserRef} role="region" aria-label="浏览区域" className="@container h-dvh overflow-auto"
      style={dock.width ? { marginLeft: dock.width, width: `calc(100% - ${dock.width}px)` } : undefined}>
    <div className="flex min-h-full flex-col">
      {dock.width > 0 && <div role="separator" aria-label="调整播放器和浏览区宽度" aria-orientation="vertical"
        aria-valuenow={Math.round(dock.width / window.innerWidth * 100)}
        aria-valuemin={Math.round(280 / window.innerWidth * 100)} aria-valuemax={Math.round((window.innerWidth - 360) / window.innerWidth * 100)}
        tabIndex={0} title="拖动调整两栏宽度；双击恢复等宽" style={{ left: dock.width - 4 }}
        className="fixed inset-y-0 z-[80] w-2 touch-none cursor-col-resize bg-transparent hover:bg-accent/50 focus:bg-accent/50 focus:outline-none"
        onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
        onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) dock.resize(event.clientX); }}
        onPointerUp={event => event.currentTarget.releasePointerCapture(event.pointerId)}
        onDoubleClick={() => dock.resize(window.innerWidth / 2)}
        onKeyDown={event => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault(); dock.resize(dock.width + (event.key === 'ArrowLeft' ? -24 : 24));
          }
        }} />}
      <Navbar
        activeView={view}
        onNavigate={navigate}
        onOpenSearch={() => setSearchOpen(true)}
      />

      <main className="flex-1">
        {view === 'discover' && (
          <>
            <HeroShowcase
              featuredItems={featuredItems}
              activeIndex={heroIndex}
              onSelectIndex={setHeroIndex}
              onPlay={(item) => handlePlay(item)}
              onOpenDetail={(item) => setDetailItem(item)}
              isBookmarked={(id) => bookmarkMap.has(id)}
              onToggleBookmark={handleToggleBookmark}
            />

            <div className="mx-auto max-w-[1440px] space-y-14 px-5 py-12 sm:px-8">
              {discoverPool.length === 0 && (
                <section className="flex min-h-64 flex-col items-center justify-center gap-4 px-5 text-center">
                  <h2 role={currentDiscover?.error ? 'alert' : 'status'} className="font-display text-2xl font-bold text-ink">
                    {macCmsSources.length === 0
                      ? '暂无启用的苹果 CMS 源'
                      : !currentDiscover
                        ? '正在连接导入源…'
                        : currentDiscover.error ? '连接导入源失败' : '导入源暂无影片'}
                  </h2>
                  {currentDiscover?.error && (
                    <p className="max-w-full break-all text-sm text-ink-muted">{currentDiscover.error}</p>
                  )}
                  <div className="flex items-center gap-3">
                    {currentDiscover && (
                      <button
                        type="button"
                        onClick={() => {
                          clearCatalogPageCache();
                          setDiscover(null);
                          setDiscoverRefreshTick((t) => t + 1);
                        }}
                        className="cursor-pointer rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-ink hover:opacity-90"
                      >
                        重试连接
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => navigate('sources')}
                      className="cursor-pointer rounded-lg border border-hairline bg-surface px-4 py-2 text-sm font-medium text-ink hover:bg-surface-hover"
                    >
                      {macCmsSources.length === 0 ? '导入或启用数据源' : '前往源管理'}
                    </button>
                  </div>
                </section>
              )}

              {/* Continue Watching */}
              {discoverHistory.length > 0 && (
                <section>
                  <div className="mb-5 flex items-end justify-between">
                    <h2 className="font-display text-2xl font-bold tracking-tight text-ink">
                      继续观看
                    </h2>
                    <button
                      type="button"
                      onClick={() => navigate('history')}
                      className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-ink-muted transition-colors hover:text-accent"
                    >
                      <span>全部历史</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    {discoverHistory.map((h) => {
                      const media = h.mediaSnapshot;
                      if (!media) return null;
                      const pct =
                        h.duration > 0
                          ? Math.min(100, (h.currentTime / h.duration) * 100)
                          : 0;
                      return (
                        <button
                          key={h.mediaId}
                          type="button"
                          onClick={() => handlePlay(media, h.lineId, h.episodeId)}
                          className="group flex cursor-pointer items-center gap-3.5 overflow-hidden rounded-xl border border-hairline bg-surface p-3 text-left transition-colors hover:bg-surface-hover"
                        >
                          <div className="relative aspect-[3/4] w-14 shrink-0 overflow-hidden rounded-lg bg-canvas">
                            {h.posterUrl ? (
                              <img
                                src={h.posterUrl}
                                alt={h.title}
                                referrerPolicy="no-referrer"
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-slate-800 to-zinc-950">
                                <Play className="h-4 w-4 text-amber-400" aria-hidden="true" />
                              </div>
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold text-ink group-hover:text-accent">
                              {h.title}
                            </p>
                            <p className="mt-0.5 truncate text-xs text-ink-muted tabular-nums">
                              {h.episodeName} · {formatTime(h.currentTime)}
                            </p>
                            <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-hairline">
                              <div
                                className="h-full bg-accent"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Imported shelf */}
              {discoverPool.length > 0 && (
                <section>
                  <div className="mb-6 flex items-end justify-between gap-4">
                    <div>
                      <h2 className="font-display text-2xl font-bold tracking-tight text-ink">
                        最新上架
                      </h2>
                      <p className="mt-1 text-xs text-ink-muted tabular-nums">
                        数据来源：{discoverSourceNames} · 已加载 {discoverPool.length} 部影片
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => navigate('catalog')}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-xs font-medium text-ink-muted transition-colors hover:text-accent"
                    >
                      <span>进入片库</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-x-5 gap-y-8 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                    {discoverPool.slice(0, 10).map((item) => {
                      const h = historyMap.get(item.id);
                      const pct =
                        h && h.duration > 0 ? (h.currentTime / h.duration) * 100 : undefined;
                      return (
                        <PosterCard
                          key={item.id}
                          item={item}
                          progressPercent={pct}
                          onPlay={(m) => handlePlay(m)}
                          onOpenDetail={(m) => setDetailItem(m)}
                        />
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Secondary Shelf */}
              {discoverPool.length > 10 && (
                <section>
                  <div className="mb-6 flex items-end justify-between">
                    <div>
                      <h2 className="font-display text-2xl font-bold tracking-tight text-ink">
                        更多推荐
                      </h2>
                      <p className="mt-1 text-xs text-ink-muted">
                        来自 {discoverSourceNames} 的更多影片
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {discoverPool
                      .slice(10, 19)
                      .map((item) => {
                        const h = historyMap.get(item.id);
                        return (
                          <article
                            key={item.id}
                            className="flex flex-col justify-between rounded-2xl border border-hairline bg-surface p-5 transition-colors hover:bg-surface-hover/50"
                          >
                            <div>
                              <p className="text-xs text-ink-muted tabular-nums">
                                {item.category} · {item.year || '未知'} · {item.region} · {item.durationLabel}
                              </p>
                              <h3 className="mt-2 font-display text-xl font-bold text-ink">
                                {item.title}
                              </h3>
                              <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-ink-muted">
                                {item.synopsis}
                              </p>
                            </div>

                            <div className="mt-5 flex items-center justify-between border-t border-hairline pt-4">
                              <span className="text-xs font-medium text-accent tabular-nums">
                                {item.rating > 0 ? `${item.rating.toFixed(1)} 分 · ` : ''}
                                {item.lines.length} 条线路
                              </span>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => setDetailItem(item)}
                                  className="cursor-pointer rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface"
                                >
                                  详情
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handlePlay(item, h?.lineId, h?.episodeId)
                                  }
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-ink hover:opacity-90"
                                >
                                  <Play className="h-3 w-3 fill-current" aria-hidden="true" />
                                  <span>{h ? '续播' : '播放'}</span>
                                </button>
                              </div>
                            </div>
                          </article>
                        );
                      })}
                  </div>
                </section>
              )}

              {/* Upgrade / Extension Sources Strip */}
              <section className="flex flex-col justify-between gap-6 border-t border-hairline pt-10 md:flex-row md:items-center">
                <div className="max-w-2xl">
                  <h2 className="font-display text-xl font-bold text-ink">
                    自定义 VOD 与扩展源管理
                  </h2>
                  <p className="mt-2 text-sm leading-relaxed text-ink-muted">
                    发现页已启用 {macCmsSources.length} 个苹果 CMS 源。可在源管理中导入、启用或测试数据源。
                  </p>
                </div>
                <div className="shrink-0">
                  <button
                    type="button"
                    onClick={() => navigate('sources')}
                    className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap rounded-lg border border-hairline bg-surface px-5 py-2.5 text-sm font-medium text-ink transition-colors hover:border-accent hover:text-accent"
                  >
                    <span>配置数据源</span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </section>
            </div>
          </>
        )}

        {(hasVisitedCatalog || view === 'catalog') && (
          <div className={view === 'catalog' ? '' : 'hidden'}>
            <CatalogView
              active={view === 'catalog'}
              networkEpoch={networkEpoch}
              sources={browsingSources}
              genres={genres}
              history={history}
              onPlay={(item) => handlePlay(item)}
              onOpenDetail={(item) => setDetailItem(item)}
              onGoSources={() => navigate('sources')}
            />
          </div>
        )}

        {view === 'bookmarks' && (
          <LibraryView
            mode="bookmarks"
            bookmarks={bookmarks}
            history={history}
            onPlay={handlePlay}
            onRemoveBookmark={(id) =>
              setBookmarks((prev) => prev.filter((b) => b.mediaId !== id))
            }
            onUpdateBookmarkStatus={(id, status) =>
              setBookmarks((prev) =>
                prev.map((b) => (b.mediaId === id ? { ...b, status } : b))
              )
            }
            onRemoveHistory={(id) =>
              setHistory((prev) => prev.filter((h) => h.mediaId !== id))
            }
            onClearHistory={() => setHistory([])}
            onGoDiscover={() => navigate('discover')}
          />
        )}

        {view === 'history' && (
          <LibraryView
            mode="history"
            bookmarks={bookmarks}
            history={history}
            onPlay={handlePlay}
            onRemoveBookmark={(id) =>
              setBookmarks((prev) => prev.filter((b) => b.mediaId !== id))
            }
            onUpdateBookmarkStatus={(id, status) =>
              setBookmarks((prev) =>
                prev.map((b) => (b.mediaId === id ? { ...b, status } : b))
              )
            }
            onRemoveHistory={(id) =>
              setHistory((prev) => prev.filter((h) => h.mediaId !== id))
            }
            onClearHistory={() => setHistory([])}
            onGoDiscover={() => navigate('discover')}
          />
        )}

        {view === 'sources' && (
          <SourceManagerView
            sources={sources}
            genres={genres}
            settings={settings}
            onUpdateSources={setSources}
            onUpdateGenres={setGenres}
            onUpdateSettings={setSettings}
            onRestoreBackup={handleRestoreBackup}
            onResetAll={handleResetAll}
          />
        )}

        {!desktop && player}
      </main>

      <Footer onNavigate={navigate} />

      <SearchModal
        open={searchOpen}
        sources={browsingSources}
        searchHistory={searchHistory}
        onClose={() => setSearchOpen(false)}
        onSaveSearchTerm={handleSaveSearchTerm}
        onClearSearchHistory={() => setSearchHistory([])}
        onPlay={(item) => handlePlay(item)}
        onOpenDetail={(item) => setDetailItem(item)}
      />

      <DetailModal
        item={detailItem}
        playbackControlsActive={detailPlaybackActive}
        onPlaybackControlsHost={setDetailControlsHost}
        sources={browsingSources}
        historyEntry={detailItem ? historyMap.get(detailItem.id) : undefined}
        bookmarkStatus={detailItem ? bookmarkMap.get(detailItem.id)?.status : undefined}
        skipConfig={
          detailItem
            ? skipConfigs[detailItem.id] || {
              introSeconds: settings.defaultSkipIntro,
              outroSeconds: settings.defaultSkipOutro,
            }
            : { introSeconds: 0, outroSeconds: 0 }
        }
        onClose={() => setDetailItem(null)}
        onPlay={handlePlay}
        onSwitchSourceItem={(nextItem) => setDetailItem(nextItem)}
        onSetBookmarkStatus={handleSetBookmarkStatus}
        onUpdateSkipConfig={handleUpdateSkipConfig}
      />
    </div>
    </div>
    </div>
  );
}
