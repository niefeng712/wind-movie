import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import {
  BUILTIN_SOURCE_ID,
  CURATED_CATALOG,
  getDynamicYearOptions,
} from '../data/catalog';
import {
  dedupeMediaItems,
  CategoryLoadError,
  clearCatalogPageCache,
  clearSourceFailure,
  fetchAggregatedMacCmsCatalog,
  fetchRemoteCatalog,
  fetchSourceCategories,
  findMatchingTypeIdsDetailed,
  isRealMacCmsSource,
  matchesCatalogFilters,
  normalizeMediaTitle,
  scanCatalogWithFilters,
  type AggregatedCatalogResult,
  type FailedSourceInfo,
  type SourceTotalBreakdown,
  type ScanCatalogResult,
} from '../services/vodAdapter';
import type { MediaItem, VodSource, WatchHistoryItem } from '../types/movie';
import { PosterCard } from './PosterCard';

interface CatalogViewProps {
  networkEpoch: number;
  sources: VodSource[];
  genres: string[];
  history: WatchHistoryItem[];
  onPlay: (item: MediaItem) => void;
  onOpenDetail: (item: MediaItem) => void;
  active?: boolean;
  onGoSources?: () => void;
}

type SortKey = 'default' | 'latest' | 'rating' | 'year' | 'title';

const CHANNEL_OPTIONS = ['全部', '电影', '剧集', '动漫', '综艺', '纪录片', '短剧', '体育'];
const PARENT_CHANNELS: Record<string, string> = {
  电影: '电影', 电影片: '电影', 连续剧: '剧集', 电视剧: '剧集', 剧集: '剧集',
  动漫: '动漫', 动漫片: '动漫', 综艺: '综艺', 综艺片: '综艺',
  短剧: '短剧', 短剧大全: '短剧', 体育: '体育', 体育赛事: '体育',
};
const REGION_OPTIONS = [
  '全部',
  '中国大陆',
  '中国香港',
  '中国台湾',
  '美国',
  '日本',
  '韩国',
  '英国',
  '法国',
  '荷兰',
  '其他',
];
const LANG_OPTIONS = ['全部', '国语', '粤语', '英语', '日语', '韩语', '无对白', '其他'];

const PREFETCH_AHEAD_STANDARD = 2;
const PREFETCH_AHEAD_DEEP = 1;
const PREFETCH_DELAY_MS = 320;

function getMediaDedupeKey(item: MediaItem): string {
  const normTitle = normalizeMediaTitle(item.title);
  return normTitle
    ? `${normTitle}::${item.year > 0 ? item.year : (item.region || '').trim()}`
    : item.id;
}

interface CachedPageEntry {
  items: MediaItem[];
  matchedChannelByTypeId: boolean;
  matchedGenreByTypeId: boolean;
}

interface QueryCacheSnapshot {
  pages: Map<number, CachedPageEntry>;
  total: number;
  pageCount: number;
  sourceTotals: SourceTotalBreakdown[];
  nextScanPage: number;
  scannedPages: number;
  scanExhausted: boolean;
  filtered: {
    buffer: MediaItem[];
    seenIds: Set<string>;
    seenKeys: Set<string>;
    result: ScanCatalogResult | null;
  };
  aggregate: {
    buffer: MediaItem[];
    seen: Set<string>;
    next: number;
    exhausted: boolean;
    lastPage: number;
    channel: boolean;
    genre: boolean;
  };
}

type PageToken = number | 'ellipsis-left' | 'ellipsis-right';

function buildPageTokens(current: number, total: number): PageToken[] {
  if (total <= 9) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }

  const start = current <= 4 ? 2 : Math.max(2, current - 2);
  const end =
    current <= 4
      ? Math.min(total - 1, 6)
      : current >= total - 3
        ? total - 1
        : Math.min(total - 1, current + 2);

  const tokens: PageToken[] = [1];
  if (start > 2) tokens.push('ellipsis-left');
  for (let p = start; p <= end; p++) tokens.push(p);
  if (end < total - 1) tokens.push('ellipsis-right');
  tokens.push(total);
  return tokens;
}

function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function FilterRow({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-start sm:gap-4">
      <span className="w-12 shrink-0 pt-1 text-xs font-medium text-ink-subtle">
        {label}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {options.map((opt) => {
          const active = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(opt.value)}
              className={`max-w-full cursor-pointer break-all rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${active
                  ? 'bg-accent font-semibold text-accent-ink'
                  : 'text-ink-muted hover:bg-surface-hover hover:text-ink'
                }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function CatalogView({
  networkEpoch,
  sources,
  genres,
  history,
  onPlay,
  onOpenDetail,
  active = true,
  onGoSources,
}: CatalogViewProps) {
  const macCmsSources = useMemo(
    () => sources.filter(isRealMacCmsSource),
    [sources]
  );

  // Dropdown ONLY contains 風之精选 · 开源影院 and individual imported AppleCMS sources
  const dropdownSources = useMemo(() => {
    const curatedEntry = sources.find((s) => s.id === BUILTIN_SOURCE_ID) || {
      id: BUILTIN_SOURCE_ID,
      name: '風之精选 · 开源影院',
      type: 'builtin' as const,
    };
    return [
      { id: curatedEntry.id, name: curatedEntry.name },
      ...macCmsSources.map((s) => ({ id: s.id, name: s.name })),
    ];
  }, [sources, macCmsSources]);

  const [currentYear, setCurrentYear] = useState(() => new Date().getFullYear());
  useEffect(() => {
    const syncYear = () => {
      const y = new Date().getFullYear();
      setCurrentYear((prev) => (prev === y ? prev : y));
    };
    const now = new Date();
    const nextJan1 = new Date(now.getFullYear() + 1, 0, 1, 0, 0, 1).getTime();
    const msUntilRollover = nextJan1 - now.getTime();
    const timer =
      msUntilRollover > 0 && msUntilRollover <= 2_147_483_647
        ? setTimeout(syncYear, msUntilRollover)
        : undefined;
    window.addEventListener('focus', syncYear);
    document.addEventListener('visibilitychange', syncYear);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', syncYear);
      document.removeEventListener('visibilitychange', syncYear);
    };
  }, []);

  const yearOptions = useMemo(() => getDynamicYearOptions(currentYear), [currentYear]);
  const genreOptions = useMemo(() => ['全部', ...genres], [genres]);

  const [selectedSourceId, setSelectedSourceId] = useState<string>(BUILTIN_SOURCE_ID);
  const [filtersExpanded, setFiltersExpanded] = useState(true);

  const [channel, setChannel] = useState('全部');
  const [genre, setGenre] = useState('全部');
  const [region, setRegion] = useState('全部');
  const [year, setYear] = useState('全部');
  const [language, setLanguage] = useState('全部');
  const [nativeSelection, setNativeSelection] = useState('');
  const remoteTypeId = channel === '全部' ? nativeSelection : '';
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [page, setPage] = useState(1);

  const [remoteItems, setRemoteItems] = useState<MediaItem[]>([]);
  const [remoteCategories, setRemoteCategories] = useState<{ id: string; name: string }[] | null>(null);
  const [matchedChannelByTypeId, setMatchedChannelByTypeId] = useState(false);
  const [matchedGenreByTypeId, setMatchedGenreByTypeId] = useState(false);
  const [remoteTotal, setRemoteTotal] = useState(0);
  const [sourceTotals, setSourceTotals] = useState<SourceTotalBreakdown[]>([]);
  const [pageCount, setPageCount] = useState(1);
  const [jumpPageInput, setJumpPageInput] = useState('');

  // Sequential page cache & background preloader state
  const [cachedPages, setCachedPages] = useState<number[]>([]);
  const [prefetchingPage, setPrefetchingPage] = useState<number | null>(null);
  const [scannedPages, setScannedPages] = useState(0);
  const [scanExhausted, setScanExhausted] = useState(false);

  const pageCacheRef = useRef<Map<number, CachedPageEntry>>(new Map());
  const queryCacheRef = useRef<Map<string, QueryCacheSnapshot>>(new Map());
  const cacheKeyRef = useRef('');
  const foregroundAbortRef = useRef<AbortController | null>(null);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const deepSeenIdsRef = useRef<Set<string>>(new Set());
  const deepNextScanPageRef = useRef(1);
  const deepExhaustedRef = useRef(false);
  const deepBufferRef = useRef<MediaItem[]>([]);
  const deepSeenKeysRef = useRef<Set<string>>(new Set());
  const deepResultRef = useRef<ScanCatalogResult | null>(null);

  // Overflow buffer for aggregated pages so cross-source deduping never leaves short pages (e.g. 66/79 instead of 80)
  const aggBufferRef = useRef<MediaItem[]>([]);
  const aggSeenKeysRef = useRef<Set<string>>(new Set());
  const aggNextBatchPageRef = useRef(1);
  const aggExhaustedRef = useRef(false);
  const aggHighestEmittedPageRef = useRef(0);
  const aggLastMatchedChannelRef = useRef(false);
  const aggLastMatchedGenreRef = useRef(false);
  const streamTotalsRef = useRef<Map<string, SourceTotalBreakdown>>(new Map());

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedSources, setFailedSources] = useState<FailedSourceInfo[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  const syncCachedPages = () => {
    const sorted = Array.from(pageCacheRef.current.keys()).sort((a, b) => a - b);
    setCachedPages(sorted);
  };

  useEffect(() => {
    if (!dropdownSources.some((s) => s.id === selectedSourceId)) {
      setSelectedSourceId(BUILTIN_SOURCE_ID);
    }
  }, [dropdownSources, selectedSourceId]);

  useEffect(() => {
    if (genre !== '全部' && !genres.includes(genre)) {
      setGenre('全部');
    }
  }, [genres, genre]);

  useEffect(() => {
    return () => {
      foregroundAbortRef.current?.abort();
      prefetchAbortRef.current?.abort();
    };
  }, []);

  const isHomeAggregate = selectedSourceId === BUILTIN_SOURCE_ID;
  const activeRemoteSource = useMemo(
    () => (isHomeAggregate ? undefined : macCmsSources.find((s) => s.id === selectedSourceId)),
    [isHomeAggregate, macCmsSources, selectedSourceId]
  );

  const shouldUseRemote = macCmsSources.length > 0;
  // Detail pages frequently omit the class list. Load the index independently,
  // without holding up the unfiltered first page or replacing the channel row.
  useEffect(() => {
    setRemoteCategories(null);
    if (!activeRemoteSource) return;
    const controller = new AbortController();
    fetchSourceCategories(activeRemoteSource, controller.signal).then(cats => {
      if (!controller.signal.aborted) setRemoteCategories(cats);
    });
    return () => controller.abort();
  }, [activeRemoteSource, refreshTick]);

  const hasChannelFilter = channel !== '全部' || genre !== '全部';
  const waitingForIndex = !!activeRemoteSource && hasChannelFilter && !remoteTypeId && !remoteCategories;
  const singleMatch = findMatchingTypeIdsDetailed(remoteCategories || [], channel, genre);
  const needsLocalScan = !!activeRemoteSource && !waitingForIndex && (
    (channel !== '全部' && !singleMatch.matchedChannel) ||
    (genre !== '全部' && (!!remoteTypeId || !singleMatch.matchedGenre))
  );
  const isDeepFilterActive = needsLocalScan || region !== '全部' || year !== '全部' || language !== '全部';

  const activeSourcesForQuery = useMemo(
    () => (isHomeAggregate ? macCmsSources : activeRemoteSource ? [activeRemoteSource] : []),
    [isHomeAggregate, macCmsSources, activeRemoteSource]
  );

  const queryKey = useMemo(
    () =>
      JSON.stringify({
        selectedSourceId,
        sourceKeys: activeSourcesForQuery.map((s) => [s.id, s.url, s.useProxy, s.apiRoute ?? 'auto', s.backupUrls, s.format]),
        channel,
        genre,
        region,
        year,
        language,
        remoteTypeId,
        refreshTick,
        networkEpoch,
        isDeepFilterActive,
      }),
    [
      selectedSourceId,
      activeSourcesForQuery,
      channel,
      genre,
      region,
      year,
      language,
      remoteTypeId,
      refreshTick,
      networkEpoch,
      isDeepFilterActive,
    ]
  );

  const aggTargetPageSize = 80;

  const fetchStandardPage = async (
    targetPage: number,
    signal: AbortSignal,
    onFirstItems?: (
      items: MediaItem[],
      meta?: { total: number; pageCount: number; sourceTotals: SourceTotalBreakdown[] }
    ) => void,
    onPartialResult?: (partial: AggregatedCatalogResult) => void
  ) => {
    if (isHomeAggregate || (!remoteTypeId && hasChannelFilter)) {
      // Keep the page stride stable even while individual sources are cooling down.
      return fetchAggregatedMacCmsCatalog(activeSourcesForQuery, targetPage, signal, {
        channel,
        genre,
        onFirstItems,
        onPartialResult,
      });
    }

    if (remoteTypeId) {
      return scanCatalogWithFilters(activeSourcesForQuery, { channel, genre, region, year, language }, {
        startPage: targetPage, explicitTypeId: remoteTypeId, maxRounds: 1, pagesPerSourcePerRound: 1,
        signal, onPartialResult,
      });
    }

    const res = await fetchRemoteCatalog(
      activeRemoteSource!,
      { page: targetPage },
      signal
    );
    return {
      ...res,
      sourceTotals: [
        {
          id: activeRemoteSource!.id,
          name: activeRemoteSource!.name,
          total: res.total,
        },
      ],
      failedSources: undefined,
      matchedByTypeId: false,
      matchedChannelByTypeId: false,
      matchedGenreByTypeId: false,
    };
  };

  /**
   * Pulls enough upstream aggregate batches to emit an exact full page (e.g. 80 unique items)
   * after cross-source deduplication, storing overflow items for the next page.
   */
  const fetchBufferedAggregatePage = async (
    targetPage: number,
    signal: AbortSignal,
    onFirstItems?: (
      items: MediaItem[],
      meta?: { total: number; pageCount: number; sourceTotals: SourceTotalBreakdown[] }
    ) => void,
    onPartialResult?: (partial: AggregatedCatalogResult) => void,
    background = false
  ): Promise<AggregatedCatalogResult & { fetchedAny: boolean }> => {
    // A logical page may contain several upstream pages. Build missing logical
    // pages in order on a jump, retaining their overflow and deduplication state.
    while (targetPage > aggHighestEmittedPageRef.current + 1) {
      const missingPage = aggHighestEmittedPageRef.current + 1;
      const filled = await fetchBufferedAggregatePage(missingPage, signal, undefined, undefined, background);
      signal.throwIfAborted();
      pageCacheRef.current.set(missingPage, filled);
      syncCachedPages();
      if (aggExhaustedRef.current && !aggBufferRef.current.length) return filled;
    }

    const workingBuffer = [...aggBufferRef.current];
    const workingSeen = new Set(aggSeenKeysRef.current);
    let nextBatchPage = aggNextBatchPageRef.current;
    let exhausted = aggExhaustedRef.current;

    let latestCategories: { id: string; name: string }[] = [];
    let latestTotal = 0;
    let latestSourceTotals: SourceTotalBreakdown[] = [];
    let matchedChannel = aggLastMatchedChannelRef.current;
    let matchedGenre = aggLastMatchedGenreRef.current;
    const roundFailed = new Map<string, FailedSourceInfo>();
    let fetchedAny = false;

    let rounds = 0;
    while (
      workingBuffer.length < aggTargetPageSize &&
      !exhausted
    ) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

      let res: Awaited<ReturnType<typeof fetchStandardPage>>;
      try {
        res = await fetchStandardPage(
          nextBatchPage,
          signal,
          rounds === 0 && workingBuffer.length === 0 ? onFirstItems : undefined,
          rounds === 0 && workingBuffer.length === 0 ? onPartialResult : undefined
        );
      } catch (err) {
        if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          throw err;
        }
        // Keep already-collected items if a later refill round fails (e.g. proxy toggle / rate limit)
        if (workingBuffer.length > 0 || fetchedAny) {
          if (err instanceof CategoryLoadError) {
            if (background) throw err;
            err.failures.forEach(f => roundFailed.set(f.id, f));
          }
          break;
        }
        throw err;
      }
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

      if (background && (!isHomeAggregate || hasChannelFilter) && res.failedSources?.length) {
        throw new Error('分类尚未完整加载');
      }

      fetchedAny = true;
      rounds += 1;
      nextBatchPage += 1;

      // A later page from this source cannot fill an earlier missing category.
      res.sourceTotals.forEach(({ id }) => {
        if (!roundFailed.get(id)?.retryPage) roundFailed.delete(id);
      });
      if (res.failedSources && res.failedSources.length > 0) {
        res.failedSources.forEach((fs) => {
          roundFailed.set(fs.id, fs);
        });
      }

      if (res.categories.length > 0) latestCategories = res.categories;
      if (res.sourceTotals.length > 0) {
        const merged = new Map<string, SourceTotalBreakdown>();
        latestSourceTotals.forEach((st) => merged.set(st.id, st));
        res.sourceTotals.forEach((st) => {
          const prev = merged.get(st.id);
          if (!prev || st.total > prev.total) {
            merged.set(st.id, st);
          }
        });
        latestSourceTotals = Array.from(merged.values());
        const mergedSum = latestSourceTotals.reduce((acc, st) => acc + st.total, 0);
        if (mergedSum > 0) latestTotal = Math.max(latestTotal, mergedSum);
      }
      if (res.total > 0) latestTotal = Math.max(latestTotal, res.total);
      matchedChannel = res.matchedChannelByTypeId;
      matchedGenre = res.matchedGenreByTypeId;

      const filteredBatch =
        isHomeAggregate && (channel !== '全部' || genre !== '全部')
          ? res.items.filter((item) =>
            matchesCatalogFilters(
              item,
              { channel, genre, region: '全部', year: '全部', language: '全部' },
              {
                channel: res.matchedChannelByTypeId,
                genre: res.matchedGenreByTypeId,
              }
            )
          )
          : res.items;

      filteredBatch.forEach((item) => {
        const key = isHomeAggregate ? getMediaDedupeKey(item) : item.id;
        if (!workingSeen.has(key)) {
          workingSeen.add(key);
          workingBuffer.push(item);
        }
      });

      if (
        (!hasChannelFilter && res.items.length === 0) ||
        nextBatchPage > res.pageCount
      ) {
        exhausted = true;
      }
    }

    const pageItems = workingBuffer.slice(0, aggTargetPageSize);
    const overflow = workingBuffer.slice(aggTargetPageSize);

    // Commit buffer only after completing without abort
    aggBufferRef.current = overflow;
    aggSeenKeysRef.current = workingSeen;
    aggNextBatchPageRef.current = nextBatchPage;
    aggExhaustedRef.current = exhausted;
    aggHighestEmittedPageRef.current = targetPage;
    aggLastMatchedChannelRef.current = matchedChannel;
    aggLastMatchedGenreRef.current = matchedGenre;

    return {
      items: pageItems,
      categories: latestCategories,
      page: targetPage,
      pageCount: exhausted
        ? targetPage + Math.ceil(overflow.length / aggTargetPageSize)
        : Math.max(targetPage + Math.ceil(overflow.length / aggTargetPageSize) + 1,
          isHomeAggregate ? 1 : Math.ceil(latestTotal / aggTargetPageSize)),
      total: latestTotal,
      sourceTotals: latestSourceTotals,
      failedSources: roundFailed.size > 0 ? Array.from(roundFailed.values()) : undefined,
      matchedByTypeId: matchedChannel || matchedGenre,
      matchedChannelByTypeId: matchedChannel,
      matchedGenreByTypeId: matchedGenre,
      fetchedAny,
    };
  };

  // A scan round can return many categories and sources at once. Keep every
  // overflow item for later logical pages instead of displaying or dropping it.
  const fetchBufferedFilteredPage = async (
    targetPage: number,
    signal: AbortSignal,
    maxRounds: number,
    onProgress?: (info: { items: MediaItem[]; scannedPages: number }) => void,
    background = false
  ): Promise<ScanCatalogResult> => {
    // A retry clears the scan cursor and its overflow. Rebuild preceding
    // logical pages in order before requesting the user's current page.
    while (targetPage > pageCacheRef.current.size + 1) {
      const missingPage = pageCacheRef.current.size + 1;
      const filled = await fetchBufferedFilteredPage(missingPage, signal, maxRounds, undefined, background);
      signal.throwIfAborted();
      pageCacheRef.current.set(missingPage, filled);
      syncCachedPages();
      if (filled.exhausted || filled.failedSources?.length) return filled;
    }
    const buffer = [...deepBufferRef.current];
    const seenIds = new Set(deepSeenIdsRef.current);
    const seenKeys = new Set(deepSeenKeysRef.current);
    let result = deepResultRef.current;
    let nextScanPage = deepNextScanPageRef.current;
    let exhausted = deepExhaustedRef.current;
    const failed = new Map<string, FailedSourceInfo>();
    while (buffer.length < aggTargetPageSize && !exhausted) {
      const scanned = result?.scannedPages ?? 0;
      const next = await scanCatalogWithFilters(
        activeSourcesForQuery, { channel, genre, region, year, language },
        {
          startPage: nextScanPage,
          explicitTypeId: !isHomeAggregate && remoteTypeId ? remoteTypeId : undefined,
          targetCount: aggTargetPageSize - buffer.length,
          maxRounds,
          existingIds: seenIds,
          signal,
          onProgress: info => {
            if (signal.aborted) return;
            const preview = [...buffer];
            const keys = new Set(seenKeys);
            for (const item of info.items) {
              const key = isHomeAggregate ? getMediaDedupeKey(item) : item.id;
              if (!keys.has(key)) { keys.add(key); preview.push(item); }
            }
            onProgress?.({ items: preview.slice(0, aggTargetPageSize), scannedPages: scanned + info.scannedPages });
          },
        }
      );
      signal.throwIfAborted();
      if (background && next.failedSources?.length) throw new Error('分类尚未完整加载');
      next.failedSources?.forEach(f => failed.set(f.id, f));
      if (next.nextPage <= nextScanPage) throw new Error('筛选扫描未继续，请刷新后重试');
      nextScanPage = next.nextPage;
      exhausted = next.exhausted;
      for (const item of next.items) {
        seenIds.add(item.id);
        const key = isHomeAggregate ? getMediaDedupeKey(item) : item.id;
        if (!seenKeys.has(key)) { seenKeys.add(key); buffer.push(item); }
      }
      result = { ...next, failedSources: failed.size ? [...failed.values()] : undefined,
        scannedPages: scanned + next.scannedPages };
    }
    signal.throwIfAborted();
    if (!result) throw new Error('筛选结果不可用，请重试');
    const items = buffer.slice(0, aggTargetPageSize);
    const overflow = buffer.slice(aggTargetPageSize);
    deepBufferRef.current = overflow;
    deepSeenIdsRef.current = seenIds;
    deepSeenKeysRef.current = seenKeys;
    deepNextScanPageRef.current = result.nextPage;
    deepExhaustedRef.current = result.exhausted;
    deepResultRef.current = result;
    return { ...result, items, page: targetPage, exhausted: result.exhausted && !overflow.length };
  };

  // Recheck only failed feeds. Keep showing the working catalog until a feed recovers.
  const retryStep = useRef(0);
  useEffect(() => {
    retryStep.current = 0;
    queryCacheRef.current.clear();
  }, [networkEpoch]);

  const wasActive = useRef(active);
  useEffect(() => {
    const returning = active && !wasActive.current;
    wasActive.current = active;
    if (!active || !shouldUseRemote || loading) return;
    if (!error && !failedSources.length) {
      retryStep.current = 0;
      return;
    }
    const failed = new Map(failedSources.map(f => [f.id, f.retryPage]));
    const targets = activeSourcesForQuery.filter(s => failed.size ? failed.has(s.id) : !!error);
    if (!targets.length) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(retry, [15000, 30000, 60000, 120000, 300000][retryStep.current]);
    };
    async function retry() {
      if (running || controller.signal.aborted) return;
      clearTimeout(timer);
      if (document.hidden || navigator.onLine === false) {
        schedule();
        return;
      }
      running = true;
      retryStep.current = Math.min(4, retryStep.current + 1);
      const checks = await Promise.allSettled(targets.map(async source => {
        clearSourceFailure(source);
        const request = failed.get(source.id);
        const result = await fetchRemoteCatalog(source, { page: 1, ...request, fresh: true }, controller.signal);
        // A valid filtered page can be empty, including at the end of a category.
        return !!request || result.items.length > 0;
      }));
      if (controller.signal.aborted) return;
      running = false;
      if (checks.some(check => check.status === 'fulfilled' && check.value)) {
        queryCacheRef.current.clear();
        setRefreshTick(t => t + 1);
      } else {
        schedule();
      }
    }
    const resume = () => { if (!document.hidden) void retry(); };
    document.addEventListener('visibilitychange', resume);
    if (returning) void retry();
    else schedule();
    return () => {
      clearTimeout(timer);
      controller.abort();
      document.removeEventListener('visibilitychange', resume);
    };
  }, [active, shouldUseRemote, activeSourcesForQuery, loading, failedSources, error, queryKey]);

  // Foreground fetch effect for active page (instant from cache if preloaded)
  useEffect(() => {
    foregroundAbortRef.current?.abort();
    prefetchAbortRef.current?.abort();
    setPrefetchingPage(null);

    if (cacheKeyRef.current !== queryKey) {
      // Save current query snapshot before switching so returning to it is instant
      if (cacheKeyRef.current && pageCacheRef.current.size > 0 && !failedSources.length && !error) {
        queryCacheRef.current.set(cacheKeyRef.current, {
          pages: new Map(pageCacheRef.current),
          total: remoteTotal,
          pageCount,
          sourceTotals,
          nextScanPage: deepNextScanPageRef.current,
          scannedPages,
          scanExhausted: deepExhaustedRef.current,
          filtered: {
            buffer: deepBufferRef.current, seenIds: deepSeenIdsRef.current,
            seenKeys: deepSeenKeysRef.current, result: deepResultRef.current,
          },
          aggregate: {
            buffer: aggBufferRef.current, seen: aggSeenKeysRef.current,
            next: aggNextBatchPageRef.current, exhausted: aggExhaustedRef.current,
            lastPage: aggHighestEmittedPageRef.current,
            channel: aggLastMatchedChannelRef.current, genre: aggLastMatchedGenreRef.current,
          },
        });
        if (queryCacheRef.current.size > 12) {
          queryCacheRef.current.delete(queryCacheRef.current.keys().next().value!);
        }
      }

      cacheKeyRef.current = queryKey;
      const restored = queryCacheRef.current.get(queryKey);
      if (restored) {
        queryCacheRef.current.delete(queryKey);
        pageCacheRef.current = new Map(restored.pages);
        setFailedSources([]);
        setRemoteTotal(restored.total);
        setPageCount(restored.pageCount);
        setSourceTotals(restored.sourceTotals);
        syncCachedPages();
      } else {
        pageCacheRef.current = new Map();
        setFailedSources([]);
        setRemoteTotal(0);
        setPageCount(1);
        setSourceTotals([]);
        setCachedPages([]);
      }

      deepSeenIdsRef.current = restored?.filtered.seenIds ?? new Set();
      deepSeenKeysRef.current = restored?.filtered.seenKeys ?? new Set();
      deepBufferRef.current = restored?.filtered.buffer ?? [];
      deepResultRef.current = restored?.filtered.result ?? null;
      deepNextScanPageRef.current = restored?.nextScanPage ?? 1;
      deepExhaustedRef.current = restored?.scanExhausted ?? false;
      aggBufferRef.current = restored?.aggregate.buffer ?? [];
      aggSeenKeysRef.current = restored?.aggregate.seen ?? new Set();
      aggNextBatchPageRef.current = restored?.aggregate.next ?? 1;
      aggExhaustedRef.current = restored?.aggregate.exhausted ?? false;
      aggHighestEmittedPageRef.current = restored?.aggregate.lastPage ?? 0;
      aggLastMatchedChannelRef.current = restored?.aggregate.channel ?? false;
      aggLastMatchedGenreRef.current = restored?.aggregate.genre ?? false;
      setScannedPages(restored?.scannedPages ?? 0);
      setScanExhausted((restored?.scanExhausted ?? false) && !deepBufferRef.current.length);
    }

    if (!shouldUseRemote || activeSourcesForQuery.length === 0) {
      setRemoteItems([]);
      setMatchedChannelByTypeId(false);
      setMatchedGenreByTypeId(false);
      setPageCount(1);
      setScannedPages(0);
      setScanExhausted(false);
      setError(null);
      setLoading(false);
      return;
    }

    // Instant switch when target page is already preloaded in cache
    const cached = pageCacheRef.current.get(page);
    if (cached) {
      setRemoteItems(cached.items);
      setMatchedChannelByTypeId(cached.matchedChannelByTypeId);
      setMatchedGenreByTypeId(cached.matchedGenreByTypeId);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    foregroundAbortRef.current = controller;
    setLoading(true);
    setError(null);
    setRemoteItems([]);
    if (waitingForIndex) return () => controller.abort();

    if (isDeepFilterActive) {
      fetchBufferedFilteredPage(page, controller.signal, 4, (info) => {
        if (controller.signal.aborted) return;
        setMatchedChannelByTypeId(true);
        setMatchedGenreByTypeId(true);
        setScannedPages(info.scannedPages);
        if (info.items.length > 0) setRemoteItems(info.items);
      })
        .then((res) => {
          if (controller.signal.aborted) return;
          const finalItems = isHomeAggregate ? dedupeMediaItems(res.items) : res.items;
          const entry: CachedPageEntry = {
            items: finalItems,
            matchedChannelByTypeId: res.matchedChannelByTypeId,
            matchedGenreByTypeId: res.matchedGenreByTypeId,
          };
          pageCacheRef.current.set(res.page, entry);
          if (res.page !== page) setPage(res.page);
          syncCachedPages();

          setRemoteItems(finalItems);
          setFailedSources(res.failedSources ?? []);
          setMatchedChannelByTypeId(res.matchedChannelByTypeId);
          setMatchedGenreByTypeId(res.matchedGenreByTypeId);
          setRemoteTotal((prev) => (page === 1 ? res.total : Math.max(prev, res.total)));
          if (res.sourceTotals.length > 0) setSourceTotals(res.sourceTotals);
          setPageCount(res.pageCount);
          setScannedPages(res.scannedPages);
          setScanExhausted(res.exhausted);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          if (err instanceof CategoryLoadError) setFailedSources(err.failures);
          setError(err instanceof Error ? err.message : '读取苹果CMS源失败');
          setRemoteItems([]);
          setMatchedChannelByTypeId(false);
          setMatchedGenreByTypeId(false);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });

      return () => controller.abort();
    }

    // Standard paged catalog mode (no year / region / language secondary filter)
    setScannedPages(0);
    setScanExhausted(false);

    const onFirstItems =
      isHomeAggregate && channel === '全部' && genre === '全部'
        ? (
            preview: MediaItem[],
            meta?: { total: number; pageCount: number; sourceTotals: SourceTotalBreakdown[] }
          ) => {
            if (controller.signal.aborted || preview.length === 0) return;
            setRemoteItems(preview.slice(0, aggTargetPageSize));
            if (meta && meta.total > 0) {
              setRemoteTotal((prev) => Math.max(prev, meta.total));
            }
            if (meta && meta.pageCount > 1) {
              setPageCount((prev) => Math.max(prev, meta.pageCount));
            }
            if (meta && meta.sourceTotals.length > 0) {
              setSourceTotals((prev) => (prev.length > 0 ? prev : meta.sourceTotals));
            }
          }
        : undefined;

    streamTotalsRef.current.clear();

    const onPartialResult =
      isHomeAggregate || hasChannelFilter
        ? (partial: AggregatedCatalogResult) => {
            if (controller.signal.aborted) return;
            if (partial.items.length > 0) {
              setMatchedChannelByTypeId(partial.matchedChannelByTypeId);
              setMatchedGenreByTypeId(partial.matchedGenreByTypeId);
              setRemoteItems(partial.items.slice(0, aggTargetPageSize));
            }
            if (partial.sourceTotals.length > 0) {
              partial.sourceTotals.forEach((st) => {
                const existing = streamTotalsRef.current.get(st.id);
                if (!existing || st.total > existing.total) {
                  streamTotalsRef.current.set(st.id, st);
                }
              });
              const next = Array.from(streamTotalsRef.current.values());
              setSourceTotals(next);
              const sum = next.reduce((acc, st) => acc + st.total, 0);
              if (sum > 0) {
                setRemoteTotal((prevTotal) => (page === 1 ? sum : Math.max(prevTotal, sum)));
              }
            } else if (partial.total > 0) {
              setRemoteTotal((prev) => Math.max(prev, partial.total));
            }
            if (partial.pageCount > 1) {
              setPageCount((prev) => Math.max(prev, partial.pageCount));
            }
            if (partial.failedSources && partial.failedSources.length > 0) {
              setFailedSources(partial.failedSources);
            }
          }
        : undefined;

    const standardTask = fetchBufferedAggregatePage(page, controller.signal, onFirstItems, onPartialResult);

    standardTask
      .then((res) => {
        if (controller.signal.aborted) return;
        const finalItems = res.items;
        const entry: CachedPageEntry = {
          items: finalItems,
          matchedChannelByTypeId: res.matchedChannelByTypeId,
          matchedGenreByTypeId: res.matchedGenreByTypeId,
        };
        pageCacheRef.current.set(res.page, entry);
        if (res.page !== page) setPage(res.page);
        syncCachedPages();

        setRemoteItems(finalItems);
        setMatchedChannelByTypeId(res.matchedChannelByTypeId);
        setMatchedGenreByTypeId(res.matchedGenreByTypeId);
        if (res.total > 0) {
          setRemoteTotal((prev) => (page === 1 ? res.total : Math.max(prev, res.total)));
        } else if (page === 1) {
          setRemoteTotal(finalItems.length);
        }
        if (res.sourceTotals.length > 0) setSourceTotals(res.sourceTotals);
        if (res.sourceTotals.length || res.failedSources?.length) {
          setFailedSources(res.failedSources ?? []);
        }
        setPageCount(res.pageCount);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof CategoryLoadError) setFailedSources(err.failures);
        setError(err instanceof Error ? err.message : '读取苹果CMS源失败');
        setRemoteItems([]);
        if (page === 1) {
          setRemoteTotal(0);
          setSourceTotals([]);
        }
        setMatchedChannelByTypeId(false);
        setMatchedGenreByTypeId(false);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [queryKey, page, shouldUseRemote, activeSourcesForQuery, waitingForIndex]);

  // Sequential background preloader: once current page is ready, preload next pages one by one
  useEffect(() => {
    if (!active || !shouldUseRemote || activeSourcesForQuery.length === 0 || loading || error || failedSources.length) {
      setPrefetchingPage(null);
      return;
    }

    if (!pageCacheRef.current.has(page)) {
      return;
    }

    const controller = new AbortController();
    prefetchAbortRef.current?.abort();
    prefetchAbortRef.current = controller;

    const runPrefetch = async () => {
      if (isDeepFilterActive) {
        while (!controller.signal.aborted && (!deepExhaustedRef.current || deepBufferRef.current.length)) {
          const keys = Array.from(pageCacheRef.current.keys());
          const highestCached = keys.length > 0 ? Math.max(...keys) : 0;
          if (highestCached === 0 || highestCached >= page + PREFETCH_AHEAD_DEEP) {
            break;
          }

          const nextLogicalPage = highestCached + 1;
          setPrefetchingPage(nextLogicalPage);

          const ok = await delay(PREFETCH_DELAY_MS, controller.signal);
          if (!ok || controller.signal.aborted) break;

          try {
            const res = await fetchBufferedFilteredPage(nextLogicalPage, controller.signal, 3, undefined, true);
            if (controller.signal.aborted) break;

            setScanExhausted(res.exhausted);
            setScannedPages(res.scannedPages);
            if (res.sourceTotals.length > 0) setSourceTotals(res.sourceTotals);
            setRemoteTotal((prev) => Math.max(prev, res.total));
            setPageCount(res.pageCount);

            if (res.items.length > 0) {
              const finalItems = isHomeAggregate ? dedupeMediaItems(res.items) : res.items;
              pageCacheRef.current.set(nextLogicalPage, {
                items: finalItems,
                matchedChannelByTypeId: res.matchedChannelByTypeId,
                matchedGenreByTypeId: res.matchedGenreByTypeId,
              });
              syncCachedPages();
            } else {
              // Avoid creating empty trailing page numbers when a scan batch hits nothing
              break;
            }
          } catch {
            // Silently stop background preloading on transient upstream error
            break;
          }
        }
      } else {
        const endTarget = Math.min(pageCount, page + (hasChannelFilter ? 1 : PREFETCH_AHEAD_STANDARD));
        for (let target = page + 1; target <= endTarget; target++) {
          if (controller.signal.aborted) break;
          if (pageCacheRef.current.has(target)) continue;

          setPrefetchingPage(target);

          const ok = await delay(PREFETCH_DELAY_MS, controller.signal);
          if (!ok || controller.signal.aborted) break;

          try {
            const res = await fetchBufferedAggregatePage(target, controller.signal, undefined, undefined, true);
            if (controller.signal.aborted) break;

            const finalItems = res.items;
            if (res.failedSources?.length && !isHomeAggregate) break;
            if (finalItems.length === 0 && isHomeAggregate && aggExhaustedRef.current) {
              break;
            }

            pageCacheRef.current.set(target, {
              items: finalItems,
              matchedChannelByTypeId: res.matchedChannelByTypeId,
              matchedGenreByTypeId: res.matchedGenreByTypeId,
            });
            syncCachedPages();
            if (res.total > 0) setRemoteTotal((prev) => Math.max(prev, res.total));
            setPageCount(res.pageCount);
          } catch {
            // Silently stop background preloading on transient upstream error
            break;
          }
        }
      }

      if (!controller.signal.aborted) {
        setPrefetchingPage(null);
      }
    };

    runPrefetch();

    return () => {
      controller.abort();
      setPrefetchingPage(null);
    };
  }, [
    active,
    queryKey,
    page,
    loading,
    error,
    failedSources.length,
    pageCount,
    shouldUseRemote,
    isDeepFilterActive,
  ]);

  const goToPage = (target: number) => {
    const currentMaxCached =
      cachedPages.length > 0 ? cachedPages[cachedPages.length - 1] : 0;
    const maxAllowed = isDeepFilterActive
      ? Math.max(1, currentMaxCached + (!scanExhausted ? 1 : 0))
      : Math.max(1, pageCount);
    const clamped = Math.max(1, Math.min(maxAllowed, target));
    if (clamped === page) return;
    setPage(clamped);
    document.querySelector('[aria-label="浏览区域"]')?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const hasActiveFilters =
    channel !== '全部' ||
    genre !== '全部' ||
    region !== '全部' ||
    year !== '全部' ||
    language !== '全部' ||
    remoteTypeId !== '' ||
    sortBy !== 'default';

  const resetFilters = () => {
    setChannel('全部');
    setGenre('全部');
    setRegion('全部');
    setYear('全部');
    setLanguage('全部');
    setNativeSelection('');
    setSortBy('default');
    setPage(1);
  };

  const displayedItems = useMemo(() => {
    const base = shouldUseRemote ? remoteItems : CURATED_CATALOG;

    const filtered = base.filter((item) =>
      matchesCatalogFilters(
        item,
        { channel, genre, region, year, language },
        {
          channel: shouldUseRemote && matchedChannelByTypeId,
          genre: shouldUseRemote && matchedGenreByTypeId,
        }
      )
    );

    const copy = [...filtered];
    if (sortBy === 'rating') copy.sort((a, b) => b.rating - a.rating);
    else if (sortBy === 'year' || sortBy === 'latest') copy.sort((a, b) => b.year - a.year);
    else if (sortBy === 'title') copy.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
    return copy;
  }, [
    shouldUseRemote,
    remoteItems,
    matchedChannelByTypeId,
    matchedGenreByTypeId,
    channel,
    genre,
    region,
    year,
    language,
    sortBy,
  ]);

  const historyMap = useMemo(() => {
    const map = new Map<string, number>();
    history.forEach((h) => {
      if (h.duration > 0) map.set(h.mediaId, (h.currentTime / h.duration) * 100);
    });
    return map;
  }, [history]);

  const connectedSourceTotals = sourceTotals;

  const sourceBreakdownText =
    isHomeAggregate && connectedSourceTotals.length > 0
      ? connectedSourceTotals
        .map((s) => `${s.name} ${s.total.toLocaleString()}`)
        .join(' + ')
      : '';

  const subtitleLabel = isHomeAggregate
    ? shouldUseRemote
      ? connectedSourceTotals.length > 0
        ? connectedSourceTotals.length < macCmsSources.length
          ? `已连接 ${sourceBreakdownText}（共 ${macCmsSources.length} 个启用源）`
          : `已汇总 ${sourceBreakdownText}`
        : `正在连接 ${macCmsSources.map((s) => s.name).join('、')}…`
      : '尚未导入并启用苹果CMS源，当前展示内置演示影片'
    : `当前数据源：${activeRemoteSource?.name || ''}`;

  const cachedPageSet = useMemo(() => new Set(cachedPages), [cachedPages]);
  const maxCachedPage = cachedPages.length > 0 ? cachedPages[cachedPages.length - 1] : 0;
  const displayPageCount = isDeepFilterActive ? Math.max(1, maxCachedPage, page) : pageCount;
  const pageTokens = useMemo(
    () => buildPageTokens(page, displayPageCount),
    [page, displayPageCount]
  );

  const renderCountSummary = () => {
    if (!shouldUseRemote) {
      return `${displayedItems.length} 部匹配影片`;
    }
    if (error) {
      return '连接导入源失败';
    }
    if (loading && displayedItems.length === 0 && !isDeepFilterActive) {
      return '正在连接导入源…';
    }
    if (loading && displayedItems.length > 0 && !isDeepFilterActive) {
      if (!isHomeAggregate) return `正在加载分类 · 已显示 ${displayedItems.length} 部`;
      return remoteTotal > displayedItems.length
        ? `正在汇总其余源（已先显示 ${displayedItems.length} 部 · 当前已知共 ${remoteTotal.toLocaleString()} 部）…`
        : `正在汇总其余导入源（已先显示 ${displayedItems.length} 部）…`;
    }
    if (isDeepFilterActive) {
      if (loading) {
        return `正在深度检索第 ${page} 页（已扫描 ${Math.max(1, scannedPages)} 页 · 当前命中 ${displayedItems.length} 部）${remoteTotal > 0 ? ` · 资源库共 ${remoteTotal.toLocaleString()} 部` : ''
          }`;
      }
      return `第 ${page} 页 · ${displayedItems.length} 部匹配 · 已扫描 ${scannedPages} 页${remoteTotal > 0 ? `（资源库共 ${remoteTotal.toLocaleString()} 部）` : ''
        }`;
    }
    if (remoteTotal > displayedItems.length) {
      return `资源库共 ${remoteTotal.toLocaleString()} 部 · 第 ${page} / ${pageCount.toLocaleString()} 页（本页 ${displayedItems.length} 部）`;
    }
    return `${displayedItems.length} 部匹配影片`;
  };

  return (
    <div className="mx-auto max-w-[1440px] px-5 py-8 sm:px-8">
      <div className="flex flex-col justify-between gap-4 border-b border-hairline pb-5 sm:flex-row sm:items-end">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-ink">
            片库
          </h1>
          <p className="mt-1 text-xs text-ink-muted tabular-nums">
            {renderCountSummary()}
            {' · '}
            {subtitleLabel}
            {!shouldUseRemote && onGoSources && (
              <>
                <span className="mx-1.5 text-ink-subtle" aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={onGoSources}
                  className="cursor-pointer font-medium text-accent hover:underline"
                >
                  前往源管理导入
                </button>
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <select
            aria-label="选择数据源"
            value={selectedSourceId}
            onChange={(e) => {
              setSelectedSourceId(e.target.value);
              setRemoteCategories(null);
              resetFilters();
            }}
            className="cursor-pointer rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink focus:border-accent focus:outline-none"
          >
            {dropdownSources.map((src) => (
              <option key={src.id} value={src.id}>
                {src.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setFiltersExpanded((v) => !v)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover"
          >
            {filtersExpanded ? (
              <>
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                <span>收起筛选</span>
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                <span>展开筛选</span>
              </>
            )}
          </button>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink-muted transition-colors hover:text-ink"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>重置</span>
            </button>
          )}
        </div>
      </div>

      {filtersExpanded && (
        <section
          aria-label="多维分类筛选"
          className="mt-5 divide-y divide-hairline rounded-2xl border border-hairline bg-surface px-5 py-1.5"
        >
          <FilterRow
            label="频道"
            options={CHANNEL_OPTIONS.map(c => ({ value: c, label: c }))}
            value={remoteTypeId ? '' : channel}
            onChange={(val) => {
              setNativeSelection('');
              setChannel(val);
              setPage(1);
            }}
          />
          {!isHomeAggregate && remoteCategories && remoteCategories.length > 0 && (
            <FilterRow
              label="源站分类"
              options={[{ value: '', label: '按频道浏览' }, ...remoteCategories.map(c => ({
                value: c.id, label: c.name + (PARENT_CHANNELS[c.name] ? '（含子类）' : ''),
              }))]}
              value={nativeSelection}
              onChange={id => {
                const name = remoteCategories.find(c => c.id === id)?.name || '';
                setNativeSelection(id);
                setChannel(PARENT_CHANNELS[name] || '全部');
                setPage(1);
              }}
            />
          )}
          <FilterRow
            label="类型"
            options={genreOptions.map((g) => ({ value: g, label: g }))}
            value={genre}
            onChange={(val) => {
              setGenre(val);
              setPage(1);
            }}
          />
          <FilterRow
            label="地区"
            options={REGION_OPTIONS.map((r) => ({ value: r, label: r }))}
            value={region}
            onChange={(val) => {
              setRegion(val);
              setPage(1);
            }}
          />
          <FilterRow
            label="年份"
            options={yearOptions.map((y) => ({ value: y, label: y }))}
            value={year}
            onChange={(val) => {
              setYear(val);
              setPage(1);
            }}
          />
          <FilterRow
            label="语言"
            options={LANG_OPTIONS.map((l) => ({ value: l, label: l }))}
            value={language}
            onChange={(val) => {
              setLanguage(val);
              setPage(1);
            }}
          />
          <FilterRow
            label="排序"
            options={[
              { value: 'default', label: '默认排序' },
              { value: 'latest', label: '最近更新' },
              { value: 'rating', label: '评分最高' },
              { value: 'year', label: '年份最新' },
              { value: 'title', label: '片名排序' },
            ]}
            value={sortBy}
            onChange={(val) => setSortBy(val as SortKey)}
          />
        </section>
      )}

      {loading && isDeepFilterActive && (
        <div className="mt-5 flex items-center gap-2 rounded-xl border border-hairline bg-surface px-4 py-2.5 text-xs text-ink-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
          <span>
            正在从资源库深度检索匹配影片（已扫描 {Math.max(1, scannedPages)} 页，当前命中 {displayedItems.length} 部）...
          </span>
        </div>
      )}

      {loading && !isDeepFilterActive && displayedItems.length > 0 && (
        <div className="mt-5 flex items-center gap-2 rounded-xl border border-hairline bg-surface px-4 py-2.5 text-xs text-ink-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
          <span>{isHomeAggregate ? '正在汇总其余导入源…' : '正在加载其余分类…'}</span>
        </div>
      )}

      {!loading && !error && failedSources.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-xs text-ink-muted">
          <div className="flex min-w-0 items-start gap-2">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
            <span className="break-words">
              {hasChannelFilter || isDeepFilterActive ? '部分分类加载失败' : '未连接'}（{failedSources.length}）：{failedSources.map((fs) => `${fs.name}（${fs.error}）`).join('、')}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setFailedSources([]);
              queryCacheRef.current.clear();
              clearCatalogPageCache();
              setRefreshTick((t) => t + 1);
            }}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-hairline bg-surface px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-surface-hover"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            <span>{isHomeAggregate ? '重新检测全部源' : '重试加载'}</span>
          </button>
        </div>
      )}

      {loading && displayedItems.length === 0 && (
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
          <p className="text-sm font-medium text-ink">无法读取已导入的苹果CMS源数据</p>
          <p className="mt-1 max-w-md text-xs text-ink-muted">{error}</p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => {
                setFailedSources([]);
                queryCacheRef.current.clear();
                clearCatalogPageCache();
                setRefreshTick((t) => t + 1);
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>重试加载</span>
            </button>
            {onGoSources && (
              <button
                type="button"
                onClick={onGoSources}
                className="cursor-pointer rounded-lg border border-hairline px-4 py-2 text-xs font-medium text-ink hover:bg-surface-hover"
              >
                检查源地址与测速
              </button>
            )}
          </div>
        </div>
      )}

      {!loading && !error && displayedItems.length === 0 && (
        <div className="mt-10 rounded-2xl border border-hairline bg-surface px-6 py-16 text-center">
          <p className="text-sm font-medium text-ink">
            {isDeepFilterActive
              ? `前 ${scannedPages} 页暂未检索到匹配影片`
              : '当前分类筛选下暂无匹配影片'}
          </p>
          <p className="mt-1 text-xs text-ink-muted">
            {isDeepFilterActive && !scanExhausted
              ? '可点击下方「下一页」继续向后检索，或点击「重置」放宽筛选条件'
              : '可点击「重置」放宽筛选条件，或切换到其他页码继续浏览'}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="mt-5 cursor-pointer rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink"
            >
              重置全部筛选
            </button>
          )}
        </div>
      )}

      {!error && displayedItems.length > 0 && (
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

      {shouldUseRemote && !error && (displayPageCount > 1 || (!scanExhausted && isDeepFilterActive) || prefetchingPage !== null) && (
        <nav aria-label="片库分页" className="mt-10 flex flex-col items-center gap-3">
          <div className="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => goToPage(page - 1)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>上一页</span>
            </button>

            {pageTokens.map((token) => {
              if (typeof token !== 'number') {
                return (
                  <span
                    key={token}
                    className="px-1.5 text-xs text-ink-subtle select-none"
                    aria-hidden="true"
                  >
                    …
                  </span>
                );
              }

              const isCurrent = token === page;
              const isCached = cachedPageSet.has(token);
              const isPrefetching = prefetchingPage === token;

              return (
                <button
                  key={token}
                  type="button"
                  aria-current={isCurrent ? 'page' : undefined}
                  aria-label={`第 ${token} 页${isCached ? '（已预加载）' : isPrefetching ? '（后台加载中）' : ''}`}
                  title={isCached && !isCurrent ? '已预加载，点击秒切' : undefined}
                  onClick={() => goToPage(token)}
                  className={`relative inline-flex min-w-9 cursor-pointer items-center justify-center rounded-lg px-2.5 py-2 font-mono text-xs tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${isCurrent
                      ? 'bg-accent font-semibold text-accent-ink'
                      : isCached
                        ? 'border border-accent/40 bg-surface text-ink hover:bg-surface-hover'
                        : 'border border-hairline bg-surface text-ink-muted hover:bg-surface-hover hover:text-ink'
                    }`}
                >
                  <span>{token}</span>
                  {!isCurrent && isCached && (
                    <span
                      className="absolute bottom-1 h-1 w-1 rounded-full bg-accent"
                      aria-hidden="true"
                    />
                  )}
                  {!isCurrent && !isCached && isPrefetching && (
                    <span
                      className="absolute bottom-1 h-1 w-1 animate-pulse rounded-full bg-accent/70"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}

            <button
              type="button"
              disabled={isDeepFilterActive ? page >= maxCachedPage && scanExhausted : page >= pageCount}
              onClick={() => goToPage(page + 1)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span>下一页</span>
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            {displayPageCount > 1 && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const parsed = Number(jumpPageInput);
                  if (!Number.isFinite(parsed) || parsed < 1) return;
                  goToPage(Math.floor(parsed));
                  setJumpPageInput('');
                }}
                className="ml-1 flex items-center gap-1.5 text-xs text-ink-muted"
              >
                <span>跳至</span>
                <input
                  type="number"
                  min={1}
                  max={isDeepFilterActive ? Math.max(1, maxCachedPage + (!scanExhausted ? 1 : 0)) : pageCount}
                  value={jumpPageInput}
                  onChange={(e) => setJumpPageInput(e.target.value)}
                  placeholder={String(page)}
                  className="w-16 rounded-md border border-hairline bg-surface px-2 py-1.5 text-center font-mono text-xs text-ink tabular-nums focus:border-accent focus:outline-none"
                />
                <button
                  type="submit"
                  className="cursor-pointer rounded-md border border-hairline bg-surface px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-surface-hover"
                >
                  前往
                </button>
              </form>
            )}
          </div>

          <p className="inline-flex min-h-4 items-center gap-1.5 text-[11px] text-ink-subtle tabular-nums">
            {prefetchingPage !== null ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin text-accent" aria-hidden="true" />
                <span>后台正在按顺序预加载第 {prefetchingPage} 页...</span>
              </>
            ) : cachedPages.length > 1 ? (
              <span>已预加载 {cachedPages.length} 页，点击带点页码可秒切</span>
            ) : null}
          </p>
        </nav>
      )}
    </div>
  );
}
