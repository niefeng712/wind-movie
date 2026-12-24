import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Play } from 'lucide-react';
import { CatalogView } from './components/CatalogView';
import { DetailModal } from './components/DetailModal';
import { Footer } from './components/Footer';
import { HeroShowcase } from './components/HeroShowcase';
import { LibraryView } from './components/LibraryView';
import { Navbar } from './components/Navbar';
import { PlayerView } from './components/PlayerView';
import { PosterCard } from './components/PosterCard';
import { SearchModal } from './components/SearchModal';
import { SourceManagerView } from './components/SourceManagerView';
import {
  CURATED_CATALOG,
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
  dedupeMediaItems,
  fetchAggregatedMacCmsCatalog,
  isRealMacCmsSource,
  isTauriRuntime,
  tauriDownloadAndInstall,
} from './services/vodAdapter';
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
}

export default function App() {
  const [view, setView] = useState<AppView>('discover');
  const [previousView, setPreviousView] = useState<AppView>('discover');
  const [heroIndex, setHeroIndex] = useState(0);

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
  const [playback, setPlayback] = useState<ActivePlayback | null>(null);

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

  // Auto-check for desktop updates once on startup
  const [autoUpdate, setAutoUpdate] = useState<{
    version: string;
    downloadUrl: string;
  } | null>(null);
  const [autoUpdating, setAutoUpdating] = useState(false);
  const [autoUpdateErr, setAutoUpdateErr] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const currentVersion = '3.0.3';
    const isNewer = (latest: string, current: string) => {
      const a = latest.split('.').map((n) => parseInt(n, 10) || 0);
      const b = current.split('.').map((n) => parseInt(n, 10) || 0);
      for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        if ((a[i] || 0) > (b[i] || 0)) return true;
        if ((a[i] || 0) < (b[i] || 0)) return false;
      }
      return false;
    };
    const controller = new AbortController();
    fetch('https://api.github.com/repos/niefeng712/wind-movie/releases/latest', {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          data: {
            tag_name?: string;
            assets?: { name: string; browser_download_url: string }[];
          } | null
        ) => {
          if (!data || controller.signal.aborted) return;
          const latest = (data.tag_name || '').replace(/^v/i, '').trim();
          if (!latest || !isNewer(latest, currentVersion)) return;
          const assets = Array.isArray(data.assets) ? data.assets : [];
          const ua = navigator.userAgent.toLowerCase();
          const url = ua.includes('mac')
            ? assets.find((a) => a.name.endsWith('.dmg'))?.browser_download_url
            : assets.find((a) => a.name.endsWith('-setup.exe'))?.browser_download_url;
          if (url) setAutoUpdate({ version: latest, downloadUrl: url });
        }
      )
      .catch(() => {
        // Silent ignore on startup check failure
      });
    return () => controller.abort();
  }, []);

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
  const macCmsSources = useMemo(
    () => sources.filter(isRealMacCmsSource),
    [sources]
  );
  const [discoverRemoteItems, setDiscoverRemoteItems] = useState<MediaItem[]>([]);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discoverRefreshTick, setDiscoverRefreshTick] = useState(0);

  useEffect(() => {
    if (macCmsSources.length === 0) {
      setDiscoverRemoteItems([]);
      setDiscoverError(null);
      setDiscoverLoading(false);
      return;
    }
    const controller = new AbortController();
    setDiscoverLoading(true);
    setDiscoverError(null);
    fetchAggregatedMacCmsCatalog(macCmsSources, 1, controller.signal)
      .then((res) => {
        setDiscoverRemoteItems(dedupeMediaItems(res.items));
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setDiscoverError(err instanceof Error ? err.message : '读取导入源失败');
        setDiscoverRemoteItems([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiscoverLoading(false);
      });
    return () => controller.abort();
  }, [macCmsSources, discoverRefreshTick]);

  const usingRemoteDiscover = macCmsSources.length > 0 && discoverRemoteItems.length > 0;
  const discoverPool = usingRemoteDiscover ? discoverRemoteItems : CURATED_CATALOG;

  const featuredItems = useMemo(() => {
    if (usingRemoteDiscover) {
      return discoverRemoteItems.slice(0, 4);
    }
    return CURATED_CATALOG.filter((i) => i.featured);
  }, [usingRemoteDiscover, discoverRemoteItems]);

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
    setView(nextView);
    setDetailItem(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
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
      setDetailItem(null);
      setPlayback({
        item,
        lineId: targetLineId,
        episodeId: targetEpId,
        resumeTime,
      });
      setView('player');
      window.scrollTo({ top: 0, behavior: 'instant' });
    },
    [historyMap, view]
  );

  const handleSwitchSourceItem = useCallback(
    (nextItem: MediaItem, preferredEpisodeIndex: number, resumeTimeSec: number) => {
      // Prefer an HLS line that covers the current episode index, falling back to first playable line
      const preferredLine =
        nextItem.lines.find(
          (l) => l.format === 'hls' && l.episodes.length > preferredEpisodeIndex
        ) ||
        nextItem.lines.find((l) => l.format === 'hls') ||
        nextItem.lines[0];

      const epIdx = preferredLine
        ? Math.min(Math.max(0, preferredEpisodeIndex), preferredLine.episodes.length - 1)
        : 0;
      const targetEpisode = preferredLine?.episodes[epIdx];

      setPlayback({
        item: nextItem,
        lineId: preferredLine?.id,
        episodeId: targetEpisode?.id,
        resumeTime: resumeTimeSec > 5 ? resumeTimeSec : 0,
      });
    },
    []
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
    if (Array.isArray(payload.genres) && payload.genres.length > 0) {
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

  const enabledSourceCount = useMemo(
    () => sources.filter((s) => s.enabled).length,
    [sources]
  );

  return (
    <div className="flex min-h-screen flex-col bg-canvas text-ink">
      <Navbar
        activeView={view}
        onNavigate={navigate}
        onOpenSearch={() => setSearchOpen(true)}
      />

      {autoUpdate && (
        <div className="border-b border-accent/30 bg-accent/10 px-5 py-2 text-xs">
          <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink tabular-nums">
              发现新版本 v{autoUpdate.version}
              {autoUpdateErr ? ` · ${autoUpdateErr}` : ' · 覆盖安装保留全部本地数据'}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={autoUpdating}
                onClick={async () => {
                  setAutoUpdating(true);
                  setAutoUpdateErr(null);
                  try {
                    await tauriDownloadAndInstall(autoUpdate.downloadUrl);
                    setAutoUpdate(null);
                  } catch (err) {
                    setAutoUpdateErr(err instanceof Error ? err.message : '更新失败');
                  } finally {
                    setAutoUpdating(false);
                  }
                }}
                className="cursor-pointer rounded-md bg-accent px-3 py-1 font-semibold text-accent-ink hover:opacity-90 disabled:opacity-50"
              >
                {autoUpdating ? '正在下载安装...' : '一键更新'}
              </button>
              <button
                type="button"
                onClick={() => setAutoUpdate(null)}
                className="cursor-pointer px-2 py-1 text-ink-muted hover:text-ink"
              >
                忽略
              </button>
            </div>
          </div>
        </div>
      )}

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
              {/* Continue Watching */}
              {history.length > 0 && (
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
                    {history.slice(0, 4).map((h) => {
                      const media =
                        h.mediaSnapshot ||
                        CURATED_CATALOG.find((c) => c.id === h.mediaId);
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

              {/* Primary Curated / Imported Shelf */}
              <section>
                {macCmsSources.length > 0 && discoverError && !usingRemoteDiscover && (
                  <div
                    role="alert"
                    className="mb-6 flex flex-col justify-between gap-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3.5 text-xs sm:flex-row sm:items-center"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="font-semibold text-rose-600 dark:text-rose-300">
                        连接导入源失败，暂显示内置演示影片
                      </p>
                      <p className="break-all text-rose-600/90 dark:text-rose-200/80">
                        {discoverError}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setDiscoverRefreshTick((t) => t + 1)}
                        className="cursor-pointer rounded-lg bg-accent px-3.5 py-1.5 font-semibold text-accent-ink hover:opacity-90"
                      >
                        重试连接
                      </button>
                      <button
                        type="button"
                        onClick={() => navigate('sources')}
                        className="cursor-pointer rounded-lg border border-hairline bg-surface px-3.5 py-1.5 font-medium text-ink hover:bg-surface-hover"
                      >
                        前往源管理测速
                      </button>
                    </div>
                  </div>
                )}

                <div className="mb-6 flex items-end justify-between gap-4">
                  <div>
                    <h2 className="font-display text-2xl font-bold tracking-tight text-ink">
                      {usingRemoteDiscover ? '最新上架' : '本周精选'}
                    </h2>
                    <p className="mt-1 text-xs text-ink-muted tabular-nums">
                      {usingRemoteDiscover
                        ? `数据来源：${macCmsSources.map((s) => s.name).join('、')} · 已加载 ${discoverRemoteItems.length} 部影片`
                        : discoverLoading
                          ? `正在从 ${macCmsSources.map((s) => s.name).join('、')} 加载最新影片...`
                          : discoverError
                            ? `读取导入源失败（${discoverError}），暂显示内置演示影片`
                            : '内置多线路高清 HLS 影片，导入苹果CMS源后将自动切换为你的源数据'}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    {discoverError && (
                      <button
                        type="button"
                        onClick={() => setDiscoverRefreshTick((t) => t + 1)}
                        className="cursor-pointer text-xs font-medium text-accent hover:underline"
                      >
                        重试
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => navigate('catalog')}
                      className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-ink-muted transition-colors hover:text-accent"
                    >
                      <span>进入片库</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-x-5 gap-y-8 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                  {discoverPool.slice(0, usingRemoteDiscover ? 10 : 5).map((item) => {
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

              {/* Secondary Shelf */}
              {discoverPool.length > (usingRemoteDiscover ? 10 : 5) && (
                <section>
                  <div className="mb-6 flex items-end justify-between">
                    <div>
                      <h2 className="font-display text-2xl font-bold tracking-tight text-ink">
                        {usingRemoteDiscover ? '更多推荐' : '剧集与典藏短片'}
                      </h2>
                      <p className="mt-1 text-xs text-ink-muted">
                        {usingRemoteDiscover
                          ? `来自 ${macCmsSources.map((s) => s.name).join('、')} 的更多影片`
                          : '可体验选集正倒序切换、自动连播、片头片尾跳过与本地弹幕笔记'}
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {discoverPool
                      .slice(usingRemoteDiscover ? 10 : 5, usingRemoteDiscover ? 19 : undefined)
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
                    基于原小猫影视核心思路重构升级：支持 Windows / macOS / Android / iOS 四端自动打包发布，默认直连播放无需 VPN，网页端遇到跨域限制时可一键切换内置跨域中转，并支持实时延迟测速、并发容错搜索与配置备份。当前已启用 {enabledSourceCount} 个数据源。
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

        {view === 'catalog' && (
          <CatalogView
            sources={sources}
            genres={genres}
            history={history}
            onPlay={(item) => handlePlay(item)}
            onOpenDetail={(item) => setDetailItem(item)}
            onGoSources={() => navigate('sources')}
          />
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

        {view === 'player' && playback && (
          <PlayerView
            item={playback.item}
            sources={sources}
            initialLineId={playback.lineId}
            initialEpisodeId={playback.episodeId}
            initialResumeTime={playback.resumeTime}
            isBookmarked={bookmarkMap.has(playback.item.id)}
            skipConfig={
              skipConfigs[playback.item.id] || {
                introSeconds: settings.defaultSkipIntro,
                outroSeconds: settings.defaultSkipOutro,
              }
            }
            settings={settings}
            danmakuNotes={danmakuNotes}
            onBack={() => navigate(previousView)}
            onToggleBookmark={handleToggleBookmark}
            onUpdateSkipConfig={handleUpdateSkipConfig}
            onSaveHistory={handleSaveHistory}
            onAddDanmaku={handleAddDanmaku}
            onSwitchSourceItem={handleSwitchSourceItem}
          />
        )}
      </main>

      <Footer onNavigate={navigate} />

      <SearchModal
        open={searchOpen}
        sources={sources}
        searchHistory={searchHistory}
        onClose={() => setSearchOpen(false)}
        onSaveSearchTerm={handleSaveSearchTerm}
        onClearSearchHistory={() => setSearchHistory([])}
        onPlay={(item) => handlePlay(item)}
        onOpenDetail={(item) => setDetailItem(item)}
      />

      <DetailModal
        item={detailItem}
        sources={sources}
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
  );
}
