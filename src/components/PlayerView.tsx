import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import { bufferedAhead, refillTarget, clientMediaUrl, mediaDiagnostic, preferNativeHls } from '../services/playback';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  Bookmark,
  BookmarkCheck,
  Database,
  Keyboard,
  Loader2,
  Maximize,
  MessageSquare,
  Move,
  X,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Send,
  Settings2,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { formatTime } from '../services/storage';
import { createAdFilterLoader } from '../services/adFilter';
import {
  findAlternativeSourcesForMedia,
  refreshEpisodeUrl,
  getTauriLocalMediaProxyBase,
  isPackagedRuntime,
  isRealMacCmsSource,
  isTauriRuntime,
  type AlternativeSourceMatch,
} from '../services/vodAdapter';
import type {
  AppSettings,
  DanmakuNote,
  MediaItem,
  SkipConfig,
  VodSource,
  WatchHistoryItem,
} from '../types/movie';

interface PlayerViewProps {
  mini: boolean;
  onRestore: () => void;
  onStop: () => void;
  item: MediaItem;
  sources: VodSource[];
  initialLineId?: string;
  initialEpisodeId?: string;
  initialResumeTime?: number;
  switchNotice?: string;
  isBookmarked: boolean;
  skipConfig: SkipConfig;
  settings: AppSettings;
  danmakuNotes: DanmakuNote[];
  onBack: () => void;
  onToggleBookmark: (item: MediaItem) => void;
  onUpdateSkipConfig: (mediaId: string, config: SkipConfig) => void;
  onSaveHistory: (entry: WatchHistoryItem) => void;
  onAddDanmaku: (mediaId: string, episodeId: string, timeSec: number, text: string) => void;
  onSwitchSourceItem: (
    nextItem: MediaItem,
    preferredEpisodeIndex: number,
    resumeTimeSec: number
  ) => void;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];

export function PlayerView({
  mini,
  onRestore,
  onStop,
  item,
  sources,
  initialLineId,
  initialEpisodeId,
  initialResumeTime,
  switchNotice,
  isBookmarked,
  skipConfig,
  settings,
  danmakuNotes,
  onBack,
  onToggleBookmark,
  onUpdateSkipConfig,
  onSaveHistory,
  onAddDanmaku,
  onSwitchSourceItem,
}: PlayerViewProps) {
  const shortcutsEnabled = !mini;
  const [corner, setCorner] = useState(0);
  const positions = ['right-3 bottom-3', 'left-3 bottom-3', 'left-3 top-3', 'right-3 top-3'];
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const cancelPendingRefill = useRef<(() => void) | null>(null);
  const retryCountRef = useRef(0);
  const triedModeFallbackRef = useRef(false);
  const autoSkippedEpRef = useRef<string | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const [activeSwitchNotice, setActiveSwitchNotice] = useState<string | null>(
    switchNotice || null
  );

  const [lineId, setLineId] = useState(initialLineId || item.lines[0]?.id || '');
  const [episodeId, setEpisodeId] = useState(
    initialEpisodeId || item.lines[0]?.episodes[0]?.id || ''
  );
  const [sortAsc, setSortAsc] = useState(true);
  const [theaterMode, setTheaterMode] = useState(false);
  const packagedApp = useMemo(() => isPackagedRuntime(), []);
  const isDesktopApp = useMemo(() => isTauriRuntime(), []);
  const [localMediaProxyBase, setLocalMediaProxyBase] = useState<string | null | undefined>(
    () => (isTauriRuntime() ? undefined : null)
  );
  const [useProxyStream, setUseProxyStream] = useState(
    Boolean(!packagedApp && item.isRemote && settings.preferProxyForRemote)
  );

  useEffect(() => {
    if (!isDesktopApp) return;
    let cancelled = false;
    getTauriLocalMediaProxyBase().then((base) => {
      if (!cancelled) {
        setLocalMediaProxyBase(base);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isDesktopApp]);

  // Playback states
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(settings.defaultPlaybackRate || 1);
  const [aspectRatio, setAspectRatio] = useState<AppSettings['rememberAspectRatio']>(
    settings.rememberAspectRatio || 'contain'
  );
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showSkipPanel, setShowSkipPanel] = useState(false);

  // Adaptive quality levels from hls.js
  const [levels, setLevels] = useState<{ index: number; label: string }[]>([]);
  const [currentLevel, setCurrentLevel] = useState(-1);

  // Errors & toast feedback
  const [streamError, setStreamError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Danmaku
  const [danmakuEnabled, setDanmakuEnabled] = useState(settings.enableDanmaku);
  const [danmakuInput, setDanmakuInput] = useState('');

  // Cross-source switcher state
  const [altSources, setAltSources] = useState<AlternativeSourceMatch[]>([]);
  const [loadingAltSources, setLoadingAltSources] = useState(false);
  const [altRefreshTick, setAltRefreshTick] = useState(0);

  const realMacCmsSourceCount = useMemo(
    () => sources.filter(isRealMacCmsSource).length,
    [sources]
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 2600);
  }, []);

  const activeLine = useMemo(
    () => item.lines.find((l) => l.id === lineId) || item.lines[0],
    [item.lines, lineId]
  );

  const selectedEpisode = useMemo(
    () =>
      activeLine?.episodes.find((ep) => ep.id === episodeId) ||
      activeLine?.episodes[0],
    [activeLine, episodeId]
  );

  const [refreshed, setRefreshed] = useState<{ key: string; url: string }>();
  const refreshKey = JSON.stringify([item.id, activeLine?.id, selectedEpisode?.id, selectedEpisode?.url]);
  const activeEpisode = useMemo(() => selectedEpisode && refreshed?.key === refreshKey
    ? { ...selectedEpisode, url: refreshed.url } : selectedEpisode, [selectedEpisode, refreshed, refreshKey]);
  const refreshAttempt = useRef('');
  useEffect(() => { refreshAttempt.current = ''; }, [refreshKey]);

  const sortedEpisodes = useMemo(() => {
    if (!activeLine) return [];
    return sortAsc ? activeLine.episodes : [...activeLine.episodes].reverse();
  }, [activeLine, sortAsc]);

  const currentEpIndex = useMemo(() => {
    if (!activeLine || !activeEpisode) return -1;
    return activeLine.episodes.findIndex((e) => e.id === activeEpisode.id);
  }, [activeLine, activeEpisode]);

  const episodeDanmaku = useMemo(
    () =>
      danmakuNotes.filter(
        (n) => n.mediaId === item.id && n.episodeId === (activeEpisode?.id || '')
      ),
    [danmakuNotes, item.id, activeEpisode?.id]
  );

  const activeDanmaku = useMemo(() => {
    if (!danmakuEnabled) return [];
    return episodeDanmaku.filter(
      (n) => currentTime >= n.timeSec && currentTime <= n.timeSec + 7
    );
  }, [danmakuEnabled, episodeDanmaku, currentTime]);

  const isHls = Boolean(activeEpisode?.url.toLowerCase().includes('.m3u8') || activeLine?.format === 'hls');
  const sourceUrl = sources.find((source) => source.id === item.sourceId)?.url;
  const effectiveUrl = useMemo(() => {
    const raw = activeEpisode?.url || '';
    if (!raw) return '';
    if (isDesktopApp) return clientMediaUrl(raw, isHls, localMediaProxyBase, sourceUrl);
    if (!packagedApp && useProxyStream && raw.toLowerCase().includes('.m3u8')) {
      return `/api/proxy/m3u8?url=${encodeURIComponent(raw)}`;
    }
    return raw;
  }, [activeEpisode?.url, isHls, isDesktopApp, localMediaProxyBase, sourceUrl, useProxyStream, packagedApp]);

  const persistProgress = useCallback(
    (timeOverride?: number, durOverride?: number) => {
      if (!activeLine || !activeEpisode) return;
      const t = timeOverride ?? videoRef.current?.currentTime ?? 0;
      const d = durOverride ?? videoRef.current?.duration ?? 0;
      if (!Number.isFinite(t) || t < 1) return;
      onSaveHistory({
        mediaId: item.id,
        sourceId: item.sourceId,
        title: item.title,
        posterUrl: item.posterUrl,
        accentTone: item.accentTone,
        lineId: activeLine.id,
        lineName: activeLine.name,
        episodeId: activeEpisode.id,
        episodeName: activeEpisode.name,
        currentTime: t,
        duration: Number.isFinite(d) ? d : 0,
        updatedAt: Date.now(),
        mediaSnapshot: item,
      });
    },
    [activeEpisode, activeLine, item, onSaveHistory]
  );

  // Switch to next episode helper
  const handleNextEpisode = useCallback(() => {
    if (!activeLine || currentEpIndex < 0) return;
    const next = activeLine.episodes[currentEpIndex + 1];
    if (next) {
      persistProgress();
      setCurrentTime(0);
      setDuration(0);
      setBufferedEnd(0);
      setEpisodeId(next.id);
      setActiveSwitchNotice(null);
      showToast(`即将播放：${next.name}`);
    } else {
      showToast('已经是最后一集');
    }
  }, [activeLine, currentEpIndex, persistProgress, showToast]);

  // Reset line/episode when item changes
  useEffect(() => {
    setLineId(initialLineId || item.lines[0]?.id || '');
    setEpisodeId(initialEpisodeId || item.lines[0]?.episodes[0]?.id || '');
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
    setStreamError(null);
    setActiveSwitchNotice(switchNotice || null);
    triedModeFallbackRef.current = false;
    autoSkippedEpRef.current = null;
    setUseProxyStream(Boolean(!packagedApp && item.isRemote && settings.preferProxyForRemote));
  }, [item.id, initialLineId, initialEpisodeId, switchNotice, item.lines, item.isRemote, settings.preferProxyForRemote, packagedApp]);

  // Reset playback state and one-time guards when switching episode
  useEffect(() => {
    triedModeFallbackRef.current = false;
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
    if (autoSkippedEpRef.current && autoSkippedEpRef.current !== `${item.id}::${activeEpisode?.id || ''}`) {
      autoSkippedEpRef.current = null;
    }
  }, [item.id, activeEpisode?.id]);

  // Discover matching items across ALL enabled MacCMS sources (reuses 5-min cache)
  useEffect(() => {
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

    findAlternativeSourcesForMedia(item, sources, {
      signal: controller.signal,
      forceRefresh: altRefreshTick > 0,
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
  }, [item.id, item.title, item.sourceId, item.sourceName, item.isRemote, sources, realMacCmsSourceCount, altRefreshTick]);

  // Mount HLS.js / native video stream with auto-recovery
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !effectiveUrl) return;
    const refresh = new AbortController();

    setStreamError(null);
    setIsBuffering(true);
    setLevels([]);
    setCurrentLevel(-1);
    retryCountRef.current = 0;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const applyInitialSeek = () => {
      const target =
        initialResumeTime &&
          initialEpisodeId === activeEpisode?.id &&
          initialResumeTime > 5
          ? initialResumeTime
          : skipConfig.introSeconds || settings.defaultSkipIntro || 0;

      if (target > 0 && Number.isFinite(video.duration) && target < video.duration - 10) {
        video.currentTime = target;
        if (initialResumeTime && initialEpisodeId === activeEpisode?.id && initialResumeTime > 5) {
          showToast(`已续播至 ${formatTime(target)}`);
        } else if (target > 0) {
          showToast(`已自动跳过片头 ${target} 秒`);
        }
      }
      video.playbackRate = playbackRate;
      video.play().catch(() => {
        // Autoplay might be blocked; user can press play
      });
    };

    // Let HLS keep fetching during a stall. Explicit play, seek and teardown
    // cancel the pending restart so it cannot start another episode.
    let refill: number | undefined;
    const cancelRefill = () => {
      window.clearInterval(refill);
      refill = undefined;
      if (cancelPendingRefill.current === cancelRefill) cancelPendingRefill.current = null;
    };
    const resumeFromRefill = () => {
      cancelRefill();
      if (!video.error && !video.ended) video.play().catch(() => {
        setIsPlaying(false);
        setIsBuffering(false);
      });
    };
    const onSeek = () => {
      if (refill !== undefined) resumeFromRefill();
    };
    const onStall = () => {
      if (!hlsRef.current || video.paused || video.seeking || video.ended ||
          !Number.isFinite(video.duration) || video.played.length === 0 ||
          video.duration - video.currentTime < 1 || refill !== undefined) return;
      const started = performance.now();
      cancelPendingRefill.current = cancelRefill;
      video.pause();
      setIsBuffering(true);
      refill = window.setInterval(() => {
        const ahead = bufferedAhead(video.buffered, video.currentTime);
        if (ahead < refillTarget(video.duration - video.currentTime, video.playbackRate)
            && performance.now() - started < 8000) return;
        resumeFromRefill();
      }, 250);
    };
    video.addEventListener('waiting', onStall);
    video.addEventListener('play', cancelRefill);
    video.addEventListener('seeking', onSeek);

    const nativeHls = preferNativeHls(packagedApp && !isDesktopApp, video.canPlayType('application/vnd.apple.mpegurl'));
    if (isHls && !nativeHls && Hls.isSupported()) {
      const autoRoute = localMediaProxyBase && effectiveUrl.startsWith(`${localMediaProxyBase}/media?route=auto&`);
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: isDesktopApp ? 90 : 45,
        maxMaxBufferLength: isDesktopApp ? 150 : 90,
        capLevelToPlayerSize: true,
        manifestLoadingTimeOut: autoRoute ? 18000 : 10000,
        ...(autoRoute ? { levelLoadingTimeOut: 18000 } : {}),
        manifestLoadingMaxRetry: 1,
        fragLoadingTimeOut: autoRoute ? 16000 : 18000,
        fragLoadingMaxRetry: 2,
        ...(settings.blockAds !== false
          ? {
            pLoader: createAdFilterLoader((r) =>
              showToast(`已过滤插播广告约 ${Math.round(r.removedSeconds)} 秒`)
            ),
          }
          : {}),
      });
      hlsRef.current = hls;

      hls.loadSource(effectiveUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        const parsedLevels = data.levels
          .map((lvl, index) => ({
            index,
            label: lvl.height ? `${lvl.height}P` : `${Math.round((lvl.bitrate || 0) / 1000)}k`,
          }))
          .filter((l, idx, arr) => arr.findIndex((x) => x.label === l.label) === idx);
        setLevels(parsedLevels);
        if (video.readyState >= 1) applyInitialSeek();
        else video.addEventListener('loadedmetadata', applyInitialSeek, { once: true });
      });

      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        const statusCode = data.response?.code || 0;
        const provider = sources.find(s => s.id === item.sourceId);
        if (packagedApp && !data.frag && [403, 404, 410].includes(statusCode) &&
            provider && activeLine && activeEpisode && refreshAttempt.current !== refreshKey) {
          refreshAttempt.current = refreshKey;
          showToast('正在重新获取本集播放地址');
          const diagnostic = mediaDiagnostic(statusCode, false, localMediaProxyBase ? data.networkDetails : null);
          void refreshEpisodeUrl(provider, item, activeLine.name, activeEpisode.name, refresh.signal)
            .catch(() => undefined).then(url => {
              if (refresh.signal.aborted) return;
              if (url && url !== activeEpisode.url) {
                setRefreshed({ key: refreshKey, url });
              } else {
                setStreamError(diagnostic);
                setIsBuffering(false);
              }
            });
          return;
        }
        if (isDesktopApp && statusCode >= 400 && statusCode < 600 &&
          (statusCode < 500 || retryCountRef.current >= 1)) {
          setStreamError(mediaDiagnostic(statusCode, Boolean(data.frag), localMediaProxyBase ? data.networkDetails : null));
          setIsBuffering(false);
          return;
        }
        if (packagedApp && statusCode >= 400 && statusCode < 500) {
          const stage = data.frag ? '视频分片' : '播放列表';
          setStreamError(`${stage}请求失败（HTTP ${statusCode}），${statusCode === 429 ? '请稍后再试' : '请检查片源或切换线路'}。`);
          setIsBuffering(false);
          return;
        }
        const isHardHttpFailure = statusCode === 403 || statusCode === 404 || statusCode === 410;
        const canAutoFallback =
          !packagedApp &&
          Boolean(item.isRemote) &&
          activeEpisode?.url.toLowerCase().includes('.m3u8') &&
          !triedModeFallbackRef.current;

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          // Auto-switch once between proxy and direct playback when blocked or unreachable
          if (canAutoFallback && (isHardHttpFailure || retryCountRef.current >= 1)) {
            triedModeFallbackRef.current = true;
            const nextProxy = !useProxyStream;
            setUseProxyStream(nextProxy);
            showToast(
              nextProxy
                ? '直连失败，已自动切换为内置跨域中转重试'
                : `中转受限（${statusCode || '网络异常'}），已自动切换为直连播放`
            );
            return;
          }

          if (!isHardHttpFailure && retryCountRef.current < 1) {
            retryCountRef.current += 1;
            showToast(`网络波动，正在自动重连 (${retryCountRef.current}/1)`);
            hls.startLoad();
            return;
          }

          const reasonText =
            statusCode === 403
              ? useProxyStream
                ? '源站拒绝了中转服务器访问（403 地区限制），已尝试直连仍失败。请切换下方其他片源播放。'
                : '源站拒绝直接访问（403 防盗链或地区限制），请切换其他片源或线路。'
              : statusCode === 404
                ? '当前片源地址返回 404（资源已失效或节点不可达），请切换其他片源或线路。'
                : useProxyStream
                  ? '当前线路无法加载（跨域中转与直连均失败），请切换备用片源或线路。'
                  : '视频流加载失败（可能是源站限制跨域或线路已失效），请切换备用片源或尝试中转/直连。';

          setStreamError(reasonText);
          setIsBuffering(false);
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (retryCountRef.current < 1) {
            retryCountRef.current += 1;
            showToast('检测到解码异常，正在自动恢复播放');
            hls.recoverMediaError();
          } else {
            setStreamError('视频解码失败，请切换其他片源或线路。');
            setIsBuffering(false);
          }
        } else {
          setStreamError('播放器发生错误，请切换其他片源或线路重试。');
          setIsBuffering(false);
        }
      });
    } else if (isHls && video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = effectiveUrl;
      video.addEventListener('loadedmetadata', applyInitialSeek, { once: true });
    } else {
      video.src = effectiveUrl;
      video.addEventListener('loadedmetadata', applyInitialSeek, { once: true });
    }

    return () => {
      persistProgress(video.currentTime, video.duration);
      cancelRefill();
      video.removeEventListener('waiting', onStall);
      video.removeEventListener('play', cancelRefill);
      video.removeEventListener('seeking', onSeek);
      refresh.abort();
      video.removeEventListener('loadedmetadata', applyInitialSeek);
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [
    effectiveUrl,
    reloadNonce,
    activeEpisode?.id,
    activeEpisode?.url,
    activeLine?.format,
    settings.blockAds,
  ]);

  // Periodically save watch history
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (isPlaying) {
        persistProgress();
      }
    }, 3500);
    return () => window.clearInterval(timer);
  }, [isPlaying, persistProgress]);

  // Auto skip outro trigger (single-fire per episode, validated against live video element)
  useEffect(() => {
    const outro = skipConfig.outroSeconds || settings.defaultSkipOutro || 0;
    const video = videoRef.current;
    const epKey = activeEpisode ? `${item.id}::${activeEpisode.id}` : '';
    if (
      !epKey ||
      autoSkippedEpRef.current === epKey ||
      !settings.autoNextEpisode ||
      outro <= 0 ||
      !video ||
      video.readyState < 2 ||
      !Number.isFinite(video.duration) ||
      video.duration <= 60 ||
      video.currentTime <= 5 ||
      duration <= 60 ||
      currentTime <= 5 ||
      video.duration - video.currentTime > outro ||
      !activeLine ||
      currentEpIndex < 0 ||
      currentEpIndex >= activeLine.episodes.length - 1
    ) {
      return;
    }
    autoSkippedEpRef.current = epKey;
    handleNextEpisode();
  }, [
    item.id,
    activeEpisode,
    currentTime,
    duration,
    skipConfig.outroSeconds,
    settings.defaultSkipOutro,
    settings.autoNextEpisode,
    activeLine,
    currentEpIndex,
    handleNextEpisode,
  ]);

  // Fullscreen change listener
  useEffect(() => {
    const onFs = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // Controls toggle
  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (cancelPendingRefill.current) {
      cancelPendingRefill.current();
      setIsPlaying(false);
      setIsBuffering(false);
      persistProgress();
    } else if (video.paused) {
      video.play().catch(() => { });
    } else {
      video.pause();
      persistProgress();
    }
  }, [persistProgress]);

  const seekBy = useCallback(
    (delta: number) => {
      const video = videoRef.current;
      if (!video || !Number.isFinite(video.duration)) return;
      video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + delta));
      showToast(`${delta > 0 ? '快进' : '快退'} ${Math.abs(delta)} 秒`);
    },
    [showToast]
  );

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      containerRef.current?.requestFullscreen?.().catch(() => { });
    } else {
      document.exitFullscreen?.().catch(() => { });
    }
  }, []);

  const togglePip = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await video.requestPictureInPicture();
      } else {
        showToast('当前浏览器不支持画中画');
      }
    } catch {
      showToast('画中画启动失败');
    }
  }, [showToast]);

  const handleRateChange = useCallback(
    (rate: number) => {
      const video = videoRef.current;
      setPlaybackRate(rate);
      if (video) video.playbackRate = rate;
      showToast(`倍速切换至 ${rate}x`);
    },
    [showToast]
  );

  const handleQualityChange = (idx: number) => {
    setCurrentLevel(idx);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = idx;
    }
    const label = idx === -1 ? '自动画质' : levels.find((l) => l.index === idx)?.label || '';
    showToast(`画质：${label}`);
  };

  // Keyboard shortcuts
  useEffect(() => {
    if (!shortcutsEnabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.code === 'Space' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        seekBy(10);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        seekBy(-10);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const video = videoRef.current;
        if (video) {
          const next = Math.min(1, Number((video.volume + 0.1).toFixed(2)));
          video.volume = next;
          video.muted = false;
          setVolume(next);
          setMuted(false);
          showToast(`音量 ${Math.round(next * 100)}%`);
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        const video = videoRef.current;
        if (video) {
          const next = Math.max(0, Number((video.volume - 0.1).toFixed(2)));
          video.volume = next;
          setVolume(next);
          showToast(`音量 ${Math.round(next * 100)}%`);
        }
      } else if (e.key.toLowerCase() === 'm') {
        toggleMute();
      } else if (e.key.toLowerCase() === 'f') {
        toggleFullscreen();
      } else if (e.key.toLowerCase() === 'n') {
        handleNextEpisode();
      } else if (e.key === ']') {
        const idx = SPEED_OPTIONS.indexOf(playbackRate);
        if (idx >= 0 && idx < SPEED_OPTIONS.length - 1) {
          handleRateChange(SPEED_OPTIONS[idx + 1]);
        }
      } else if (e.key === '[') {
        const idx = SPEED_OPTIONS.indexOf(playbackRate);
        if (idx > 0) {
          handleRateChange(SPEED_OPTIONS[idx - 1]);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    shortcutsEnabled,
    togglePlay,
    seekBy,
    toggleMute,
    toggleFullscreen,
    handleNextEpisode,
    handleRateChange,
    playbackRate,
    showToast,
  ]);

  const revealControls = () => {
    setShowControls(true);
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
    }
    if (isPlaying) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        setShowControls(false);
      }, 2800);
    }
  };

  const handleSendDanmaku = (e: React.FormEvent) => {
    e.preventDefault();
    const text = danmakuInput.trim();
    if (!text || !activeEpisode) return;
    onAddDanmaku(item.id, activeEpisode.id, currentTime, text);
    setDanmakuInput('');
    showToast('已发送当前时间点弹幕笔记');
  };

  const objectFitClass =
    aspectRatio === 'cover'
      ? 'object-cover'
      : aspectRatio === '16:9'
        ? 'aspect-video object-fill'
        : aspectRatio === '4:3'
          ? 'aspect-[4/3] object-fill'
          : 'object-contain';

  const progressPct = duration > 0 ? (currentTime / duration) * 100 : 0;
  const bufferedPct = duration > 0 ? (bufferedEnd / duration) * 100 : 0;
  const introMarkerPct =
    duration > 0 && (skipConfig.introSeconds || 0) > 0
      ? Math.min(95, (skipConfig.introSeconds / duration) * 100)
      : 0;

  return (
    <div className={mini
      ? `fixed z-[60] ${positions[corner]} w-[min(55vw,22rem,72vh)] overflow-hidden rounded-xl border border-white/20 bg-black text-white shadow-2xl`
      : 'mx-auto max-w-[1440px] px-4 py-6 sm:px-8'}>
      {!mini && <>
      {/* Top breadcrumb & quick actions */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={() => {
              persistProgress();
              onBack();
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-hairline bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-surface-hover"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>返回</span>
          </button>
          <div className="min-w-0">
            <h1 className="truncate font-display text-lg font-bold text-ink sm:text-xl">
              {item.title}
            </h1>
            <p className="truncate text-xs text-ink-muted tabular-nums">
              {activeEpisode?.name || '正片'} · {item.sourceName} · {activeLine?.name}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onToggleBookmark(item)}
            className={`inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${isBookmarked
              ? 'border-accent bg-accent/10 text-accent'
              : 'border-hairline bg-surface text-ink hover:bg-surface-hover'
              }`}
          >
            {isBookmarked ? (
              <BookmarkCheck className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{isBookmarked ? '已追剧' : '追剧'}</span>
          </button>

          <button
            type="button"
            onClick={() => setTheaterMode((v) => !v)}
            className="hidden cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-hairline bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-surface-hover lg:inline-flex"
          >
            <span>{theaterMode ? '退出剧场模式' : '剧场模式'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowShortcuts((v) => !v)}
            className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-hairline bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-surface-hover"
          >
            <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">快捷键</span>
          </button>
        </div>
      </div>

      {activeSwitchNotice && (
        <div
          role="status"
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300"
        >
          <span>{activeSwitchNotice}</span>
          <button
            type="button"
            onClick={() => setActiveSwitchNotice(null)}
            className="shrink-0 cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium hover:bg-amber-500/20"
          >
            知道了
          </button>
        </div>
      )}

      {/* Shortcuts overlay bar */}
      {showShortcuts && (
        <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-hairline bg-surface px-4 py-3 text-xs text-ink-muted">
          <span><kbd className="font-mono text-ink">Space</kbd> 播放/暂停</span>
          <span><kbd className="font-mono text-ink">← / →</kbd> 快退/快进 10s</span>
          <span><kbd className="font-mono text-ink">↑ / ↓</kbd> 音量增减</span>
          <span><kbd className="font-mono text-ink">[ / ]</kbd> 倍速切换</span>
          <span><kbd className="font-mono text-ink">M</kbd> 静音</span>
          <span><kbd className="font-mono text-ink">F</kbd> 全屏</span>
          <span><kbd className="font-mono text-ink">N</kbd> 下一集</span>
        </div>
      )}

      </>}
      {/* The video stays mounted across navigation, search and detail overlays. */}
      <div
        className={mini ? '' : `grid gap-6 ${theaterMode ? 'grid-cols-1' : 'grid-cols-1 lg:grid-cols-[1fr_320px]'
          }`}
      >
        {/* Video Column */}
        <div className="flex flex-col">
          <div
            ref={containerRef}
            onMouseMove={revealControls}
            onMouseLeave={() => isPlaying && setShowControls(false)}
            className={mini ? 'relative aspect-video w-full bg-black' :
              'relative aspect-video w-full overflow-hidden rounded-2xl border border-hairline bg-black shadow-xl select-none'}
          >
            <video
              ref={videoRef}
              playsInline
              onClick={mini ? onRestore : togglePlay}
              onDoubleClick={mini ? undefined : toggleFullscreen}
              onPlay={() => setIsPlaying(true)}
              onPause={() => { if (!cancelPendingRefill.current) setIsPlaying(false); }}
              onWaiting={() => setIsBuffering(true)}
              onPlaying={() => setIsBuffering(false)}
              onCanPlay={() => { if (!cancelPendingRefill.current) setIsBuffering(false); }}
              onEnded={() => {
                const epKey = activeEpisode ? `${item.id}::${activeEpisode.id}` : '';
                if (epKey && autoSkippedEpRef.current === epKey) return;
                if (epKey) autoSkippedEpRef.current = epKey;
                persistProgress(duration, duration);
                if (settings.autoNextEpisode) handleNextEpisode();
              }}
              onTimeUpdate={() => {
                const video = videoRef.current;
                if (!video) return;
                setCurrentTime(video.currentTime);
                if (video.buffered.length > 0) {
                  setBufferedEnd(video.buffered.end(video.buffered.length - 1));
                }
              }}
              onLoadedMetadata={() => {
                const video = videoRef.current;
                if (video && Number.isFinite(video.duration)) {
                  setDuration(video.duration);
                }
              }}
              onError={() => {
                if (!hlsRef.current) {
                  setStreamError('当前视频地址无法播放，请切换其他片源或线路。');
                  setIsBuffering(false);
                }
              }}
              className={`h-full w-full ${objectFitClass} ${mini ? 'cursor-pointer' : ''}`}
            />

            {/* Danmaku layer */}
            {!mini && danmakuEnabled && activeDanmaku.length > 0 && (
              <div className="pointer-events-none absolute inset-x-0 top-4 bottom-20 overflow-hidden">
                {activeDanmaku.map((note, idx) => (
                  <div
                    key={note.id}
                    className="animate-danmaku absolute whitespace-nowrap text-sm font-medium text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)]"
                    style={{
                      top: `${(idx % 5) * 28 + 4}px`,
                      animationDuration: '8s',
                    }}
                  >
                    {note.text}
                  </div>
                ))}
              </div>
            )}

            {/* Buffering spinner */}
            {isBuffering && !streamError && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25">
                <div className="h-10 w-10 animate-spin rounded-full border-2 border-white/25 border-t-[#f5b742]" />
              </div>
            )}

            {mini && streamError && (
              <button onClick={onRestore} className="absolute inset-0 bg-black/80 text-sm text-white">播放出错，展开查看</button>
            )}
            {mini && isBuffering && !streamError && (
              <div className="pointer-events-none absolute inset-0 grid place-items-center text-white" role="status" aria-label="正在缓冲">
                <Loader2 className="size-5 animate-spin" aria-hidden="true" />
              </div>
            )}
            {!mini && <>
            {/* Error overlay with self-healing options */}
            {streamError && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/85 p-6 text-center text-white">
                <AlertTriangle className="mb-3 h-8 w-8 text-[#f5b742]" aria-hidden="true" />
                <p className="max-w-md text-sm font-medium">{streamError}</p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[#f5b742] px-4 py-2 text-xs font-semibold text-[#0a0b0e]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>重试播放</span>
                  </button>
                  {!packagedApp && (
                    <button
                      type="button"
                      onClick={() => {
                        triedModeFallbackRef.current = true;
                        setUseProxyStream((v) => !v);
                        setReloadNonce((n) => n + 1);
                      }}
                      className="cursor-pointer rounded-lg border border-white/25 px-4 py-2 text-xs font-medium text-white hover:bg-white/10"
                    >
                      {useProxyStream ? '切换为直连播放' : '开启内置跨域中转重试'}
                    </button>
                  )}
                  {altSources
                    .filter((s) => s.sourceId !== item.sourceId && s.item.id !== item.id)
                    .slice(0, 1)
                    .map((backup) => (
                      <button
                        key={backup.sourceId}
                        type="button"
                        onClick={() => {
                          onSwitchSourceItem(backup.item, Math.max(0, currentEpIndex), currentTime);
                          showToast(`已切换至「${backup.sourceName}」`);
                        }}
                        className="cursor-pointer rounded-lg border border-[#f5b742]/60 bg-[#f5b742]/15 px-4 py-2 text-xs font-medium text-[#f5b742] hover:bg-[#f5b742]/25"
                      >
                        切换至「{backup.sourceName}」
                      </button>
                    ))}
                </div>
              </div>
            )}

            {/* Toast feedback */}
            {toast && (
              <div className="pointer-events-none absolute top-4 left-4 rounded-lg bg-black/75 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-sm">
                {toast}
              </div>
            )}

            {/* Control bar */}
            <div
              className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-4 pb-3 pt-10 transition-opacity duration-200 ${showControls || !isPlaying ? 'opacity-100' : 'pointer-events-none opacity-0'
                }`}
            >
              {/* Seekbar */}
              <div className="group relative mb-3 flex h-4 cursor-pointer items-center">
                <div className="relative h-1 w-full rounded-full bg-white/20 transition-all group-hover:h-1.5">
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-white/35"
                    style={{ width: `${bufferedPct}%` }}
                  />
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-[#f5b742]"
                    style={{ width: `${progressPct}%` }}
                  />
                  {introMarkerPct > 0 && (
                    <div
                      title={`片头跳过点 ${skipConfig.introSeconds}s`}
                      className="absolute top-1/2 h-2.5 w-0.5 -translate-y-1/2 bg-sky-300"
                      style={{ left: `${introMarkerPct}%` }}
                    />
                  )}
                </div>
                <input
                  type="range"
                  aria-label="播放进度"
                  min={0}
                  max={duration || 100}
                  step={0.1}
                  value={currentTime}
                  onChange={(e) => {
                    const t = Number(e.target.value);
                    setCurrentTime(t);
                    if (videoRef.current) videoRef.current.currentTime = t;
                  }}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-white">
                <div className="flex items-center gap-2 sm:gap-3">
                  <button
                    type="button"
                    aria-label={isPlaying ? '暂停' : '播放'}
                    onClick={togglePlay}
                    className="cursor-pointer rounded-md p-1.5 hover:bg-white/15"
                  >
                    {isPlaying ? (
                      <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
                    ) : (
                      <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                    )}
                  </button>

                  {activeLine && activeLine.episodes.length > 1 && (
                    <button
                      type="button"
                      aria-label="下一集"
                      onClick={handleNextEpisode}
                      className="cursor-pointer rounded-md p-1.5 hover:bg-white/15"
                    >
                      <SkipForward className="h-4 w-4" aria-hidden="true" />
                    </button>
                  )}

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={muted ? '取消静音' : '静音'}
                      onClick={toggleMute}
                      className="cursor-pointer rounded-md p-1.5 hover:bg-white/15"
                    >
                      {muted || volume === 0 ? (
                        <VolumeX className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Volume2 className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                    <input
                      type="range"
                      aria-label="音量"
                      min={0}
                      max={1}
                      step={0.05}
                      value={muted ? 0 : volume}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setVolume(v);
                        setMuted(v === 0);
                        if (videoRef.current) {
                          videoRef.current.volume = v;
                          videoRef.current.muted = v === 0;
                        }
                      }}
                      className="hidden h-1 w-16 cursor-pointer accent-[#f5b742] sm:block"
                    />
                  </div>

                  <span className="font-mono text-xs text-white/90 tabular-nums">
                    {formatTime(currentTime)} / {formatTime(duration)}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 sm:gap-2">
                  {/* Quality selector */}
                  {levels.length > 1 && (
                    <select
                      aria-label="清晰度"
                      value={currentLevel}
                      onChange={(e) => handleQualityChange(Number(e.target.value))}
                      className="cursor-pointer rounded bg-white/10 px-2 py-1 text-xs text-white focus:outline-none"
                    >
                      <option value={-1} className="bg-zinc-900">
                        自动
                      </option>
                      {levels.map((lvl) => (
                        <option key={lvl.index} value={lvl.index} className="bg-zinc-900">
                          {lvl.label}
                        </option>
                      ))}
                    </select>
                  )}

                  {/* Playback speed */}
                  <select
                    aria-label="倍速"
                    value={playbackRate}
                    onChange={(e) => handleRateChange(Number(e.target.value))}
                    className="cursor-pointer rounded bg-white/10 px-2 py-1 font-mono text-xs text-white tabular-nums focus:outline-none"
                  >
                    {SPEED_OPTIONS.map((rate) => (
                      <option key={rate} value={rate} className="bg-zinc-900">
                        {rate}x
                      </option>
                    ))}
                  </select>

                  {/* Aspect ratio */}
                  <select
                    aria-label="画面比例"
                    value={aspectRatio}
                    onChange={(e) =>
                      setAspectRatio(e.target.value as AppSettings['rememberAspectRatio'])
                    }
                    className="hidden cursor-pointer rounded bg-white/10 px-2 py-1 text-xs text-white sm:block focus:outline-none"
                  >
                    <option value="contain" className="bg-zinc-900">适应</option>
                    <option value="cover" className="bg-zinc-900">铺满</option>
                    <option value="16:9" className="bg-zinc-900">16:9</option>
                    <option value="4:3" className="bg-zinc-900">4:3</option>
                  </select>

                  {/* Danmaku toggle */}
                  <button
                    type="button"
                    title={danmakuEnabled ? '关闭弹幕笔记' : '开启弹幕笔记'}
                    onClick={() => setDanmakuEnabled((v) => !v)}
                    className={`cursor-pointer rounded-md p-1.5 transition-colors hover:bg-white/15 ${danmakuEnabled ? 'text-[#f5b742]' : 'text-white/60'
                      }`}
                  >
                    <MessageSquare className="h-4 w-4" aria-hidden="true" />
                  </button>

                  {/* Picture in Picture */}
                  <button
                    type="button"
                    aria-label="画中画"
                    onClick={togglePip}
                    className="hidden cursor-pointer rounded-md p-1.5 hover:bg-white/15 sm:block"
                  >
                    <PictureInPicture2 className="h-4 w-4" aria-hidden="true" />
                  </button>

                  {/* Fullscreen */}
                  <button
                    type="button"
                    aria-label={isFullscreen ? '退出全屏' : '全屏'}
                    onClick={toggleFullscreen}
                    className="cursor-pointer rounded-md p-1.5 hover:bg-white/15"
                  >
                    {isFullscreen ? (
                      <Minimize className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Maximize className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>
            </div>
            </>}
          </div>
          {mini && (
            <div className="flex items-center bg-zinc-950 px-1 text-white">
              <button type="button" onClick={togglePlay} className="grid size-9 shrink-0 place-items-center hover:text-accent"
                aria-label={isPlaying ? '小窗暂停' : '小窗播放'}>
                {isPlaying ? <Pause size={16} /> : <Play size={16} />}
              </button>
              <button type="button" onClick={onRestore} className="min-w-0 flex-1 truncate text-left text-xs hover:text-accent"
                title={item.title}>{item.title}</button>
              <button type="button" onClick={() => setCorner(c => (c + 1) % positions.length)}
                aria-label="移动小窗" title="换个角落" className="grid size-9 shrink-0 place-items-center hover:text-accent"><Move size={15} /></button>
              <button type="button" onClick={onRestore} aria-label="还原播放器" title="还原播放器"
                className="grid size-9 shrink-0 place-items-center hover:text-accent"><Maximize size={15} /></button>
              <button type="button" onClick={onStop} aria-label="停止播放并关闭小窗" title="停止播放"
                className="grid size-9 shrink-0 place-items-center hover:text-accent"><X size={17} /></button>
            </div>
          )}
          {!mini && <>
          {/* Below player bar: danmaku note composer + proxy/skip toolbar */}
          <div className="mt-3 flex flex-col gap-3 rounded-xl border border-hairline bg-surface p-3 sm:flex-row sm:items-center sm:justify-between">
            <form onSubmit={handleSendDanmaku} className="flex flex-1 items-center gap-2">
              <input
                type="text"
                value={danmakuInput}
                onChange={(e) => setDanmakuInput(e.target.value)}
                placeholder={`在 ${formatTime(currentTime)} 添加本地弹幕笔记...`}
                className="flex-1 rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink placeholder:text-ink-subtle focus:border-accent focus:outline-none"
              />
              <button
                type="submit"
                className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-ink hover:opacity-90"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                <span>发送</span>
              </button>
            </form>

            <div className="flex items-center gap-2">
              {!packagedApp ? (
                <button
                  type="button"
                  onClick={() => {
                    setUseProxyStream((v) => !v);
                    setReloadNonce((n) => n + 1);
                    showToast(useProxyStream ? '已切换直连播放' : '已开启内置跨域中转（无需 VPN）');
                  }}
                  className={`cursor-pointer whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${useProxyStream
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-hairline bg-canvas text-ink-muted hover:text-ink'
                    }`}
                >
                  {useProxyStream ? '跨域中转中' : '直连播放'}
                </button>
              ) : (
                <span className="whitespace-nowrap rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs font-medium text-ink-muted">
                  客户端直连
                </span>
              )}

              <button
                type="button"
                onClick={() => setShowSkipPanel((v) => !v)}
                className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
              >
                <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>片头片尾</span>
              </button>
            </div>
          </div>

          {showSkipPanel && (
            <div className="mt-2 flex flex-wrap items-center gap-6 rounded-xl border border-hairline bg-surface px-4 py-3 text-xs text-ink-muted">
              <label className="flex items-center gap-2">
                <span>自动跳过片头</span>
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
                  className="w-16 rounded border border-hairline bg-canvas px-2 py-1 text-center font-mono text-ink tabular-nums"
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
                  className="w-16 rounded border border-hairline bg-canvas px-2 py-1 text-center font-mono text-ink tabular-nums"
                />
                <span>秒</span>
              </label>
            </div>
          )}

          {/* Film Synopsis */}
          <div className="mt-6 rounded-xl border border-hairline bg-surface p-5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted tabular-nums">
              {item.rating > 0 && (
                <span className="font-semibold text-accent">{item.rating.toFixed(1)} 分</span>
              )}
              <span>{item.year}</span>
              <span aria-hidden="true">·</span>
              <span>{item.region}</span>
              <span aria-hidden="true">·</span>
              <span>{item.category}</span>
              <span aria-hidden="true">·</span>
              <span>{item.sourceName}</span>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-ink-muted">{item.synopsis}</p>
            <p className="mt-3 text-xs text-ink-muted">
              导演：{item.director}
              {item.actors.length > 0 ? ` · 主演：${item.actors.join(' / ')}` : ''}
            </p>
          </div>
          </>}
        </div>

        {/* Right Sidebar: Multi-Source Switcher, Lines & Episodes */}
        {!mini && <aside className="flex flex-col rounded-2xl border border-hairline bg-surface p-4">
          {item.isRemote && realMacCmsSourceCount > 1 && (
            <div className="mb-4 border-b border-hairline pb-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Database className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                  <h2 className="text-sm font-semibold text-ink">片源切换</h2>
                  <span className="font-mono text-[11px] text-ink-subtle tabular-nums">
                    {loadingAltSources
                      ? '检索中'
                      : `${altSources.length}/${realMacCmsSourceCount}`}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={loadingAltSources}
                  onClick={() => setAltRefreshTick((t) => t + 1)}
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

              <div className="mt-2.5 flex flex-col gap-1.5">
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
                        const t = videoRef.current?.currentTime ?? currentTime;
                        persistProgress(t, videoRef.current?.duration ?? duration);
                        onSwitchSourceItem(srcMatch.item, Math.max(0, currentEpIndex), t);
                        showToast(
                          `已切换至「${srcMatch.sourceName}」${t > 5 ? `（续播 ${formatTime(t)}）` : ''
                          }`
                        );
                      }}
                      className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition-colors ${isCurrent
                        ? 'border-accent bg-accent/10 font-semibold text-accent cursor-default'
                        : 'cursor-pointer border-hairline bg-canvas text-ink hover:border-accent/60 hover:bg-surface-hover'
                        }`}
                    >
                      <span className="truncate">{srcMatch.sourceName}</span>
                      <span className="ml-2 shrink-0 font-mono text-[11px] tabular-nums opacity-75">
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
                  <p className="pt-0.5 text-[11px] text-ink-subtle">
                    暂未在其他已启用源中找到同名影片
                  </p>
                )}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between border-b border-hairline pb-3">
            <h2 className="text-sm font-semibold text-ink">播放线路与选集</h2>
            <button
              type="button"
              onClick={() => setSortAsc((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 text-xs text-ink-muted transition-colors hover:text-ink"
            >
              <ArrowUpDown className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{sortAsc ? '正序' : '倒序'}</span>
            </button>
          </div>

          {/* Line selector */}
          <div className="mt-3 flex flex-col gap-1.5">
            {item.lines.map((line) => {
              const active = line.id === activeLine?.id;
              return (
                <button
                  key={line.id}
                  type="button"
                  onClick={() => {
                    persistProgress();
                    setLineId(line.id);
                    const matchIdx = Math.min(
                      Math.max(0, currentEpIndex),
                      line.episodes.length - 1
                    );
                    setEpisodeId(line.episodes[matchIdx]?.id || line.episodes[0]?.id || '');
                  }}
                  className={`flex cursor-pointer items-center justify-between rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${active
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-hairline bg-canvas text-ink-muted hover:text-ink'
                    }`}
                >
                  <span className="truncate">{line.name}</span>
                  <span className="ml-2 shrink-0 font-mono text-[11px] uppercase opacity-75">
                    {line.format}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Episodes list */}
          <div className="mt-4 flex-1 overflow-y-auto pr-1" style={{ maxHeight: 420 }}>
            <div className="grid grid-cols-1 gap-1.5">
              {sortedEpisodes.map((ep) => {
                const active = ep.id === activeEpisode?.id;
                return (
                  <button
                    key={ep.id}
                    type="button"
                    onClick={() => {
                      persistProgress();
                      setEpisodeId(ep.id);
                    }}
                    className={`flex cursor-pointer items-center justify-between rounded-lg border px-3 py-2.5 text-left text-xs transition-colors ${active
                      ? 'border-accent bg-accent text-accent-ink font-semibold'
                      : 'border-hairline bg-canvas text-ink hover:bg-surface-hover'
                      }`}
                  >
                    <span className="truncate">{ep.name}</span>
                    {ep.durationHint && (
                      <span
                        className={`ml-2 shrink-0 font-mono text-[11px] tabular-nums ${active ? 'text-accent-ink/80' : 'text-ink-subtle'
                          }`}
                      >
                        {ep.durationHint}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Note count hint */}
          <div className="mt-4 border-t border-hairline pt-3 text-xs text-ink-muted tabular-nums">
            本集本地弹幕笔记：{episodeDanmaku.length} 条
          </div>
        </aside>}
      </div>
    </div>
  );
}
