export type AppView = 'discover' | 'catalog' | 'bookmarks' | 'history' | 'sources' | 'player';

export type MediaCategory = '电影' | '剧集' | '动画' | '纪录片' | '科幻' | '奇幻';

export type BookmarkStatus = 'watching' | 'plan' | 'completed';

export interface Episode {
  id: string;
  name: string;
  url: string;
  durationHint?: string;
  generatedName?: boolean;
}

export interface PlaySourceLine {
  id: string;
  name: string;
  format: 'hls' | 'mp4' | 'file';
  episodes: Episode[];
}

export interface MediaItem {
  id: string;
  sourceId: string;
  sourceName: string;
  title: string;
  subtitle?: string;
  category: MediaCategory | string;
  year: number;
  region: string;
  language: string;
  rating: number;
  durationLabel: string;
  remarks?: string;
  director: string;
  actors: string[];
  tags: string[];
  synopsis: string;
  posterUrl?: string;
  backdropUrl?: string;
  accentTone?: string;
  featured?: boolean;
  lines: PlaySourceLine[];
  isRemote?: boolean;
}

export type VodSourceType = 'builtin' | 'maccms' | 'm3u8' | 'js-rule';

export interface ProbeResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  endpoint?: string;
  detectedFormat?: string;
  itemCount?: number;
  error?: string;
  checkedAt: number;
}

export interface VodSource {
  id: string;
  name: string;
  type: VodSourceType;
  format?: 'xml';
  provider?: 'tvbox';
  url: string;
  enabled: boolean;
  useProxy: boolean;
  backupUrls?: string[];
  apiRoute?: 'auto' | 'direct' | 'system';
  playbackRoute?: 'auto' | 'direct';
  priority: number;
  description?: string;
  ruleMeta?: {
    version: string;
    searchParam?: string;
    listPath?: string;
    detailPath?: string;
    playUrlPattern?: string;
  };
  lastProbe?: ProbeResult;
}

export interface WatchHistoryItem {
  mediaId: string;
  sourceId: string;
  title: string;
  posterUrl?: string;
  accentTone?: string;
  lineId: string;
  lineName: string;
  episodeId: string;
  episodeName: string;
  currentTime: number;
  duration: number;
  updatedAt: number;
  mediaSnapshot?: MediaItem;
}

export interface BookmarkItem {
  mediaId: string;
  sourceId: string;
  title: string;
  category: string;
  year: number;
  rating: number;
  posterUrl?: string;
  accentTone?: string;
  status: BookmarkStatus;
  addedAt: number;
  mediaSnapshot?: MediaItem;
}

export interface SkipConfig {
  introSeconds: number;
  outroSeconds: number;
}

export interface DanmakuNote {
  id: string;
  mediaId: string;
  episodeId: string;
  timeSec: number;
  text: string;
  createdAt: number;
}

export interface AppSettings {
  theme: 'dark' | 'light';
  autoNextEpisode: boolean;
  defaultPlaybackRate: number;
  defaultSkipIntro: number;
  defaultSkipOutro: number;
  preferProxyForRemote: boolean;
  blockAds: boolean;
  enableDanmaku: boolean;
  rememberAspectRatio: 'contain' | 'cover' | '16:9' | '4:3';
}

export interface RemoteCatalogPage {
  items: MediaItem[];
  categories: { id: string; name: string }[];
  page: number;
  pageCount: number;
  total: number;
}

export interface SourceSearchResult {
  sourceId: string;
  sourceName: string;
  items: MediaItem[];
  catalogOnly?: boolean;
  latencyMs: number;
  error?: string;
}
