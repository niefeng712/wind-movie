import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Download,
  Moon,
  Plus,
  RefreshCw,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import { probePlayback } from '../services/mediaProbe';
import { validBackupUrls } from '../services/feedNetwork';
import { newSources, saveJsonFile } from '../services/sourceFiles';
import { DEFAULT_GENRES } from '../data/catalog';
import {
  clearAllLocalData,
  exportBackupJson,
  parseBackupJson,
  saveAutoBackupSnapshot,
  type BackupPayload,
} from '../services/storage';
import {
  fetchAndParseSourceImportUrl,
  isPackagedRuntime,
  isTauriRuntime,
  parseSourceImportDetailed,
  clearCatalogPageCache,
  probeVodSource,
  tauriOpenExternalUrl,
} from '../services/vodAdapter';
import {
  clearDesktopAppLogs,
  desktopUpdate,
  formatUpdateBytes,
  formatUpdateSpeed,
  getDesktopAppLogs,
  getDesktopUpdateLabels,
  selectMobileAsset,
  androidInstaller,
  androidUpdate,
  type DesktopAppLogs,
  type DesktopUpdateInfo,
  type DesktopUpdateMode,
  type DesktopUpdateProgress,
} from '../services/update';
import type { AppSettings, VodSource, VodSourceType } from '../types/movie';

interface SourceManagerViewProps {
  sources: VodSource[];
  genres: string[];
  settings: AppSettings;
  onUpdateSources: (updater: VodSource[] | ((prev: VodSource[]) => VodSource[])) => void;
  onUpdateGenres: (genres: string[]) => void;
  onUpdateSettings: (settings: AppSettings) => void;
  onRestoreBackup: (payload: BackupPayload) => void;
  onResetAll: () => void;
}

const TYPE_LABELS: Record<VodSourceType, string> = {
  builtin: '内置精选',
  maccms: 'MacCMS JSON',
  m3u8: 'M3U8 清单',
  'js-rule': '声明式扩展',
};

function sourceTypeLabel(source: VodSource) {
  if (source.type !== 'maccms') return TYPE_LABELS[source.type];
  const tvbox = source.provider === 'tvbox' || source.id.startsWith('tvbox-');
  const xml = source.format === 'xml' || source.lastProbe?.detectedFormat === 'maccms-xml';
  return `${tvbox ? 'TVBox' : 'MacCMS'} ${xml ? 'XML' : 'JSON'}`;
}

function readBackupInput(form: HTMLFormElement, primary: string) {
  const input = form.elements.namedItem('backups') as HTMLTextAreaElement | null;
  if (!input) return [];
  const entries = [...new Set(input.value.split(/\s+/).filter(Boolean))];
  const urls = validBackupUrls(primary, entries);
  if (urls.length !== entries.length) {
    input.setCustomValidity('最多填写两个不同于主接口的 HTTPS 地址，不含用户名和密码');
    input.reportValidity();
    return null;
  }
  return urls;
}

export function SourceManagerView({
  sources,
  genres,
  settings,
  onUpdateSources,
  onUpdateGenres,
  onUpdateSettings,
  onRestoreBackup,
  onResetAll,
}: SourceManagerViewProps) {
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probingAll, setProbingAll] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [newGenreInput, setNewGenreInput] = useState('');

  const packagedApp = useMemo(() => isPackagedRuntime(), []);

  const isDesktopApp = useMemo(() => isTauriRuntime(), []);

  const installAndroid = androidInstaller();
  // In-app update check state
  const CURRENT_VERSION = '3.3.2';
  const [pendingBackup, setPendingBackup] = useState<BackupPayload | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateElapsedSec, setUpdateElapsedSec] = useState(0);
  const updateStartedAtRef = useRef<number | null>(null);
  const [updateProgress, setUpdateProgress] = useState<DesktopUpdateProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [copiedUpdateLog, setCopiedUpdateLog] = useState(false);
  const updatePollRef = useRef<number | null>(null);
  const updateLogBoxRef = useRef<HTMLDivElement>(null);
  const [appLogs, setAppLogs] = useState<DesktopAppLogs | null>(null);
  const [appLogTab, setAppLogTab] = useState<'app' | 'update'>('app');
  const [loadingAppLogs, setLoadingAppLogs] = useState(false);
  const [appLogFeedback, setAppLogFeedback] = useState<string | null>(null);
  const appLogBoxRef = useRef<HTMLDivElement>(null);
  const [updateInfo, setUpdateInfo] = useState<{
    status: 'latest' | 'available' | 'error';
    latestVersion?: string;
    notes?: string;
    downloadUrl?: string;
    apk?: ReturnType<typeof androidUpdate>;
    releasePage?: string;
    mode?: DesktopUpdateMode;
    error?: string;
  } | null>(null);

  const loadAppLogs = async () => {
    if (!isDesktopApp) return;
    setLoadingAppLogs(true);
    try {
      const data = await getDesktopAppLogs();
      setAppLogs(data);
    } catch {
      setAppLogFeedback('读取日志失败');
    } finally {
      setLoadingAppLogs(false);
    }
  };

  const handleCopyAppLogs = async () => {
    const lines = appLogTab === 'app' ? appLogs?.lines ?? [] : appLogs?.updateLines ?? [];
    if (lines.length === 0) return;
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setAppLogFeedback('已复制日志');
      window.setTimeout(() => setAppLogFeedback(null), 2000);
    } catch {
      setAppLogFeedback('复制失败');
      window.setTimeout(() => setAppLogFeedback(null), 2000);
    }
  };

  const handleClearAppLogs = async () => {
    if (!isDesktopApp) return;
    try {
      await clearDesktopAppLogs();
      await loadAppLogs();
      setAppLogFeedback('已清空运行日志');
      window.setTimeout(() => setAppLogFeedback(null), 2000);
    } catch {
      setAppLogFeedback('清空失败');
      window.setTimeout(() => setAppLogFeedback(null), 2000);
    }
  };

  const stopUpdatePolling = () => {
    if (updatePollRef.current !== null) {
      window.clearInterval(updatePollRef.current);
      updatePollRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      stopUpdatePolling();
    };
  }, []);

  useEffect(() => {
    if (isDesktopApp) {
      void loadAppLogs();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDesktopApp]);

  useEffect(() => {
    if (appLogBoxRef.current) {
      appLogBoxRef.current.scrollTop = appLogBoxRef.current.scrollHeight;
    }
  }, [appLogs, appLogTab]);

  useEffect(() => {
    if (updateLogBoxRef.current) {
      updateLogBoxRef.current.scrollTop = updateLogBoxRef.current.scrollHeight;
    }
  }, [updateProgress?.logs.length]);

  const isVersionNewer = (latest: string, current: string) => {
    const a = latest.split('.').map((n) => parseInt(n, 10) || 0);
    const b = current.split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      if ((a[i] || 0) > (b[i] || 0)) return true;
      if ((a[i] || 0) < (b[i] || 0)) return false;
    }
    return false;
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateError(null);
    setUpdateInfo(null);
    try {
      if (isDesktopApp) {
        const result = await desktopUpdate<DesktopUpdateInfo | null>('check_desktop_update');
        setUpdateInfo({
          status: result ? 'available' : 'latest',
          latestVersion: result?.version || CURRENT_VERSION,
          notes: result?.notes || '',
          mode: result?.mode,
          releasePage: result?.releaseUrl || 'https://github.com/niefeng712/wind-movie/releases/latest',
        });
        return;
      }
      const res = await fetch('https://api.github.com/repos/niefeng712/wind-movie/releases/latest');
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        tag_name?: string;
        body?: string;
        html_url?: string;
        assets?: { name: string; browser_download_url: string; digest?: string }[];
      };
      const latest = (data.tag_name || '').replace(/^v/i, '').trim();
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const ua = navigator.userAgent.toLowerCase();
      const isIPadOS = ua.includes('mac') && navigator.maxTouchPoints > 1;
      const names = assets.map(a => a.name);
      const name = installAndroid || ua.includes('android') ? selectMobileAsset(names, 'android')
        : /iphone|ipad/.test(ua) || isIPadOS ? selectMobileAsset(names, 'ios')
          : ua.includes('mac') ? names.find(n => n.endsWith('.dmg'))
            : ua.includes('win') ? names.find(n => n.endsWith('-setup.exe')) : undefined;
      const preferred = name && assets.find(a => a.name === name)?.browser_download_url;

      const isNewer = Boolean(latest && isVersionNewer(latest, CURRENT_VERSION));
      setUpdateInfo({
        status: isNewer ? 'available' : 'latest',
        latestVersion: latest || CURRENT_VERSION,
        notes: data.body || '',
        downloadUrl: preferred,
        apk: installAndroid ? androidUpdate(latest, assets) : undefined,
        releasePage: data.html_url || 'https://github.com/niefeng712/wind-movie/releases',
      });
    } catch (err) {
      setUpdateInfo({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleInstallUpdate = async (target: string) => {
    if (installAndroid) {
      if (!updateInfo?.apk) {
        setUpdateError('无法核对正式 APK 及其 SHA-256，请重试检查更新。');
        return;
      }
      setInstallingUpdate(true);
      setUpdateError(null);
      try { await installAndroid(updateInfo.apk); }
      catch (err) { setUpdateError(err instanceof Error ? err.message : '无法安装更新，请重试。'); }
      finally { setInstallingUpdate(false); }
      return;
    }
    if (!isDesktopApp) {
      window.location.href = target;
      return;
    }
    if (updateInfo?.mode === 'manual') {
      await handleOpenReleasePage(
        updateInfo.releasePage || 'https://github.com/niefeng712/wind-movie/releases/latest',
      );
      return;
    }
    setInstallingUpdate(true);
    setUpdateError(null);
    setCopiedUpdateLog(false);
    setUpdateElapsedSec(0);
    updateStartedAtRef.current = Date.now();
    setUpdateProgress({
      stage: 'preparing',
      percent: 2,
      downloaded: 0,
      total: null,
      speedBps: 0,
      message: '正在启动更新任务…',
      error: null,
      logs: ['正在启动更新任务…'],
      logFile: null,
    });

    const pullProgress = async () => {
      if (updateStartedAtRef.current !== null) {
        setUpdateElapsedSec(Math.floor((Date.now() - updateStartedAtRef.current) / 1000));
      }
      try {
        const snapshot = await desktopUpdate<DesktopUpdateProgress>('get_desktop_update_progress');
        if (snapshot && typeof snapshot.percent === 'number') {
          setUpdateProgress(snapshot);
          if (snapshot.error) {
            setUpdateError(snapshot.error);
          }
        }
      } catch {
        // Ignore transient polling error while command starts/exits
      }
    };

    stopUpdatePolling();
    updatePollRef.current = window.setInterval(() => {
      void pullProgress();
    }, 250);

    try {
      await desktopUpdate<void>('apply_desktop_update', target);
      await pullProgress();
    } catch (err) {
      await pullProgress();
      const msg = err instanceof Error ? err.message : String(err);
      setUpdateError(msg);
      flash('err', msg);
    } finally {
      stopUpdatePolling();
      setInstallingUpdate(false);
    }
  };

  const handleCopyUpdateLog = async () => {
    const lines = [
      `wind-movie v${CURRENT_VERSION}`,
      ...(updateProgress?.logs || []),
      ...(updateError ? [`错误：${updateError}`] : []),
      ...(updateProgress?.logFile ? [`日志文件：${updateProgress.logFile}`] : []),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedUpdateLog(true);
      window.setTimeout(() => setCopiedUpdateLog(false), 2000);
    } catch {
      flash('err', '复制日志失败，请手动选中复制');
    }
  };

  const handleOpenReleasePage = async (url: string) => {
    if (isDesktopApp) {
      try {
        await tauriOpenExternalUrl(url);
        return;
      } catch (err) {
        flash('err', err instanceof Error ? err.message : '打开浏览器失败');
        return;
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  // Add source form
  const [showAddForm, setShowAddForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<VodSourceType | 'xml' | 'tvbox-json' | 'tvbox-xml' | 'tvbox-config'>('maccms');
  const isConfig = newType === 'tvbox-config';
  const isXml = newType === 'xml' || newType === 'tvbox-xml';
  const isTvBoxSite = newType === 'tvbox-json' || newType === 'tvbox-xml';
  const [newUrl, setNewUrl] = useState('');
  const [newProxy, setNewProxy] = useState(true);
  const [newDesc, setNewDesc] = useState('');

  // Importing sources only merges new entries. Restoring a full backup requires confirmation.
  const [showImportBox, setShowImportBox] = useState(false);
  const [importText, setImportText] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [importingUrl, setImportingUrl] = useState(false);
  const [saving, setSaving] = useState<'sources' | 'backup' | null>(null);
  const sourceFileRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const flash = (type: 'ok' | 'err', text: string) => {
    setMessage({ type, text });
    window.setTimeout(() => {
      setMessage((prev) => (prev?.text === text ? null : prev));
    }, 3500);
  };

  const [testingMedia, setTestingMedia] = useState<string | null>(null);
  const [mediaResults, setMediaResults] = useState<Record<string, string>>({});
  const testMedia = async (source: VodSource) => {
    setTestingMedia(source.id);
    const message = await probePlayback(source);
    setMediaResults(prev => ({ ...prev, [source.id]: message }));
    setTestingMedia(null);
  };

  const handleProbeOne = async (source: VodSource) => {
    setProbingId(source.id);
    const result = await probeVodSource(source);
    onUpdateSources((prev) =>
      prev.map((s) => (s.id === source.id ? { ...s, lastProbe: result } : s))
    );
    setProbingId(null);
    if (result.ok) {
      flash('ok', `${source.name} 测速正常 (${result.latencyMs}ms)`);
    } else {
      flash('err', `${source.name} 连接失败：${result.error || `HTTP ${result.status}`}`);
    }
  };

  const handleProbeAll = async () => {
    setProbingAll(true);
    const targets = sources.filter((s) => s.enabled);
    const results = new Map<string, Awaited<ReturnType<typeof probeVodSource>>>();
    let cursor = 0;
    await Promise.all(Array.from({length: Math.min(4, targets.length)}, async () => {
      while (cursor < targets.length) {
        const target = targets[cursor++];
        results.set(target.id, await probeVodSource(target));
      }
    }));
    onUpdateSources(prev => prev.map(s => results.has(s.id) ? { ...s, lastProbe: results.get(s.id) } : s));
    setProbingAll(false);
    flash('ok', '已完成全部已启用源的连通性测速');
  };

  const handleAddSource = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const name = newName.trim();
    const url = newUrl.trim();
    if ((!isConfig && !name) || !url) {
      flash('err', '请填写源名称与接口地址');
      return;
    }
    if (!/^https?:\/\//i.test(url)) {
      flash('err', '接口地址必须以 http:// 或 https:// 开头');
      return;
    }
    if (newType === 'tvbox-config') {
      if (await handleImportTvboxUrl(url)) {
        setShowAddForm(false);
        setNewName('');
        setNewUrl('');
        setNewDesc('');
        setNewType('maccms');
      }
      return;
    }
    const backupUrls = readBackupInput(e.currentTarget, url);
    if (!backupUrls) return;
    const created: VodSource = {
      id: `src-${Date.now()}`,
      name,
      type: isTvBoxSite || newType === 'xml' ? 'maccms' : newType,
      ...(isXml ? { format: 'xml' } : {}),
      ...(isTvBoxSite ? { provider: 'tvbox' } : {}),
      url,
      enabled: true,
      useProxy: newProxy,
      ...(backupUrls.length ? { backupUrls } : {}),
      priority: sources.length + 1,
      description: newDesc.trim() || undefined,
    };
    onUpdateSources(prev => [...prev, { ...created, priority: prev.length + 1 }]);
    setNewName('');
    setNewUrl('');
    setNewDesc('');
    setShowAddForm(false);
    flash('ok', `已添加数据源：${name}`);
  };

  const moveSource = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= sources.length) return;
    const copy = [...sources];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved);
    onUpdateSources(copy.map((s, i) => ({ ...s, priority: i + 1 })));
  };

  const applyImportSummary = (summary: ReturnType<typeof parseSourceImportDetailed>) => {
    if (summary.sources.length === 0) {
      flash(
        'err',
        summary.tvboxSpiderCount > 0
          ? `未找到可直接兼容的 MacCMS/M3U8 源（检测到 ${summary.tvboxSpiderCount} 个原生 Spider/JAR 规则）`
          : '未解析到有效的源配置'
      );
      return;
    }
    const fresh = newSources(sources, summary.sources);
    if (fresh.length) onUpdateSources(prev => [...prev, ...(prev === sources ? fresh : newSources(prev, summary.sources))]);
    setShowImportBox(false);
    setImportText('');
    setImportUrl('');

    if (summary.format === 'tvbox') {
      const maccmsCount = fresh.filter((s) => s.type === 'maccms' && s.enabled).length;
      const spiderNote =
        summary.tvboxSpiderCount > 0
          ? `，检测到 ${summary.tvboxSpiderCount} 个原生 Spider/JAR 规则（Web 端无法直接运行，已停用或跳过）`
          : '';
      flash(
        'ok',
        `已识别 TVBox 配置：新增 ${fresh.length} 个源（含 ${maccmsCount} 个可直接使用的 MacCMS 源）${spiderNote}`
      );
    } else {
      flash('ok', `成功导入 ${fresh.length} 个新源（自动跳过重复地址）`);
    }
  };

  const importSourceText = (text: string) => {
    try {
      applyImportSummary(parseSourceImportDetailed(text));
    } catch (err) {
      flash('err', err instanceof Error && !(err instanceof SyntaxError)
        ? err.message : '源配置解析失败，请检查 JSON 或 XML 格式');
    }
  };

  const handleSourceFile = async (file?: File) => {
    if (!file) return;
    try {
      importSourceText(await file.text());
    } catch {
      flash('err', '无法读取源文件，请检查文件权限后重试');
    }
  };

  const handleImportTvboxUrl = async (address: string) => {
    if (importingUrl) return false;
    if (!address.trim()) {
      flash('err', '请输入 TVBox、JSON 或 XML 订阅地址');
      return;
    }
    setImportingUrl(true);
    try {
      const summary = await fetchAndParseSourceImportUrl(address);
      applyImportSummary(summary);
      return summary.sources.length > 0;
    } catch (err) {
      flash('err', err instanceof Error && !(err instanceof SyntaxError) ? err.message : '无法解析订阅，请检查 JSON 或 XML 格式');
    } finally {
      setImportingUrl(false);
    }
  };

  const handleExport = async (kind: 'sources' | 'backup') => {
    if (saving) return;
    setSaving(kind);
    try {
      const content = kind === 'sources' ? JSON.stringify({ sources }, null, 2) : exportBackupJson();
      flash('ok', await saveJsonFile({ kind, content }));
    } catch {
      flash('err', '保存失败，请检查文件权限和可用空间，或换一个保存位置');
    } finally {
      setSaving(null);
    }
  };

  const handleImportBackupFile = (file?: File) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const payload = parseBackupJson(String(reader.result || ''));
        setPendingBackup(payload);
      } catch (err) {
        setPendingBackup(null);
        flash('err', err instanceof Error ? err.message : '备份恢复失败');
      }
    };
    reader.readAsText(file);
  };

  const handleConfirmRestoreBackup = () => {
    if (!pendingBackup) return;
    saveAutoBackupSnapshot();
    onRestoreBackup(pendingBackup);
    setPendingBackup(null);
    flash('ok', '已自动保留恢复前快照，并成功恢复备份');
  };

  return (
    <div className="mx-auto max-w-[1440px] px-5 py-8 sm:px-8">
      {/* Header */}
      <div className="flex flex-col justify-between gap-4 border-b border-hairline pb-6 lg:flex-row lg:items-end">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-ink">
            源管理与设置
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            支持苹果 CMS v10 的 JSON 和 XML 接口、TVBox 订阅、小猫影视与 M3U8 清单
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={probingAll}
            onClick={handleProbeAll}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover disabled:opacity-50"
          >
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{probingAll ? '测速中...' : '全部测速'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowImportBox((v) => !v);
              setShowAddForm(false);
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>批量导入源</span>
          </button>

          <button
            type="button"
            disabled={saving !== null}
            onClick={() => handleExport('sources')}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{saving === 'sources' ? '保存中…' : '导出源'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowAddForm((v) => !v);
              setShowImportBox(false);
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink transition-opacity hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>添加数据源</span>
          </button>
        </div>
      </div>

      {message && (
        <div
          role="status"
          className={`pointer-events-none fixed left-1/2 top-5 z-50 w-max max-w-[90vw] -translate-x-1/2 break-words rounded-lg border bg-surface px-4 py-2.5 text-xs font-medium shadow-lg ${message.type === 'ok'
            ? 'border-emerald-500/30 text-emerald-600 dark:text-emerald-300'
            : 'border-rose-500/30 text-rose-600 dark:text-rose-300'
            }`}
        >
          {message.text}
        </div>
      )}

      {/* Add source form */}
      {showAddForm && (
        <form
          onSubmit={handleAddSource}
          className="mt-5 grid grid-cols-1 gap-4 rounded-2xl border border-hairline bg-surface p-5 md:grid-cols-2"
        >
          {!isConfig && <label className="flex flex-col gap-1.5 text-xs">
            <span className="font-medium text-ink">源名称</span>
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="例如：我的高清 VOD 源"
              className="rounded-lg border border-hairline bg-canvas px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
            />
          </label>}

          <label className="flex flex-col gap-1.5 text-xs">
            <span className="font-medium text-ink">源类型</span>
            <select
              value={newType}
              disabled={importingUrl}
              onChange={(e) => setNewType(e.target.value as typeof newType)}
              className="rounded-lg border border-hairline bg-canvas px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
            >
              <option value="maccms">苹果 CMS v10 JSON 接口</option>
              <option value="xml">苹果 CMS v10 XML 接口</option>
              <option value="tvbox-json">TVBox JSON 接口（type=1）</option>
              <option value="tvbox-xml">TVBox XML 接口（type=0）</option>
              <option value="tvbox-config">TVBox 配置订阅（JSON / XML）</option>
              <option value="m3u8">M3U8 播放列表</option>
              <option value="js-rule">声明式 JSON 扩展规则</option>
            </select>
          </label>

          <label className="flex flex-col gap-1.5 text-xs md:col-span-2">
            <span className="font-medium text-ink">{isConfig ? '订阅地址 (URL)' : '接口地址 (URL)'}</span>
            <input
              type="url"
              required
              value={newUrl}
              disabled={importingUrl}
              onInput={e => (e.currentTarget.form?.elements.namedItem('backups') as HTMLTextAreaElement | null)?.setCustomValidity('')}
              onChange={(e) => setNewUrl(e.target.value)}
              placeholder={isConfig ? 'https://example.com/tvbox.json' : isXml ? 'https://example.com/api.php/provide/vod/at/xml/' : 'https://example.com/api.php/provide/vod/'}
              className="rounded-lg border border-hairline bg-canvas px-3 py-2 font-mono text-sm text-ink focus:border-accent focus:outline-none"
            />
          </label>

          {isTvBoxSite && <p className="text-xs text-ink-muted md:col-span-2">
            填写单个站点的采集接口。包含多个站点的链接请选择“TVBox 配置订阅”。
          </p>}
          {packagedApp && (newType === 'maccms' || isXml || isTvBoxSite) && (
            <label className="flex flex-col gap-1.5 text-xs md:col-span-2">
              <span className="font-medium text-ink">备用接口（可选，最多两个）</span>
              <textarea name="backups" rows={2}
                placeholder="仅填可信的同片库 HTTPS 地址，每行一个"
                onInput={e => e.currentTarget.setCustomValidity('')}
                className="rounded-lg border border-hairline bg-canvas px-3 py-2 font-mono text-sm text-ink focus:border-accent focus:outline-none" />
              <span className="text-ink-muted">主接口响应慢或请求失败时会自动尝试备用接口。请确认影片 ID 与主接口一致。</span>
            </label>
          )}

          {!isConfig && <label className="flex flex-col gap-1.5 text-xs md:col-span-2">
            <span className="font-medium text-ink">备注说明（可选）</span>
            <input
              type="text"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="记录清晰度、地区或接口特点"
              className="rounded-lg border border-hairline bg-canvas px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
            />
          </label>}

          <div className="flex flex-wrap items-center justify-between gap-3 md:col-span-2">
            {isConfig ? (
              <span className="text-xs text-ink-muted">
                一次导入 TVBox JSON 配置或 XML 源列表中的站点，自动跳过重复地址。不会运行 Spider 或 JAR。导入本地文件请用“批量导入源”。
              </span>
            ) : packagedApp ? (
              <span className="text-xs text-ink-muted">
                {isDesktopApp ? '接口网络仅控制片库请求。仅直连仍受系统 TUN 路由影响。' : ''}
                测播放会读取首页一个样本的播放列表和首个分片，可能消耗流量。
              </span>
            ) : <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-muted">
              <input
                type="checkbox"
                checked={newProxy}
                onChange={(e) => setNewProxy(e.target.checked)}
                className="accent-accent"
              />
              <span>如遇网页跨域拦截，开启内置跨域中转</span>
            </label>}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                disabled={importingUrl}
                className="cursor-pointer rounded-lg border border-hairline px-4 py-2 text-xs font-medium text-ink-muted hover:text-ink"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={importingUrl}
                className="cursor-pointer rounded-lg bg-accent px-5 py-2 text-xs font-semibold text-accent-ink"
              >
                {isConfig ? importingUrl ? '正在导入…' : '导入订阅' : '保存数据源'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Bulk source import */}
      {showImportBox && (
        <div className="mt-5 rounded-2xl border border-hairline bg-surface p-5">
          <p className="text-sm font-semibold text-ink">批量导入源</p>
          <p className="mt-1 text-xs text-ink-muted">
            支持本应用导出的 JSON 源文件、源数组、TVBox JSON 订阅和 XML 源列表。自动跳过重复地址，保留已有源和观看记录。JAR/Spider 规则会停用或跳过。
          </p>

          <button type="button" onClick={() => sourceFileRef.current?.click()}
            className="mt-3 inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-canvas px-4 py-2 text-xs font-medium text-ink hover:bg-surface-hover">
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            从本地文件导入
          </button>
          <input ref={sourceFileRef} type="file" className="hidden"
            accept=".json,.xml,.txt,application/json,application/xml,text/xml,text/plain"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              e.currentTarget.value = '';
              void handleSourceFile(file);
            }} />

          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type="url"
              value={importUrl}
              onChange={(e) => setImportUrl(e.target.value)}
              placeholder="输入 TVBox、JSON 或 XML 订阅链接"
              className="flex-1 rounded-lg border border-hairline bg-canvas px-3 py-2 font-mono text-xs text-ink focus:border-accent focus:outline-none"
            />
            <button
              type="button"
              disabled={importingUrl}
              onClick={() => handleImportTvboxUrl(importUrl)}
              className="cursor-pointer whitespace-nowrap rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink hover:opacity-90 disabled:opacity-50"
            >
              {importingUrl ? '正在拉取解析...' : '从链接导入'}
            </button>
          </div>

          <textarea
            rows={6}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={`也可以直接粘贴 JSON 或 XML 源列表，例如\n<sources>\n  <source name="示例" url="https://example.com/api.php/provide/vod/at/xml/" />\n</sources>`}
            className="mt-3 w-full rounded-xl border border-hairline bg-canvas p-3 font-mono text-xs text-ink focus:border-accent focus:outline-none"
          />
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowImportBox(false)}
              className="cursor-pointer rounded-lg border border-hairline px-4 py-2 text-xs text-ink-muted hover:text-ink"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => importSourceText(importText)}
              className="cursor-pointer rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink"
            >
              导入粘贴内容
            </button>
          </div>
        </div>
      )}

      {/* Sources List */}
      {isDesktopApp && (
        <p className="mt-4 text-xs leading-relaxed text-ink-muted">
          接口网络控制片库。播放网络控制 M3U8 播放，优先直连时仍会在超时或失败后尝试系统线路。TUN 可能接管两条线路。
        </p>
      )}
      <div className="mt-6 overflow-x-auto rounded-2xl border border-hairline bg-surface">
        <table className="w-full min-w-[760px] text-left text-xs">
          <thead>
            <tr className="border-b border-hairline text-ink-muted">
              <th className="px-4 py-3 font-medium">启用</th>
              <th className="px-4 py-3 font-medium">源名称与地址</th>
              <th className="px-4 py-3 font-medium">类型</th>
              <th className="px-4 py-3 font-medium">{isDesktopApp ? '接口 / 播放网络' : packagedApp ? '接口网络' : '跨域中转'}</th>
              <th className="px-4 py-3 font-medium">最近测速</th>
              <th className="px-4 py-3 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline">
            {sources.map((src, idx) => {
              const probe = src.lastProbe;
              return (
                <tr key={src.id} className="transition-colors hover:bg-surface-hover/40">
                  <td className="px-4 py-4">
                    <input
                      type="checkbox"
                      aria-label={`启用 ${src.name}`}
                      checked={src.enabled}
                      onChange={() =>
                        onUpdateSources(
                          sources.map((s) =>
                            s.id === src.id ? { ...s, enabled: !s.enabled } : s
                          )
                        )
                      }
                      className="h-4 w-4 cursor-pointer accent-accent"
                    />
                  </td>
                  <td className="max-w-md px-4 py-4">
                    <p className="font-semibold text-ink">{src.name}</p>
                    <p className="mt-0.5 truncate font-mono text-[11px] text-ink-muted">
                      {src.url}
                    </p>
                    {packagedApp && src.type === 'maccms' && (
                      <details className="mt-1 text-xs">
                        <summary className="cursor-pointer">编辑主接口 · 备用接口（{src.backupUrls?.length ?? 0}）</summary>
                        <form onSubmit={e => {
                          e.preventDefault();
                          const main = e.currentTarget.elements.namedItem('primary') as HTMLInputElement;
                          const url = main.value.trim();
                          try {
                            const parsed = new URL(url);
                            if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password)
                              throw new Error();
                          } catch {
                            main.setCustomValidity('请输入 HTTP 或 HTTPS 接口，不含用户名和密码');
                            main.reportValidity();
                            return;
                          }
                          const urls = readBackupInput(e.currentTarget, url);
                          if (!urls) return;
                          clearCatalogPageCache();
                          setMediaResults(prev => ({ ...prev, [src.id]: '' }));
                          onUpdateSources(prev => prev.map(s => s.id === src.id
                            ? { ...s, url, backupUrls: urls, lastProbe: undefined } : s));
                          flash('ok', '接口已保存，原收藏和历史已保留');
                          e.currentTarget.closest('details')?.removeAttribute('open');
                        }}>
                          <label>主接口（只替换同一资源的地址）
                            <input name="primary" type="url" required defaultValue={src.url}
                              onInput={e => {
                                e.currentTarget.setCustomValidity('');
                                (e.currentTarget.form?.elements.namedItem('backups') as HTMLTextAreaElement)?.setCustomValidity('');
                              }} className="my-1 w-full bg-canvas p-1" />
                          </label>
                          <textarea name="backups" aria-label={src.name + '备用接口'}
                            className="w-full bg-canvas" rows={2} placeholder="仅填可信的同源镜像，每行一个 HTTPS 地址"
                            defaultValue={src.backupUrls?.join('\n') ?? ''}
                            onInput={e => e.currentTarget.setCustomValidity('')} />
                          <button type="submit" disabled={probingAll || probingId === src.id || testingMedia === src.id}>保存接口</button>
                        </form>
                      </details>
                    )}
                    {src.description && (
                      <p className="mt-1 text-[11px] text-ink-subtle">{src.description}</p>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-4 py-4 text-ink-muted">
                    {sourceTypeLabel(src)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-4">
                    {src.type === 'builtin' ? (
                      <span className="text-ink-subtle">本地</span>
                    ) : isDesktopApp && src.type === 'maccms' ? (
                      <div className="grid grid-cols-[auto_1fr] items-center gap-1.5">
                        <span>接口</span>
                        <select className="rounded border border-hairline bg-canvas p-1"
                          aria-label={src.name + '接口网络'} value={src.apiRoute ?? 'auto'}
                          disabled={testingMedia === src.id || probingId === src.id || probingAll}
                          onChange={e => {
                            const apiRoute = e.target.value as VodSource['apiRoute'];
                            setMediaResults(prev => ({ ...prev, [src.id]: '' }));
                            onUpdateSources(prev => prev.map(s => s.id === src.id
                              ? { ...s, apiRoute, lastProbe: undefined } : s));
                          }}>
                          <option value="auto">自动</option>
                          <option value="direct">仅直连</option>
                          <option value="system">跟随系统</option>
                        </select>
                        <span>播放</span>
                        <select className="rounded border border-hairline bg-canvas p-1"
                          aria-label={src.name + '播放网络'} value={src.playbackRoute ?? 'auto'}
                          disabled={testingMedia === src.id}
                          onChange={e => {
                            const playbackRoute = e.target.value === 'direct' ? 'direct' : 'auto';
                            setMediaResults(prev => ({ ...prev, [src.id]: '' }));
                            onUpdateSources(prev => prev.map(s => s.id === src.id ? { ...s, playbackRoute } : s));
                          }}>
                          <option value="auto">自动</option>
                          <option value="direct">优先直连</option>
                        </select>
                      </div>
                    ) : packagedApp ? (
                      <span className="text-emerald-600 dark:text-emerald-400">跟随系统</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateSources(
                            sources.map((s) =>
                              s.id === src.id ? { ...s, useProxy: !s.useProxy } : s
                            )
                          )
                        }
                        className={`cursor-pointer font-medium transition-colors ${src.useProxy ? 'text-accent' : 'text-ink-muted hover:text-ink'
                          }`}
                      >
                        {src.useProxy ? '中转' : '直连'}
                      </button>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-4 py-4 font-mono tabular-nums">
                    {mediaResults[src.id] && (
                      <div className="max-w-52 whitespace-normal text-xs">{mediaResults[src.id]}</div>
                    )}
                    {!probe ? (
                      <span className="text-ink-subtle">未测试</span>
                    ) : probe.ok ? (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {probe.itemCount === 0 ? '接口可达 · 片单为空' : '接口正常'} · {probe.latencyMs}ms
                        {probe.endpoint && <span className="block text-xs">{probe.endpoint}</span>}
                      </span>
                    ) : (
                      <span className="block max-w-64 whitespace-normal break-words text-rose-600 dark:text-rose-400" title={probe.error}>
                        失败 · {probe.error || `HTTP ${probe.status}`}
                      </span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-4 py-4 text-right">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        disabled={probingId === src.id}
                        onClick={() => handleProbeOne(src)}
                        className="cursor-pointer rounded border border-hairline bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-surface-hover disabled:opacity-50"
                      >
                        {probingId === src.id ? '测速中' : '测速'}
                      </button>
                      <button
                        type="button"
                        hidden={!packagedApp || src.type !== 'maccms'}
                        disabled={testingMedia !== null}
                        className="cursor-pointer rounded border border-hairline px-2 py-1 text-xs disabled:opacity-50"
                        onClick={() => void testMedia(src)}>
                        {testingMedia === src.id ? '检测中' : '测播放'}
                      </button>
                      <button
                        type="button"
                        aria-label="上移优先级"
                        disabled={idx === 0}
                        onClick={() => moveSource(idx, -1)}
                        className="cursor-pointer rounded p-1.5 text-ink-muted hover:bg-canvas hover:text-ink disabled:opacity-30"
                      >
                        <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label="下移优先级"
                        disabled={idx === sources.length - 1}
                        onClick={() => moveSource(idx, 1)}
                        className="cursor-pointer rounded p-1.5 text-ink-muted hover:bg-canvas hover:text-ink disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      {src.type !== 'builtin' && (
                        <button
                          type="button"
                          aria-label={`删除 ${src.name}`}
                          onClick={() =>
                            onUpdateSources(sources.filter((s) => s.id !== src.id))
                          }
                          className="cursor-pointer rounded p-1.5 text-ink-muted hover:bg-canvas hover:text-rose-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Genre Taxonomy Management */}
      <section className="mt-8 rounded-2xl border border-hairline bg-surface p-6">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div>
            <h2 className="font-display text-lg font-semibold text-ink">片库类型管理</h2>
            <p className="mt-1 text-xs text-ink-muted">
              自定义片库「类型」筛选标签，添加或删除后会实时同步到片库页面参与筛选匹配
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              onUpdateGenres(DEFAULT_GENRES);
              flash('ok', '已恢复默认类型标签');
            }}
            className="cursor-pointer self-start rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs font-medium text-ink-muted hover:text-ink sm:self-auto"
          >
            恢复默认类型
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const val = newGenreInput.trim();
            if (!val) return;
            if (genres.includes(val)) {
              flash('err', `类型「${val}」已存在`);
              return;
            }
            onUpdateGenres([...genres, val]);
            setNewGenreInput('');
            flash('ok', `已添加类型：${val}`);
          }}
          className="mt-4 flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            value={newGenreInput}
            onChange={(e) => setNewGenreInput(e.target.value)}
            placeholder="输入新类型名称（如：武侠、仙侠、传记）"
            className="w-64 max-w-full rounded-lg border border-hairline bg-canvas px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
          />
          <button
            type="submit"
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>添加类型</span>
          </button>
        </form>

        <div className="mt-4 flex flex-wrap gap-2">
          {genres.map((g) => (
            <span
              key={g}
              className="inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink"
            >
              <span>{g}</span>
              <button
                type="button"
                aria-label={`删除类型 ${g}`}
                onClick={() => onUpdateGenres(genres.filter((item) => item !== g))}
                className="cursor-pointer text-ink-subtle transition-colors hover:text-rose-500"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      </section>

      {/* Preferences & Local Backup */}
      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Player & Appearance Settings */}
        <section className="rounded-2xl border border-hairline bg-surface p-6">
          <h2 className="font-display text-lg font-semibold text-ink">播放与外观偏好</h2>
          <div className="mt-5 space-y-4 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-ink-muted">界面主题</span>
              <div className="flex items-center gap-1 rounded-lg border border-hairline bg-canvas p-1">
                <button
                  type="button"
                  onClick={() => onUpdateSettings({ ...settings, theme: 'dark' })}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${settings.theme === 'dark'
                    ? 'bg-surface text-ink shadow-xs'
                    : 'text-ink-muted hover:text-ink'
                    }`}
                >
                  <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>深色影院</span>
                </button>
                <button
                  type="button"
                  onClick={() => onUpdateSettings({ ...settings, theme: 'light' })}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${settings.theme === 'light'
                    ? 'bg-surface text-ink shadow-xs'
                    : 'text-ink-muted hover:text-ink'
                    }`}
                >
                  <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>浅色阅片</span>
                </button>
              </div>
            </div>

            <label className="flex cursor-pointer items-center justify-between">
              <span className="text-ink-muted">剧集播放完毕自动切换下一集</span>
              <input
                type="checkbox"
                checked={settings.autoNextEpisode}
                onChange={(e) =>
                  onUpdateSettings({ ...settings, autoNextEpisode: e.target.checked })
                }
                className="h-4 w-4 accent-accent"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between">
              <span className="text-ink-muted">
                {packagedApp
                  ? '远端 M3U8 流默认开启中转（仅网页端生效，客户端已直连）'
                  : '远端 M3U8 流默认开启内置跨域中转（无需 VPN）'}
              </span>
              <input
                type="checkbox"
                disabled={packagedApp}
                checked={!packagedApp && settings.preferProxyForRemote}
                onChange={(e) =>
                  onUpdateSettings({ ...settings, preferProxyForRemote: e.target.checked })
                }
                className="h-4 w-4 accent-accent disabled:opacity-40"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between">
              <span className="text-ink-muted">过滤 HLS 插播广告（误删正片时可关闭）</span>
              <input
                type="checkbox"
                checked={settings.blockAds !== false}
                onChange={(e) => onUpdateSettings({ ...settings, blockAds: e.target.checked })}
                className="h-4 w-4 accent-accent"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between">
              <span className="text-ink-muted">默认显示本地弹幕笔记</span>
              <input
                type="checkbox"
                checked={settings.enableDanmaku}
                onChange={(e) =>
                  onUpdateSettings({ ...settings, enableDanmaku: e.target.checked })
                }
                className="h-4 w-4 accent-accent"
              />
            </label>

            <div className="flex items-center justify-between">
              <span className="text-ink-muted">默认播放倍速</span>
              <select
                value={settings.defaultPlaybackRate}
                onChange={(e) =>
                  onUpdateSettings({
                    ...settings,
                    defaultPlaybackRate: Number(e.target.value),
                  })
                }
                className="cursor-pointer rounded-lg border border-hairline bg-canvas px-3 py-1.5 font-mono text-xs text-ink tabular-nums"
              >
                {[0.75, 1, 1.25, 1.5, 2].map((r) => (
                  <option key={r} value={r}>
                    {r}x
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>

        {/* Backup & Maintenance */}
        <section className="rounded-2xl border border-hairline bg-surface p-6">
          <h2 className="font-display text-lg font-semibold text-ink">数据备份与维护</h2>
          <p className="mt-2 text-xs leading-relaxed text-ink-muted">
            收藏、观看记录、片头片尾规则与自定义源保存在本机。换设备或卸载前请导出完整备份，确认文件可用后妥善保管，勿公开分享。
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={saving !== null}
              onClick={() => handleExport('backup')}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{saving === 'backup' ? '保存中…' : '导出完整备份'}</span>
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-canvas px-4 py-2 text-xs font-medium text-ink hover:bg-surface-hover"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>导入备份文件</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                handleImportBackupFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />

            <button
              type="button"
              onClick={() => {
                clearAllLocalData();
                onResetAll();
                flash('ok', '已重置所有本地数据为默认状态');
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline px-4 py-2 text-xs font-medium text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>重置本地数据</span>
            </button>
          </div>

          {pendingBackup && (
            <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs">
              <p className="font-semibold text-amber-700 dark:text-amber-300">
                确认恢复备份数据？恢复前将自动保存一份当前数据快照到本地。
              </p>
              <p className="mt-1.5 text-ink-muted tabular-nums">
                数据源 {pendingBackup.sources.length} 个 · 收藏 {pendingBackup.bookmarks.length} 条 · 观看历史 {pendingBackup.history.length} 条
                {pendingBackup.genres !== undefined ? ` · 分类 ${pendingBackup.genres.length} 项` : ''}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleConfirmRestoreBackup}
                  className="cursor-pointer rounded-lg bg-accent px-3.5 py-1.5 font-semibold text-accent-ink hover:opacity-90"
                >
                  确认恢复
                </button>
                <button
                  type="button"
                  onClick={() => setPendingBackup(null)}
                  className="cursor-pointer rounded-lg border border-hairline bg-canvas px-3.5 py-1.5 text-ink hover:bg-surface-hover"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
      {/* Version & In-App Update Card */}
      <section className="mt-6 rounded-2xl border border-hairline bg-surface p-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <h2 className="font-display text-lg font-semibold text-ink">版本与客户端更新</h2>
            <p className="mt-1 text-xs text-ink-muted tabular-nums">
              当前版本：v{CURRENT_VERSION} · {isDesktopApp ? (
                <button
                  type="button"
                  onClick={() => handleOpenReleasePage('https://github.com/niefeng712/wind-movie/releases/latest')}
                  className="cursor-pointer text-accent hover:underline"
                >
                  前往 GitHub 下载最新版
                </button>
              ) : '自动对接 GitHub Releases（niefeng712/wind-movie）与统一更新清单 latest.json'}
            </p>
          </div>
          <button
            type="button"
            disabled={checkingUpdate || installingUpdate}
            onClick={handleCheckUpdate}
            className="cursor-pointer self-start rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-ink hover:opacity-90 disabled:opacity-50 sm:self-auto"
          >
            {checkingUpdate ? '正在检查...' : '检查更新'}
          </button>
        </div>

        {updateInfo && (
          <div className="mt-4 rounded-xl border border-hairline bg-canvas p-4 text-xs">
            {updateInfo.status === 'latest' && (
              <p className="font-medium text-emerald-600 dark:text-emerald-400 tabular-nums">
                当前已是最新版本（v{updateInfo.latestVersion}）。
              </p>
            )}
            {updateInfo.status === 'error' && (
              <p className="text-rose-600 dark:text-rose-400">
                检查更新失败：{updateInfo.error}
              </p>
            )}
            {updateInfo.status === 'available' && (
              <div className="space-y-3">
                <p className="font-semibold text-accent tabular-nums">
                  发现新版本 v{updateInfo.latestVersion}
                </p>
                {updateInfo.notes && (
                  <p className="whitespace-pre-line text-ink-muted">{updateInfo.notes}</p>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  {!isDesktopApp && !updateInfo.downloadUrl && <span>当前平台安装包尚未发布</span>}
                  {(isDesktopApp || updateInfo.downloadUrl) && (
                    <button
                      type="button"
                      disabled={installingUpdate}
                      onClick={() => handleInstallUpdate(isDesktopApp ? updateInfo.latestVersion! : updateInfo.downloadUrl!)}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-4 py-2 font-semibold text-accent-ink hover:opacity-90 disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {isDesktopApp
                          ? installingUpdate
                            ? getDesktopUpdateLabels(updateInfo.mode).progressLabel
                            : getDesktopUpdateLabels(updateInfo.mode).actionLabel
                          : installAndroid ? (installingUpdate ? '正在下载、校验并等待系统安装…' : '下载校验并安装')
                            : '获取当前平台更新包'}
                      </span>
                    </button>
                  )}
                  {updateInfo.releasePage && (
                    <button
                      type="button"
                      onClick={() => handleOpenReleasePage(updateInfo.releasePage!)}
                      className="cursor-pointer rounded-lg border border-hairline px-3.5 py-2 text-ink hover:bg-surface-hover"
                    >
                      查看全部平台发布
                    </button>
                  )}
                </div>

                {installAndroid && updateError && <p role="alert" className="text-rose-500">{updateError}</p>}
                {isDesktopApp && updateProgress && (
                  <div className="space-y-2.5 rounded-xl border border-hairline bg-surface p-3.5">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className={`font-medium ${updateProgress.stage === 'error' ? 'text-rose-600 dark:text-rose-400' : 'text-ink'}`}>
                        {updateProgress.message || '正在处理更新…'}
                      </span>
                      <span className="shrink-0 font-mono font-semibold text-accent tabular-nums">
                        {updateElapsedSec > 0 ? `已用 ${updateElapsedSec}s · ` : ''}
                        {Math.max(0, Math.min(100, Math.round(updateProgress.percent)))}%
                      </span>
                    </div>

                    <div className="h-2 w-full overflow-hidden rounded-full bg-canvas">
                      <div
                        className={`h-full rounded-full transition-all duration-200 ${
                          updateProgress.stage === 'error' ? 'bg-rose-500' : 'bg-accent'
                        }`}
                        style={{
                          width: `${Math.max(0, Math.min(100, Math.round(updateProgress.percent)))}%`,
                        }}
                      />
                    </div>

                    {(updateProgress.downloaded > 0 || updateProgress.speedBps > 0) && (
                      <div className="flex items-center justify-between font-mono text-[11px] text-ink-muted tabular-nums">
                        <span>
                          {formatUpdateBytes(updateProgress.downloaded)}
                          {updateProgress.total ? ` / ${formatUpdateBytes(updateProgress.total)}` : ''}
                        </span>
                        <span>{formatUpdateSpeed(updateProgress.speedBps)}</span>
                      </div>
                    )}

                    {updateError && (
                      <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-600 dark:text-rose-300">
                        更新失败：{updateError}
                      </div>
                    )}

                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between text-[11px] text-ink-muted">
                        <span>更新日志</span>
                        <button
                          type="button"
                          onClick={handleCopyUpdateLog}
                          className="inline-flex cursor-pointer items-center gap-1 rounded border border-hairline bg-canvas px-2 py-0.5 text-[11px] text-ink-muted hover:text-ink"
                        >
                          {copiedUpdateLog ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" aria-hidden="true" />
                              <span>复制日志</span>
                            </>
                          )}
                        </button>
                      </div>
                      <div
                        ref={updateLogBoxRef}
                        className="max-h-44 overflow-y-auto rounded-lg border border-hairline bg-canvas p-2.5 font-mono text-[11px] leading-relaxed text-ink-muted"
                      >
                        {updateProgress.logs.length === 0 ? (
                          <p className="text-ink-subtle">等待更新输出…</p>
                        ) : (
                          updateProgress.logs.map((line, i) => (
                            <p
                              key={`${i}-${line.slice(0, 12)}`}
                              className={line.includes('失败') ? 'text-rose-600 dark:text-rose-400' : ''}
                            >
                              {line}
                            </p>
                          ))
                        )}
                      </div>
                      {updateProgress.logFile && (
                        <p className="truncate font-mono text-[10px] text-ink-subtle" title={updateProgress.logFile}>
                          日志文件：{updateProgress.logFile}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <p className="mt-3 text-[11px] leading-relaxed text-ink-subtle">
          Windows 版支持后台自动更新并重启（便携版直接替换程序文件，安装版静默覆盖），不弹出安装向导；更新包会先通过 GitHub 官方 SHA-256 校验。macOS 请下载安装包手动更新，Android 需系统确认且签名一致，iOS 需重新签名安装。请勿卸载旧版，以免丢失本地数据。
        </p>
      </section>

      {isDesktopApp && (
        <section className="rounded-2xl border border-hairline bg-surface p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium text-ink">运行与更新日志</h2>
              <p className="mt-0.5 text-xs text-ink-muted">
                日志保存在客户端同目录（若目录只读则自动回退到系统临时目录），仅记录域名、通道与耗时，不记录接口密钥。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void loadAppLogs()}
                disabled={loadingAppLogs}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingAppLogs ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>刷新</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyAppLogs()}
                disabled={
                  (appLogTab === 'app' ? appLogs?.lines.length ?? 0 : appLogs?.updateLines.length ?? 0) === 0
                }
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>复制日志</span>
              </button>
              {appLogTab === 'app' && (
                <button
                  type="button"
                  onClick={() => void handleClearAppLogs()}
                  disabled={(appLogs?.lines.length ?? 0) === 0}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline bg-canvas px-3 py-1.5 text-xs text-ink-muted hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>清空</span>
                </button>
              )}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border border-hairline bg-canvas p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setAppLogTab('app')}
                className={`cursor-pointer rounded-md px-3 py-1 transition-colors ${
                  appLogTab === 'app'
                    ? 'bg-surface font-medium text-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                运行日志 ({appLogs?.lines.length ?? 0})
              </button>
              <button
                type="button"
                onClick={() => setAppLogTab('update')}
                className={`cursor-pointer rounded-md px-3 py-1 transition-colors ${
                  appLogTab === 'update'
                    ? 'bg-surface font-medium text-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                更新日志 ({appLogs?.updateLines.length ?? 0})
              </button>
            </div>
            {appLogFeedback && (
              <span className="text-xs text-emerald-600 dark:text-emerald-400">{appLogFeedback}</span>
            )}
          </div>

          <div
            ref={appLogBoxRef}
            className="mt-3 max-h-64 overflow-y-auto rounded-lg border border-hairline bg-canvas p-3 font-mono text-[11px] leading-relaxed text-ink-muted"
          >
            {(() => {
              const lines = appLogTab === 'app' ? appLogs?.lines ?? [] : appLogs?.updateLines ?? [];
              if (lines.length === 0) {
                return (
                  <p className="text-ink-subtle">
                    {appLogTab === 'app' ? '暂无运行日志' : '暂无更新日志（执行客户端更新后生成）'}
                  </p>
                );
              }
              return lines.map((line, i) => {
                const isErr = line.includes('FAIL') || line.includes('失败');
                const isOk = !isErr && line.includes(' OK ');
                return (
                  <p
                    key={`${appLogTab}-${i}-${line.slice(0, 12)}`}
                    className={
                      isErr
                        ? 'text-rose-600 dark:text-rose-400'
                        : isOk
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : ''
                    }
                  >
                    {line}
                  </p>
                );
              });
            })()}
          </div>

          {(() => {
            const path = appLogTab === 'app' ? appLogs?.logFile : appLogs?.updateLogFile;
            if (!path) return null;
            return (
              <p className="mt-2 truncate font-mono text-[10px] text-ink-subtle" title={path}>
                文件路径：{path}
              </p>
            );
          })()}
        </section>
      )}
    </div>
  );
}
