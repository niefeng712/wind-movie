import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Hls from 'hls.js';
import { DlnaPanel } from './DlnaPanel';
import { supportsDlna } from '../services/dlna';
import { SourceSwitcher, useSourceChoices } from './SourceSwitcher';
import { resolveSwitchSourceEpisode, type EpisodeSelection, type PlaybackHandoff, bufferedAhead, refillTarget,
  clientMediaUrl, isRegionBlocked, mediaDiagnostic, preferNativeHls, isHlsMedia, createProgressWatch } from '../services/playback';
import { createSpeedSampler, type SpeedReading } from '../services/sourceSpeed';
import { hlsFailure, nextPlaybackTrace, playbackEvent } from '../services/playbackLog';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  Bookmark,
  BookmarkCheck,
  Cast,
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
import { createVodPrefetch } from '../services/vodPrefetch';
import { createAdFilterLoader } from '../services/adFilter';
import {
  refreshEpisodeUrl,
  logPlaybackEvent,
  getTauriLocalMediaProxyBase,
  isPackagedRuntime,
  isTauriRuntime,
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
  networkEpoch: number;
  mini: boolean;
  dockWidth: number;
  browserControlsHost?: HTMLElement | null;
  onRestore: () => void;
  onStop: () => void;
  item: MediaItem;
  sources: VodSource[];
  initialLineId?: string;
  initialEpisodeId?: string;
  initialResumeTime?: number;
  failedSourceIds: string[];
  initialPreferences?: PlaybackHandoff;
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
    selection: EpisodeSelection,
    resumeTimeSec: number,
    handoff?: PlaybackHandoff
  ) => void;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];

export function PlayerView({
  networkEpoch,
  mini,
  dockWidth,
  browserControlsHost,
  onRestore,
  onStop,
  item,
  sources,
  initialLineId,
  initialEpisodeId,
  initialResumeTime,
  failedSourceIds,
  initialPreferences,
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
  const [castOpen, setCastOpen] = useState(false);
  const [casting, setCasting] = useState(false);
  const canCast = supportsDlna();
  const shortcutsEnabled = !mini && !castOpen;
  const [corner, setCorner] = useState(0);
  const positions = ['right-3 bottom-3', 'left-3 bottom-3', 'left-3 top-3', 'right-3 top-3'];
  const containerRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const cancelPendingRefill = useRef<(() => void) | null>(null);
  const wantsPlayback = useRef(true);
  const lastPosition = useRef<{ key: string; time: number } | null>(null);
  const nativeRetry = useRef('');
  const triedModeFallbackRef = useRef(false);
  const autoSkippedEpRef = useRef<string | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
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
  const [volume, setVolume] = useState(initialPreferences?.volume ?? 1);
  const [muted, setMuted] = useState(initialPreferences?.muted ?? false);
  const [playbackRate, setPlaybackRate] = useState(initialPreferences?.rate ?? settings.defaultPlaybackRate ?? 1);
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
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Danmaku
  const [danmakuEnabled, setDanmakuEnabled] = useState(settings.enableDanmaku);
  const [danmakuInput, setDanmakuInput] = useState('');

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
  const trace = useMemo(() => {
    if (!isDesktopApp) return;
    if (initialPreferences?.automatic && initialPreferences.trace && selectedEpisode?.id === initialEpisodeId) {
      return initialPreferences.trace;
    }
    return nextPlaybackTrace();
  }, [refreshKey, isDesktopApp, initialPreferences, initialEpisodeId]);
  const awaitingRecovery = useRef(initialPreferences?.trace);
  const recoveryKey = `${refreshKey}:${reloadNonce}`;
  const streamError = failure?.key === recoveryKey ? failure.message : null;
  const setStreamError = (message: string | null) => setFailure(message ? { key: recoveryKey, message } : null);
  const activeEpisode = useMemo(() => selectedEpisode && refreshed?.key === refreshKey
    ? { ...selectedEpisode, url: refreshed.url } : selectedEpisode, [selectedEpisode, refreshed, refreshKey]);
  const refreshAttempt = useRef('');
  const castSession = useRef('');
  useEffect(() => {
    castSession.current = '';
    setCasting(false);
    setCastOpen(false);
  }, [refreshKey]);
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

  const isHls = isHlsMedia(activeEpisode?.url || '', activeLine?.format);
  const playbackRoute = sources.find((source) => source.id === item.sourceId)?.playbackRoute;
  // Desktop hands the address to the player, as a browser and the Android app
  // do: one request on WebView's own network settings. The local relay is only
  // the second attempt, and the first one for sources set to 直连.
  const relayBase = useRef(localMediaProxyBase);
  relayBase.current = localMediaProxyBase;
  const [relayKey, setRelayKey] = useState('');
  const viaRelay = playbackRoute === 'direct' || relayKey === refreshKey;
  const effectiveUrl = useMemo(() => {
    const raw = activeEpisode?.url || '';
    if (!raw) return '';
    if (isDesktopApp) return viaRelay ? clientMediaUrl(raw, isHls, localMediaProxyBase, playbackRoute, trace) : raw;
    if (!packagedApp && useProxyStream && isHls) {
      return `/api/proxy/m3u8?url=${encodeURIComponent(raw)}`;
    }
    return raw;
  }, [activeEpisode?.url, isHls, isDesktopApp, viaRelay, localMediaProxyBase, playbackRoute, useProxyStream, packagedApp, trace]);

  const log = (action: Parameters<typeof playbackEvent>[3], failure?: Parameters<typeof playbackEvent>[4]) => {
    if (!trace) return;
    const relay = localMediaProxyBase && effectiveUrl.startsWith(`${localMediaProxyBase}/media?route=`)
      ? localMediaProxyBase : null;
    logPlaybackEvent(playbackEvent(trace, activeEpisode?.url || '', relay, action, failure));
  };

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
    triedModeFallbackRef.current = false;
    autoSkippedEpRef.current = null;
    setUseProxyStream(Boolean(!packagedApp && item.isRemote && settings.preferProxyForRemote));
  }, [item.id, initialLineId, initialEpisodeId, item.lines, item.isRemote, settings.preferProxyForRemote, packagedApp]);

  // Reset playback state and one-time guards when switching episode
  useEffect(() => {
    triedModeFallbackRef.current = false;
    nativeRetry.current = '';
    wantsPlayback.current = true;
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
    if (autoSkippedEpRef.current && autoSkippedEpRef.current !== `${item.id}::${activeEpisode?.id || ''}`) {
      autoSkippedEpRef.current = null;
    }
  }, [item.id, activeEpisode?.id]);

  // Positional labels invented for display are not evidence of an episode match.
  const episodeName = activeEpisode?.generatedName ? '' : activeEpisode?.name ?? '';
  const sourceChoices = useSourceChoices(item, sources, episodeName);
  const backup = sourceChoices.choices.find(row => row.item && row.selection);
  const automaticSwitch = useRef('');
  const failures = activeEpisode?.id === initialEpisodeId ? failedSourceIds : [];
  // True when the second attempt is starting instead of an error.
  const tryRelay = () => {
    if (!isDesktopApp || !isHls || viaRelay || !relayBase.current) return false;
    log('改用本机中转');
    awaitingRecovery.current = trace;
    showToast('直接播放失败，改用本机中转重试');
    setIsBuffering(true);
    setRelayKey(refreshKey);
    return true;
  };
  const retryPlayback = () => {
    awaitingRecovery.current = trace;
    wantsPlayback.current = true;
    setRelayKey('');
    setStreamError(null);
    setReloadNonce(n => n + 1);
  };
  const previousNetwork = useRef(networkEpoch);
  useEffect(() => {
    if (networkEpoch === previousNetwork.current) return;
    previousNetwork.current = networkEpoch;
    refreshAttempt.current = '';
    nativeRetry.current = '';
    if (!casting && wantsPlayback.current && (streamError || videoRef.current?.error)) {
      log('网络变化重试');
      retryPlayback();
    }
  }, [networkEpoch]);
  const handoff = (automatic: boolean): PlaybackHandoff => ({ automatic,
    trace: automatic ? trace : undefined,
    failedSourceIds: automatic ? [...new Set([...failures, item.sourceId])] : [],
    volume: videoRef.current?.volume ?? volume, muted: videoRef.current?.muted ?? muted,
    rate: videoRef.current?.playbackRate ?? playbackRate,
  });
  useEffect(() => {
    if (!streamError) return;
    awaitingRecovery.current = undefined;
    log('当前源播放失败');
  }, [streamError, recoveryKey]);
  useEffect(() => {
    if (streamError && !casting && wantsPlayback.current && !sourceChoices.loading &&
        !sourceChoices.choices.some(row => row.item && row.selection && !failures.includes(row.sourceId))) {
      log('无可用同集备用源');
    }
  }, [streamError, recoveryKey, sourceChoices.loading, casting]);
  useEffect(() => {
    if (!streamError || casting || !wantsPlayback.current || automaticSwitch.current === recoveryKey) return;
    const next = sourceChoices.choices.find(row => row.item && row.selection &&
      !failures.includes(row.sourceId));
    if (!next?.item || !next.selection) return;
    automaticSwitch.current = recoveryKey;
    log('自动同集换源');
    const time = videoRef.current?.currentTime || currentTime ||
      (lastPosition.current?.key === refreshKey ? lastPosition.current.time :
        initialEpisodeId === activeEpisode?.id ? initialResumeTime : 0) || 0;
    persistProgress(time, videoRef.current?.duration ?? duration);
    onSwitchSourceItem(next.item, next.selection, time, handoff(true));
  }, [streamError, casting, recoveryKey, sourceChoices.choices, failedSourceIds, currentTime, initialResumeTime]);
  const switchTo = (target: MediaItem, selection?: EpisodeSelection) => {
    if (!selection) return;
    const time = videoRef.current?.currentTime || currentTime;
    persistProgress(time, videoRef.current?.duration ?? duration);
    onSwitchSourceItem(target, selection, time, handoff(false));
  };

  const [speeds, setSpeeds] = useState<Record<string, SpeedReading>>({});
  const sampler = useRef<ReturnType<typeof createSpeedSampler>>(undefined);
  const sampleRequests = JSON.stringify(sourceChoices.choices.flatMap(choice => {
    if (choice.current) {
      const native = !isDesktopApp && preferNativeHls(packagedApp, videoRef.current?.canPlayType('application/vnd.apple.mpegurl') ?? '');
      return native && activeEpisode?.url ? [{ id: choice.sourceId, url: activeEpisode.url, hls: isHls }] : [];
    }
    const line = choice.item?.lines.find(row => row.id === choice.selection?.lineId);
    const episode = line?.episodes.find(row => row.id === choice.selection?.episodeId);
    if (!episode?.url) return [];
    const mode = sources.find(source => source.id === choice.sourceId)?.playbackRoute;
    const hls = isHlsMedia(episode.url, line?.format);
    if (isDesktopApp && hls && localMediaProxyBase === undefined) return [];
    // Probe the way playback would reach it.
    const relay = isDesktopApp ? clientMediaUrl(episode.url, hls, localMediaProxyBase, mode, 'speed') : episode.url;
    const url = mode === 'direct' ? relay : episode.url;
    return [{ id: choice.sourceId, url, hls, fallback: relay !== url ? relay : undefined }];
  }));
  // Sample right away, even during playback: a rough number beats no number.
  // Casting and buffering do not postpone it.
  useEffect(() => {
    setSpeeds({});
    const run = createSpeedSampler((id, reading) => setSpeeds(old => ({ ...old, [id]: reading })));
    sampler.current = run;
    return () => run.stop();
  }, [refreshKey, networkEpoch]);
  // Alternatives arrive one by one. Adding them must not restart running probes.
  useEffect(() => { sampler.current?.add(JSON.parse(sampleRequests)); }, [sampleRequests, refreshKey, networkEpoch]);

  useEffect(() => {
    const stalled = createProgressWatch();
    const timer = window.setInterval(() => {
      const video = videoRef.current;
      const playing = !!video && !casting && wantsPlayback.current && !video.paused && !video.ended &&
        !video.seeking && !document.hidden && !streamError;
      if (stalled(video?.currentTime ?? 0, playing, performance.now())) {
        log('播放停滞', { stage: '播放器', reason: '超时' });
        if (tryRelay()) return;
        setStreamError('播放长时间无进展，请重试或切换片源。');
        setIsBuffering(false);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [refreshKey, effectiveUrl, reloadNonce, casting, streamError]);

  // Mount HLS.js / native video stream with auto-recovery
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !effectiveUrl) return;
    const refresh = new AbortController();
    // Apply the handoff before any network request: the next source may fail
    // before metadata exists, and a third source must still inherit settings.
    video.volume = volume;
    video.muted = muted;
    // Loading a new resource resets playbackRate to defaultPlaybackRate.
    // Keep both in sync, including sources that fail before metadata arrives.
    video.defaultPlaybackRate = playbackRate;
    video.playbackRate = playbackRate;

    setStreamError(null);
    setIsBuffering(true);
    setLevels([]);
    setCurrentLevel(-1);
    let networkAttempts = 0;
    let mediaRecoveryAttempts = 0;
    let successfulFragments = 0;
    let recoveryPosition = 0;
    let reconnectTimer: number | undefined;
    const saved = lastPosition.current?.key === refreshKey ? lastPosition.current.time : undefined;
    const resume = saved ?? (initialEpisodeId === activeEpisode?.id ? initialResumeTime : undefined);
    const rememberPosition = () => {
      if (video.readyState >= 1 && !video.ended && Number.isFinite(video.currentTime)) {
        lastPosition.current = { key: refreshKey, time: video.currentTime };
      }
    };
    const onProgress = () => {
      rememberPosition();
      if (trace && awaitingRecovery.current === trace && !video.paused && !video.seeking &&
          !video.ended && video.readyState >= 2 && video.currentTime > 0) {
        awaitingRecovery.current = undefined;
        log('恢复播放');
      }
      // Downloading the same damaged fragment again isn't a successful decode.
      if (!video.paused && !video.seeking && video.currentTime >= recoveryPosition + 5) {
        mediaRecoveryAttempts = 0;
        nativeRetry.current = '';
      }
    };
    video.addEventListener('timeupdate', onProgress);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const applyInitialSeek = () => {
      const target = saved ?? (resume || skipConfig.introSeconds || settings.defaultSkipIntro || 0);

      if (target > 0 && Number.isFinite(video.duration) && video.duration > .25) {
        video.currentTime = Math.min(target, video.duration - .25);
        if (saved !== undefined || (resume && resume > 5)) {
          showToast(`已续播至 ${formatTime(target)}`);
        } else if (target > 0) {
          showToast(`已自动跳过片头 ${target} 秒`);
        }
      }
      // The user can change controls while this resource is loading. The
      // default rate tracks that choice; volume and mute already live on video.
      video.playbackRate = video.defaultPlaybackRate;
      if (castSession.current === refreshKey || !wantsPlayback.current) return;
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
    const prefetch = createVodPrefetch(() => hlsRef.current);
    const onSeek = () => {
      rememberPosition();
      recoveryPosition = video.currentTime;
      prefetch.reset();
      if (refill !== undefined) resumeFromRefill();
    };
    const onStall = () => {
      if (!hlsRef.current || video.paused || video.seeking || video.ended ||
          !Number.isFinite(video.duration) || video.played.length === 0 ||
          video.duration - video.currentTime < 1 || refill !== undefined) return;
      prefetch.onStall();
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
      const relayed = localMediaProxyBase && effectiveUrl.startsWith(`${localMediaProxyBase}/media?route=`);
      const hls = new Hls({
        enableWorker: true,
        progressive: true,
        startPosition: resume ?? -1,
        ...(packagedApp ? { fLoader: prefetch.FragmentLoader } : {}),
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: isDesktopApp ? 90 : 45,
        maxMaxBufferLength: isDesktopApp ? 150 : 90,
        capLevelToPlayerSize: true,
        manifestLoadingTimeOut: relayed ? 18000 : 10000,
        ...(relayed ? { levelLoadingTimeOut: 18000 } : {}),
        manifestLoadingMaxRetry: 1,
        fragLoadPolicy: { default: {
          maxTimeToFirstByteMs: relayed ? 18000 : 16000, maxLoadTimeMs: 120000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2000 },
          errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2000 },
        } },
        fragLoadingMaxRetry: 2,
        pLoader: createAdFilterLoader(
          r => showToast(`已过滤插播广告约 ${Math.round(r.removedSeconds)} 秒`),
          text => {
            // Decide before the first fragment's loading mode is captured.
            // Master playlists have no segments, so retain the media policy.
            if (!/^#EXTINF:/m.test(text) || !hlsRef.current) return;
            const encrypted = text.split(/\r?\n/).some(line =>
              /^#EXT-X-KEY:/i.test(line) && !/\bMETHOD=NONE(?:,|\s|$)/i.test(line));
            hlsRef.current.config.progressive = !encrypted;
          },
          settings.blockAds !== false
        ),
      });
      hlsRef.current = hls;
      let manifestParsed = false;
      hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
        if (data.frag.type !== 'main') return;
        const { loaded, loading } = data.frag.stats;
        if (loaded > 0 && typeof data.frag.sn === 'number' && ++successfulFragments >= 2) networkAttempts = 0;
        const elapsed = loading.end - loading.start;
        if (loaded > 0 && elapsed > 0) setSpeeds(old => ({ ...old, [item.sourceId]: {
          state: 'ready', bytesPerSecond: loaded * 1000 / elapsed, sampledAt: Date.now(), sample: false,
        } }));
      });

      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        manifestParsed = true;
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

      let lastWarning = -Infinity;
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (trace && !refresh.signal.aborted && (data.fatal || (data.type === Hls.ErrorTypes.NETWORK_ERROR &&
            /load(error|timeout)/i.test(data.details) && performance.now() - lastWarning > 5000))) {
          lastWarning = performance.now();
          log(data.fatal ? '播放请求失败' : '请求异常（非致命）', hlsFailure(data));
        }
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && tryRelay()) return;
        const statusCode = data.response?.code || 0;
        if (localMediaProxyBase && isRegionBlocked(data.networkDetails)) {
          setStreamError(mediaDiagnostic(statusCode, Boolean(data.frag), data.networkDetails, localMediaProxyBase));
          setIsBuffering(false);
          return;
        }
        const provider = sources.find(s => s.id === item.sourceId);
        if (packagedApp && !data.frag && [403, 404, 410].includes(statusCode) &&
            provider && activeLine && activeEpisode && !activeEpisode.generatedName && refreshAttempt.current !== refreshKey) {
          refreshAttempt.current = refreshKey;
          log('开始刷新地址');
          showToast('正在重新获取本集播放地址');
          const diagnostic = mediaDiagnostic(statusCode, false, localMediaProxyBase ? data.networkDetails : null);
          let refreshFailed = false;
          void refreshEpisodeUrl(provider, item, activeLine.name, activeEpisode.name, refresh.signal)
            .catch(() => { refreshFailed = true; return undefined; }).then(url => {
              if (refresh.signal.aborted) return;
              if (url && url !== activeEpisode.url) {
                log('刷新地址已变化');
                awaitingRecovery.current = trace;
                // The failed route belongs to the expired address. Give the new
                // URL its own direct attempt without resetting episode progress.
                setRelayKey('');
                setRefreshed({ key: refreshKey, url });
              } else {
                log(refreshFailed ? '刷新接口失败' : url ? '刷新地址未变' : '刷新无匹配地址');
                setStreamError(diagnostic);
                setIsBuffering(false);
              }
            });
          return;
        }
        if (isDesktopApp && statusCode >= 400 && statusCode < 600 &&
          (statusCode < 500 || networkAttempts >= 1)) {
          setStreamError(mediaDiagnostic(statusCode, Boolean(data.frag), localMediaProxyBase ? data.networkDetails : null, localMediaProxyBase));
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
          isHls &&
          !triedModeFallbackRef.current;

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          // Auto-switch once between proxy and direct playback when blocked or unreachable
          if (canAutoFallback && (isHardHttpFailure || networkAttempts >= 1)) {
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

          if (!isHardHttpFailure && networkAttempts < 1) {
            networkAttempts++;
            successfulFragments = 0;
            showToast(`网络波动，正在自动重连 (${networkAttempts}/1)`);
            // startLoad needs parsed levels. Before that point only loadSource
            // actually issues another manifest GET. Let fatal teardown finish first.
            reconnectTimer = window.setTimeout(() => {
              if (refresh.signal.aborted || hlsRef.current !== hls || castSession.current === refreshKey) return;
              log('网络重连');
              awaitingRecovery.current = trace;
              if (manifestParsed) hls.startLoad(video.currentTime);
              else hls.loadSource(effectiveUrl);
            }, 300);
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
          if (mediaRecoveryAttempts < 1) {
            mediaRecoveryAttempts += 1;
            recoveryPosition = video.currentTime;
            log('尝试解码恢复');
            awaitingRecovery.current = trace;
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
      hls.loadSource(effectiveUrl);
      hls.attachMedia(video);
    } else {
      const retryNative = () => {
        if (!wantsPlayback.current || castSession.current === refreshKey) return;
        log('原生视频失败', { stage: '视频',
          reason: ['未知错误', '中止', '网络异常', '解码异常', '格式不支持'][video.error?.code ?? 0] });
        // Chromium can report a failed first HTTP request as unsupported media
        // because it has not received enough bytes to identify the container.
        const transient = video.error?.code === MediaError.MEDIA_ERR_NETWORK ||
          (video.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED && video.readyState === 0);
        if (transient && /^https?:/i.test(effectiveUrl) && nativeRetry.current !== refreshKey) {
          nativeRetry.current = refreshKey;
          showToast('网络波动，正在自动重连 (1/1)');
          reconnectTimer = window.setTimeout(() => {
            if (!refresh.signal.aborted && wantsPlayback.current && castSession.current !== refreshKey) {
              log('网络重连');
              retryPlayback();
            }
          }, 500);
          return;
        }
        setStreamError('当前视频地址无法播放，请切换其他片源或线路。');
        setIsBuffering(false);
      };
      video.addEventListener('error', retryNative, { signal: refresh.signal });
      video.addEventListener('loadedmetadata', applyInitialSeek, { once: true });
      video.src = effectiveUrl;
    }

    return () => {
      rememberPosition();
      persistProgress(video.currentTime, video.duration);
      window.clearTimeout(reconnectTimer);
      video.removeEventListener('timeupdate', onProgress);
      cancelRefill();
      video.removeEventListener('waiting', onStall);
      video.removeEventListener('play', cancelRefill);
      video.removeEventListener('seeking', onSeek);
      refresh.abort();
      prefetch.reset();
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
      wantsPlayback.current = false;
      cancelPendingRefill.current();
      setIsPlaying(false);
      setIsBuffering(false);
      persistProgress();
    } else if (video.paused) {
      wantsPlayback.current = true;
      video.play().catch(() => { });
    } else {
      wantsPlayback.current = false;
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
      if (video) {
        video.defaultPlaybackRate = rate;
        video.playbackRate = rate;
      }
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
      // In the permanent desktop layout the browser and splitter keep their
      // own keyboard actions. Playback shortcuts belong to the player pane.
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey ||
          (dockWidth > 0 && (!target || !playerRef.current?.contains(target)))) return;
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
    dockWidth,
    togglePlay,
    seekBy,
    toggleMute,
    toggleFullscreen,
    handleNextEpisode,
    handleRateChange,
    playbackRate,
    showToast,
  ]);

  const revealControls = useCallback(() => {
    setShowControls(true);
    if (hideControlsTimerRef.current !== null) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    if (isPlaying) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        hideControlsTimerRef.current = null;
        setShowControls(false);
      }, 3000);
    }
  }, [isPlaying]);

  const handlePointerActivity = (event: React.PointerEvent<HTMLDivElement>) => {
    const previous = lastPointerRef.current;
    // WebView can resend pointer events at the same coordinates after a
    // repaint or hit-test change. Only actual movement restarts the idle time.
    if (previous?.x === event.clientX && previous.y === event.clientY) return;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    revealControls();
  };

  // Start the idle timer even when playback begins without a pointer movement.
  // Pausing and unmounting cancel the previous playback session's pending hide.
  useEffect(() => {
    revealControls();
    return () => {
      if (hideControlsTimerRef.current !== null) {
        window.clearTimeout(hideControlsTimerRef.current);
        hideControlsTimerRef.current = null;
      }
    };
  }, [revealControls]);

  const handleSendDanmaku = (e: React.FormEvent) => {
    e.preventDefault();
    const text = danmakuInput.trim();
    if (!text || !activeEpisode) return;
    onAddDanmaku(item.id, activeEpisode.id, currentTime, text);
    setDanmakuInput('');
    showToast('已发送当前时间点弹幕笔记');
  };

  const selectionControls = !mini && (
    <aside aria-label="播放选集控制" className="flex flex-col rounded-2xl border border-hairline bg-surface p-4">
      <SourceSwitcher state={sourceChoices} onSelect={switchTo} sidebar={!isDesktopApp} speeds={speeds} />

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
                if (active) return;
                const selection = resolveSwitchSourceEpisode([line], episodeName);
                if (!selection) return showToast('该线路未匹配到当前集或本期，已保留原线路');
                switchTo(item, selection);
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
        <div className={isDesktopApp ? "grid grid-cols-2 gap-1.5 sm:grid-cols-3" : "grid grid-cols-1 gap-1.5"}>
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
    </aside>
  );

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
    <div ref={playerRef} aria-label={mini ? '停靠播放器' : '播放器'} tabIndex={-1}
      onPointerDown={event => {
        if (dockWidth && !(event.target as HTMLElement).closest('button,input,select,textarea')) {
          playerRef.current?.focus({ preventScroll: true });
        }
      }}
      className={mini
      ? `fixed z-[60] ${positions[corner]} w-[min(55vw,22rem,72vh)] overflow-hidden rounded-xl border border-white/20 bg-black text-white shadow-2xl`
      : dockWidth ? '@container min-w-0 p-3 outline-none' : 'mx-auto max-w-[1440px] px-4 py-6 sm:px-8'}>
      {!mini && <>
      {/* Top breadcrumb & quick actions */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {!dockWidth && <button
            type="button"
            onClick={() => {
              persistProgress();
              onBack();
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-hairline bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-surface-hover"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>返回</span>
          </button>}
          <div className="min-w-0">
            <h1 className="truncate font-display text-lg font-bold text-ink sm:text-xl">
              {item.title}
            </h1>
            <p className="truncate text-xs text-ink-muted tabular-nums">
              {activeEpisode?.name || '正片'} · {item.sourceName} · {activeLine?.name}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {dockWidth > 0 && <button type="button" onClick={onStop} aria-label="停止播放"
            className="cursor-pointer rounded-lg border border-hairline p-2 text-ink-muted hover:text-ink" title="停止播放">
            <X className="size-4" aria-hidden="true" />
          </button>}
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

          {!dockWidth && <button
            type="button"
            onClick={() => setTheaterMode((v) => !v)}
            className="hidden cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-hairline bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-surface-hover lg:inline-flex"
          >
            <span>{theaterMode ? '退出剧场模式' : '剧场模式'}</span>
          </button>}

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
        className={mini ? '' : dockWidth ? 'grid min-w-0 grid-cols-1 gap-4' : `grid gap-6 ${theaterMode ? 'grid-cols-1' : 'grid-cols-1 lg:grid-cols-[1fr_320px]'
          }`}
      >
        {/* Video Column */}
        <div className="flex min-w-0 flex-col">
          <div
            ref={containerRef}
            onPointerEnter={handlePointerActivity}
            onPointerMove={handlePointerActivity}
            onPointerLeave={handlePointerActivity}
            onPointerDown={revealControls}
            onKeyDown={revealControls}
            className={mini ? 'relative aspect-video w-full bg-black' :
              `relative aspect-video w-full ${dockWidth ? 'min-h-[220px] ' : ''}overflow-hidden rounded-2xl border border-hairline bg-black shadow-xl select-none`}
          >
            <video
              ref={videoRef}
              playsInline
              onClick={mini ? onRestore : togglePlay}
              onDoubleClick={mini ? undefined : toggleFullscreen}
              onPlay={() => {
                wantsPlayback.current = true;
                if (castSession.current && hlsRef.current && !hlsRef.current.loadingEnabled) hlsRef.current.startLoad();
                setIsPlaying(true);
              }}
              onPause={() => { if (!cancelPendingRefill.current) setIsPlaying(false); }}
              onVolumeChange={event => { setVolume(event.currentTarget.volume); setMuted(event.currentTarget.muted); }}
              onRateChange={event => {
                const video = event.currentTarget;
                if (video.readyState === 0) return;
                if (video.defaultPlaybackRate !== video.playbackRate) video.defaultPlaybackRate = video.playbackRate;
                setPlaybackRate(video.playbackRate);
              }}
              onWaiting={() => setIsBuffering(true)}
              onPlaying={() => { setIsPlaying(true); setIsBuffering(false); }}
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
                <p className="max-w-md select-text break-words text-sm font-medium">{streamError}</p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => { log('手动重试'); nativeRetry.current = ''; refreshAttempt.current = ''; retryPlayback(); }}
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
                  {backup?.item && (
                    <button
                      type="button"
                      onClick={() => backup.item && switchTo(backup.item, backup.selection)}
                      className="cursor-pointer rounded-lg border border-[#f5b742]/60 bg-[#f5b742]/15 px-4 py-2 text-xs font-medium text-[#f5b742] hover:bg-[#f5b742]/25"
                    >
                      切换至「{backup.name}」
                    </button>
                  )}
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
              className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2.5 pb-1.5 pt-3 transition-opacity duration-200 ${showControls || !isPlaying ? 'opacity-100' : 'pointer-events-none opacity-0'
                }`}
            >
              {/* Seekbar */}
              <div className="group relative mb-1 flex h-3 cursor-pointer items-center">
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

              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-white">
                <div className="flex shrink-0 items-center gap-1 @[480px]:gap-1.5">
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
                      className="hidden h-1 w-16 cursor-pointer accent-[#f5b742] @[480px]:block"
                    />
                  </div>

                  <span className="font-mono text-xs text-white/90 tabular-nums">
                    {formatTime(currentTime)} / {formatTime(duration)}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-1 @[480px]:gap-1.5">
                  {canCast && <button type="button" onClick={() => setCastOpen(true)}
                    aria-label={casting ? '投屏中' : '投屏'} title={casting ? '投屏中' : '投屏'}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md p-1.5 text-xs hover:bg-white/15">
                    <Cast className="size-4" aria-hidden="true" />{casting ? '投屏中' : '投屏'}
                  </button>}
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
                    className="hidden cursor-pointer rounded bg-white/10 px-2 py-1 text-xs text-white @[480px]:block focus:outline-none"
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
                    className="hidden cursor-pointer rounded-md p-1.5 hover:bg-white/15 @[480px]:block"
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
            {canCast && (
              <DlnaPanel key={refreshKey} open={castOpen && !mini} close={() => setCastOpen(false)}
                inPlayer={dockWidth > 0 && !isFullscreen}
                title={item.title + ' · ' + (activeEpisode?.name || '正片')} hls={isHls} url={activeEpisode?.url || ''}
                position={() => videoRef.current?.currentTime || 0}
                onConnected={() => {
                  castSession.current = refreshKey;
                  setCasting(true);
                  cancelPendingRefill.current?.();
                  videoRef.current?.pause();
                  hlsRef.current?.stopLoad();
                  setIsBuffering(false);
                  setIsPlaying(false);
                }}
                onDisconnected={() => {
                  castSession.current = '';
                  setCasting(false);
                  if (hlsRef.current && !hlsRef.current.loadingEnabled) hlsRef.current.startLoad();
                }} />
            )}
          </div>
          {mini && (
            <div className="flex items-center bg-zinc-950 px-1 text-white">
              <button type="button" onClick={togglePlay} className="grid size-9 shrink-0 place-items-center hover:text-accent"
                aria-label={isPlaying ? '小窗暂停' : '小窗播放'}>
                {isPlaying ? <Pause size={16} /> : <Play size={16} />}
              </button>
              <button type="button" onClick={onRestore} className="min-w-0 flex-1 truncate text-left text-xs hover:text-accent"
                title={item.title}>{item.title}</button>
              {!dockWidth && <button type="button" onClick={() => setCorner(c => (c + 1) % positions.length)}
                aria-label="移动小窗" title="换个角落" className="grid size-9 shrink-0 place-items-center hover:text-accent"><Move size={15} /></button>
              }
              <button type="button" onClick={onRestore} aria-label="还原播放器" title="还原播放器"
                className="grid size-9 shrink-0 place-items-center hover:text-accent"><Maximize size={15} /></button>
              <button type="button" onClick={onStop} aria-label="停止播放并关闭小窗" title="停止播放"
                className="grid size-9 shrink-0 place-items-center hover:text-accent"><X size={17} /></button>
            </div>
          )}
          {!mini && <>
          {/* Below player bar: danmaku note composer + proxy/skip toolbar */}
          <div className="mt-3 flex flex-col gap-3 rounded-xl border border-hairline bg-surface p-3 @[640px]:flex-row @[640px]:items-center @[640px]:justify-between">
            <form onSubmit={handleSendDanmaku} className="flex min-w-0 flex-1 items-center gap-2">
              <input
                type="text"
                value={danmakuInput}
                onChange={(e) => setDanmakuInput(e.target.value)}
                placeholder={`在 ${formatTime(currentTime)} 添加本地弹幕笔记...`}
                className="min-w-0 flex-1 rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink placeholder:text-ink-subtle focus:border-accent focus:outline-none"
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

        {!isDesktopApp && selectionControls}
        {isDesktopApp && browserControlsHost && createPortal(selectionControls, browserControlsHost)}
      </div>
    </div>
  );
}
