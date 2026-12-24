import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import {
  BUILTIN_SOURCE_ID,
  CURATED_CATALOG,
  getDynamicYearOptions,
} from '../data/catalog';
import {
  fetchAggregatedMacCmsCatalog,
  fetchRemoteCatalog,
  fetchSourceCategories,
  findMatchingTypeIds,
  isRealMacCmsSource,
} from '../services/vodAdapter';
import type { MediaItem, VodSource, WatchHistoryItem } from '../types/movie';
import { PosterCard } from './PosterCard';

interface CatalogViewProps {
  sources: VodSource[];
  genres: string[];
  history: WatchHistoryItem[];
  onPlay: (item: MediaItem) => void;
  onOpenDetail: (item: MediaItem) => void;
  onGoSources?: () => void;
}

type SortKey = 'default' | 'latest' | 'rating' | 'year' | 'title';

const CHANNEL_OPTIONS = ['全部', '电影', '剧集', '动漫', '综艺', '纪录片', '短剧'];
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

function matchChannel(item: MediaItem, channel: string): boolean {
  if (channel === '全部') return true;
  const text = `${item.category} ${item.tags.join(' ')}`.toLowerCase();
  if (channel === '电影') {
    return (
      /电影|动作片|喜剧片|爱情片|科幻片|恐怖片|剧情片|战争片|灾难片|奇幻片|悬疑片|惊悚片|犯罪片|邵氏|片/.test(
        text
      ) && !/连续剧|电视剧|国产剧|香港剧|台湾剧|韩国剧|欧美剧|日本剧|泰国剧|海外剧|动漫|综艺|纪录|短剧/.test(item.category)
    );
  }
  if (channel === '剧集') {
    return /剧|连续|电视|韩剧|美剧|日剧|国产|港剧|台剧|泰剧|海外/.test(text);
  }
  if (channel === '动漫') return /动漫|动画|番剧|国漫|日漫/.test(text);
  if (channel === '综艺') return /综艺|真人秀|脱口秀/.test(text);
  if (channel === '纪录片') return /纪录|记录|自然|人文|纪实/.test(text);
  if (channel === '短剧') return /短剧|微剧|爽文|重生|穿越/.test(text);
  return text.includes(channel.toLowerCase());
}

function matchGenre(item: MediaItem, genre: string): boolean {
  if (genre === '全部') return true;
  const g = genre.trim().toLowerCase();
  const hay = `${item.category} ${item.tags.join(' ')} ${item.title} ${item.synopsis}`.toLowerCase();
  if (hay.includes(g)) return true;
  if (g === '动画' && /动漫|番剧|卡通/.test(hay)) return true;
  if (g === '动漫' && /动画|番剧/.test(hay)) return true;
  if (g === '纪录' && /纪录片|记录片|纪实/.test(hay)) return true;
  if (g === '古装' && /历史|武侠|仙侠|宫廷/.test(hay)) return true;
  return false;
}

function matchRegion(item: MediaItem, region: string): boolean {
  if (region === '全部') return true;
  const r = (item.region || '').trim();
  if (region === '其他') {
    const known = ['中国', '大陆', '内地', '香港', '台湾', '美国', '日本', '韩国', '英国', '法国', '荷兰'];
    return !known.some((k) => r.includes(k));
  }
  if (region === '中国大陆') return /中国|大陆|内地/.test(r) && !/香港|台湾/.test(r);
  if (region === '中国香港') return r.includes('香港') || r.toLowerCase().includes('hk');
  if (region === '中国台湾') return r.includes('台湾') || r.toLowerCase().includes('tw');
  return r.includes(region);
}

function matchYear(item: MediaItem, year: string): boolean {
  if (year === '全部') return true;
  if (!item.year || item.year <= 0) return false;
  if (year === '90年代') return item.year >= 1990 && item.year <= 1999;
  if (year === '80年代') return item.year >= 1980 && item.year <= 1989;
  if (year === '70年代') return item.year >= 1970 && item.year <= 1979;
  if (year === '60年代') return item.year >= 1960 && item.year <= 1969;
  return String(item.year) === year;
}

function matchLanguage(item: MediaItem, lang: string): boolean {
  if (lang === '全部') return true;
  const l = (item.language || '').trim();
  if (lang === '其他') {
    const known = ['国语', '普通话', '汉语', '中文', '华语', '粤语', '英语', '英文', '日语', '韩语', '无对白'];
    return !known.some((k) => l.includes(k));
  }
  if (lang === '国语') return /国语|普通话|汉语|中文|华语/.test(l);
  if (lang === '英语') return /英语|英文/.test(l);
  return l.includes(lang);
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
    <div className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-start sm:gap-4">
      <span className="w-12 shrink-0 pt-1 text-xs font-medium text-ink-subtle">
        {label}
      </span>
      <div className="flex flex-1 flex-wrap items-center gap-1.5">
        {options.map((opt) => {
          const active = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => onChange(opt.value)}
              className={`cursor-pointer whitespace-nowrap rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                active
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
  sources,
  genres,
  history,
  onPlay,
  onOpenDetail,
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

  const yearOptions = useMemo(() => getDynamicYearOptions(), []);
  const genreOptions = useMemo(() => ['全部', ...genres], [genres]);

  const [selectedSourceId, setSelectedSourceId] = useState<string>(BUILTIN_SOURCE_ID);
  const [filtersExpanded, setFiltersExpanded] = useState(true);

  const [channel, setChannel] = useState('全部');
  const [genre, setGenre] = useState('全部');
  const [region, setRegion] = useState('全部');
  const [year, setYear] = useState('全部');
  const [language, setLanguage] = useState('全部');
  const [remoteTypeId, setRemoteTypeId] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [page, setPage] = useState(1);

  const [remoteItems, setRemoteItems] = useState<MediaItem[]>([]);
  const [remoteCategories, setRemoteCategories] = useState<{ id: string; name: string }[]>([]);
  const [matchedByTypeId, setMatchedByTypeId] = useState(false);
  const [remoteTotal, setRemoteTotal] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  const [jumpPageInput, setJumpPageInput] = useState('');
  const [appendMode, setAppendMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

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

  const isHomeAggregate = selectedSourceId === BUILTIN_SOURCE_ID;
  const activeRemoteSource = useMemo(
    () => (isHomeAggregate ? undefined : macCmsSources.find((s) => s.id === selectedSourceId)),
    [isHomeAggregate, macCmsSources, selectedSourceId]
  );

  const shouldUseRemote = macCmsSources.length > 0;

  useEffect(() => {
    if (!shouldUseRemote) {
      setRemoteItems([]);
      setRemoteCategories([]);
      setMatchedByTypeId(false);
      setPageCount(1);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const run = async () => {
      if (isHomeAggregate) {
        // Real category-aware home aggregation across all imported AppleCMS sources
        const res = await fetchAggregatedMacCmsCatalog(
          macCmsSources,
          page,
          controller.signal,
          { channel, genre }
        );
        return res;
      }

      // Single AppleCMS source: map genre to its real type_id if user didn't pick a specific channel id
      let targetTypeId = remoteTypeId;
      let cats = remoteCategories;
      if (!targetTypeId && genre !== '全部') {
        if (cats.length === 0) {
          cats = await fetchSourceCategories(activeRemoteSource!, controller.signal);
        }
        const matched = findMatchingTypeIds(cats, '全部', genre);
        if (matched.length > 0) targetTypeId = matched[0];
      }

      const res = await fetchRemoteCatalog(
        activeRemoteSource!,
        { page, typeId: targetTypeId || undefined },
        controller.signal
      );
      return {
        ...res,
        categories: res.categories.length > 0 ? res.categories : cats,
        matchedByTypeId: Boolean(targetTypeId),
      };
    };

    run()
      .then((res) => {
        setRemoteItems((prev) => {
          if (appendMode && page > 1) {
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...res.items.filter((x) => !seen.has(x.id))];
          }
          return res.items;
        });
        if (res.categories.length > 0) setRemoteCategories(res.categories);
        setMatchedByTypeId(res.matchedByTypeId);
        setRemoteTotal(res.total || res.items.length);
        setPageCount(res.pageCount);
        setAppendMode(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : '读取苹果CMS源失败');
        if (!appendMode) setRemoteItems([]);
        setMatchedByTypeId(false);
        setAppendMode(false);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [
    shouldUseRemote,
    isHomeAggregate,
    macCmsSources,
    activeRemoteSource,
    page,
    remoteTypeId,
    channel,
    genre,
    refreshTick,
  ]);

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
    setRemoteTypeId('');
    setSortBy('default');
    setPage(1);
  };

  const useRemoteCategories = !isHomeAggregate && remoteCategories.length > 0;
  const channelOptions = useMemo(() => {
    if (useRemoteCategories) {
      return [
        { value: '', label: '全部' },
        ...remoteCategories.slice(0, 16).map((c) => ({ value: c.id, label: c.name })),
      ];
    }
    return CHANNEL_OPTIONS.map((c) => ({ value: c, label: c }));
  }, [useRemoteCategories, remoteCategories]);

  const displayedItems = useMemo(() => {
    const base = shouldUseRemote ? remoteItems : CURATED_CATALOG;

    const filtered = base.filter((item) => {
      // Only run local channel/genre regex when API did not already filter by real type_id
      if (!matchedByTypeId) {
        if (!useRemoteCategories && !matchChannel(item, channel)) return false;
        if (!matchGenre(item, genre)) return false;
      }
      if (!matchRegion(item, region)) return false;
      if (!matchYear(item, year)) return false;
      if (!matchLanguage(item, language)) return false;
      return true;
    });

    const copy = [...filtered];
    if (sortBy === 'rating') copy.sort((a, b) => b.rating - a.rating);
    else if (sortBy === 'year' || sortBy === 'latest') copy.sort((a, b) => b.year - a.year);
    else if (sortBy === 'title') copy.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
    return copy;
  }, [
    shouldUseRemote,
    remoteItems,
    matchedByTypeId,
    useRemoteCategories,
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

  const subtitleLabel = isHomeAggregate
    ? shouldUseRemote
      ? `已汇总 ${macCmsSources.map((s) => s.name).join('、')} 真实数据`
      : '尚未导入并启用苹果CMS源，当前展示内置演示影片'
    : `当前数据源：${activeRemoteSource?.name || ''}`;

  return (
    <div className="mx-auto max-w-[1440px] px-5 py-8 sm:px-8">
      <div className="flex flex-col justify-between gap-4 border-b border-hairline pb-5 sm:flex-row sm:items-end">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-ink">
            片库
          </h1>
          <p className="mt-1 text-xs text-ink-muted tabular-nums">
            {shouldUseRemote && remoteTotal > displayedItems.length
              ? `资源库共 ${remoteTotal.toLocaleString()} 部 · 当前已加载 ${displayedItems.length} 部`
              : `${displayedItems.length} 部匹配影片`}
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
            options={channelOptions}
            value={useRemoteCategories ? remoteTypeId : channel}
            onChange={(val) => {
              if (useRemoteCategories) setRemoteTypeId(val);
              else setChannel(val);
              setPage(1);
            }}
          />
          <FilterRow
            label="类型"
            options={genreOptions.map((g) => ({ value: g, label: g }))}
            value={genre}
            onChange={(val) => {
              setGenre(val);
              if (useRemoteCategories) setRemoteTypeId('');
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

      {loading && (!appendMode || displayedItems.length === 0) && (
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
              onClick={() => setRefreshTick((t) => t + 1)}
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
          <p className="text-sm font-medium text-ink">当前分类筛选下暂无匹配影片</p>
          <p className="mt-1 text-xs text-ink-muted">
            可点击「重置」放宽筛选条件，或翻到下一页继续筛选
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

      {(!loading || appendMode) && !error && displayedItems.length > 0 && (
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

      {shouldUseRemote && !error && pageCount > 1 && (
        <div className="mt-10 flex flex-col items-center gap-4">
          {page < pageCount && (
            <button
              type="button"
              disabled={loading}
              onClick={() => {
                setAppendMode(true);
                setPage((p) => Math.min(pageCount, p + 1));
              }}
              className="cursor-pointer rounded-lg bg-accent px-8 py-2.5 text-xs font-semibold text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {loading ? '正在加载更多影片...' : `继续加载更多（第 ${page + 1} / ${pageCount} 页）`}
            </button>
          )}

          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => {
                setAppendMode(false);
                setPage((p) => Math.max(1, p - 1));
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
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
              disabled={page >= pageCount || loading}
              onClick={() => {
                setAppendMode(false);
                setPage((p) => Math.min(pageCount, p + 1));
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-hairline bg-surface px-4 py-2 text-xs font-medium text-ink disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span>下一页</span>
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const target = Math.max(1, Math.min(pageCount, Number(jumpPageInput) || 1));
                setAppendMode(false);
                setPage(target);
                setJumpPageInput('');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="flex items-center gap-1.5 text-xs text-ink-muted"
            >
              <span>跳至</span>
              <input
                type="number"
                min={1}
                max={pageCount}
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
          </div>
        </div>
      )}
    </div>
  );
}
