import { DEFAULT_GENRES, DEFAULT_SETTINGS, DEFAULT_SOURCES } from '../data/catalog';
import type {
  AppSettings,
  BookmarkItem,
  DanmakuNote,
  SkipConfig,
  VodSource,
  WatchHistoryItem,
} from '../types/movie';

const STORAGE_KEYS = {
  sources: 'wind_movie_sources_v1',
  history: 'wind_movie_history_v1',
  bookmarks: 'wind_movie_bookmarks_v1',
  settings: 'wind_movie_settings_v1',
  searchHistory: 'wind_movie_search_history_v1',
  skipConfigs: 'wind_movie_skip_configs_v1',
  danmaku: 'wind_movie_danmaku_v1',
  genres: 'wind_movie_genres_v1',
} as const;

export const AUTO_BACKUP_STORAGE_KEY = 'wind_movie_auto_backup_v1';

function safeRead<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWrite<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota / private browsing errors gracefully
  }
}

export function loadSources(): VodSource[] {
  const saved = safeRead<VodSource[] | null>(STORAGE_KEYS.sources, null);
  if (!saved || !Array.isArray(saved) || saved.length === 0) {
    return DEFAULT_SOURCES;
  }
  return saved;
}

export function saveSources(sources: VodSource[]): void {
  safeWrite(STORAGE_KEYS.sources, sources);
}

export function loadHistory(): WatchHistoryItem[] {
  const saved = safeRead<WatchHistoryItem[]>(STORAGE_KEYS.history, []);
  return Array.isArray(saved) ? saved : [];
}

export function saveHistory(history: WatchHistoryItem[]): void {
  safeWrite(STORAGE_KEYS.history, history.slice(0, 120));
}

export function loadBookmarks(): BookmarkItem[] {
  const saved = safeRead<BookmarkItem[]>(STORAGE_KEYS.bookmarks, []);
  return Array.isArray(saved) ? saved : [];
}

export function saveBookmarks(bookmarks: BookmarkItem[]): void {
  safeWrite(STORAGE_KEYS.bookmarks, bookmarks);
}

export function loadSettings(): AppSettings {
  const saved = safeRead<Partial<AppSettings>>(STORAGE_KEYS.settings, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

export function saveSettings(settings: AppSettings): void {
  safeWrite(STORAGE_KEYS.settings, settings);
}

export function loadSearchHistory(): string[] {
  const saved = safeRead<string[]>(STORAGE_KEYS.searchHistory, []);
  return Array.isArray(saved) ? saved : [];
}

export function saveSearchHistory(terms: string[]): void {
  safeWrite(STORAGE_KEYS.searchHistory, terms.slice(0, 12));
}

export function loadSkipConfigs(): Record<string, SkipConfig> {
  const saved = safeRead<Record<string, SkipConfig>>(STORAGE_KEYS.skipConfigs, {});
  return saved && typeof saved === 'object' ? saved : {};
}

export function saveSkipConfigs(configs: Record<string, SkipConfig>): void {
  safeWrite(STORAGE_KEYS.skipConfigs, configs);
}

export function loadDanmaku(): DanmakuNote[] {
  const saved = safeRead<DanmakuNote[]>(STORAGE_KEYS.danmaku, []);
  return Array.isArray(saved) ? saved : [];
}

export function saveDanmaku(notes: DanmakuNote[]): void {
  safeWrite(STORAGE_KEYS.danmaku, notes.slice(-500));
}

export function loadGenres(): string[] {
  const saved = safeRead<string[] | null>(STORAGE_KEYS.genres, null);
  if (!Array.isArray(saved)) {
    return DEFAULT_GENRES;
  }
  return saved.filter((g) => typeof g === 'string' && g.trim().length > 0);
}

export function saveGenres(genres: string[]): void {
  safeWrite(STORAGE_KEYS.genres, genres);
}

export interface BackupPayload {
  app: 'wind-movie';
  version: number;
  exportedAt: string;
  sources: VodSource[];
  bookmarks: BookmarkItem[];
  history: WatchHistoryItem[];
  settings: AppSettings;
  skipConfigs: Record<string, SkipConfig>;
  genres?: string[];
}

export function exportBackupJson(): string {
  const payload: BackupPayload = {
    app: 'wind-movie',
    version: 3,
    exportedAt: new Date().toISOString(),
    sources: loadSources(),
    bookmarks: loadBookmarks(),
    history: loadHistory(),
    settings: loadSettings(),
    skipConfigs: loadSkipConfigs(),
    genres: loadGenres(),
  };
  return JSON.stringify(payload, null, 2);
}

export function saveAutoBackupSnapshot(): string {
  const snapshot = exportBackupJson();
  try {
    window.localStorage.setItem(AUTO_BACKUP_STORAGE_KEY, snapshot);
  } catch {
    // Ignore quota errors gracefully
  }
  return snapshot;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidVodSource(value: unknown): value is VodSource {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.name === 'string' &&
    typeof value.type === 'string' &&
    typeof value.url === 'string' &&
    typeof value.enabled === 'boolean'
  );
}

function isValidBookmarkItem(value: unknown): value is BookmarkItem {
  if (!isPlainObject(value)) return false;
  return typeof value.mediaId === 'string' && typeof value.title === 'string';
}

function isValidHistoryItem(value: unknown): value is WatchHistoryItem {
  if (!isPlainObject(value)) return false;
  return typeof value.mediaId === 'string' && typeof value.title === 'string';
}

export function parseBackupJson(raw: string): BackupPayload {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error('备份文件格式无效');
  }
  if (parsed.app !== 'wind-movie') {
    throw new Error('未识别到 wind-movie 备份数据');
  }
  if (
    !Array.isArray(parsed.sources) ||
    !Array.isArray(parsed.bookmarks) ||
    !Array.isArray(parsed.history)
  ) {
    throw new Error('备份文件不完整（缺少 sources、bookmarks 或 history），已拒绝恢复');
  }
  if (!parsed.sources.every(isValidVodSource)) {
    throw new Error('备份文件中的数据源格式无效，已拒绝恢复');
  }
  if (!parsed.bookmarks.every(isValidBookmarkItem)) {
    throw new Error('备份文件中的收藏记录格式无效，已拒绝恢复');
  }
  if (!parsed.history.every(isValidHistoryItem)) {
    throw new Error('备份文件中的观看历史格式无效，已拒绝恢复');
  }
  if (parsed.settings !== undefined && !isPlainObject(parsed.settings)) {
    throw new Error('备份文件中的设置项格式无效，已拒绝恢复');
  }
  if (parsed.skipConfigs !== undefined && !isPlainObject(parsed.skipConfigs)) {
    throw new Error('备份文件中的片头片尾规则格式无效，已拒绝恢复');
  }
  if (
    parsed.genres !== undefined &&
    (!Array.isArray(parsed.genres) || !parsed.genres.every((g) => typeof g === 'string'))
  ) {
    throw new Error('备份文件中的分类列表格式无效，已拒绝恢复');
  }

  return {
    app: 'wind-movie',
    version: typeof parsed.version === 'number' ? parsed.version : 3,
    exportedAt: typeof parsed.exportedAt === 'string' && parsed.exportedAt
      ? parsed.exportedAt
      : new Date().toISOString(),
    sources: parsed.sources,
    bookmarks: parsed.bookmarks,
    history: parsed.history,
    settings: { ...DEFAULT_SETTINGS, ...((parsed.settings as Partial<AppSettings>) || {}) },
    skipConfigs: (parsed.skipConfigs as Record<string, SkipConfig>) || {},
    genres: parsed.genres !== undefined
      ? parsed.genres.filter((g) => g.trim().length > 0)
      : undefined,
  };
}

export function clearAllLocalData(): void {
  Object.values(STORAGE_KEYS).forEach((key) => {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // ignore
    }
  });
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}
