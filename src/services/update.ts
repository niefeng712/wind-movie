export type DesktopUpdateMode =
    | 'signed'
    | 'portable-replace'
    | 'silent-installer'
    | 'manual';

export interface DesktopUpdateInfo {
    version: string;
    notes?: string;
    releaseUrl: string;
    mode: DesktopUpdateMode;
}

export function selectMobileAsset(names: string[], platform: 'android' | 'ios') {
    const suffix = platform === 'android' ? '-android.apk' : '-ios-unsigned.ipa';
    return names.find(name => name.startsWith('wind-movie-') && name.endsWith(suffix));
}

type ReleaseAsset = { name: string; browser_download_url: string; digest?: string | null };
export function androidUpdate(version: string, assets: ReleaseAsset[]) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) return;
    const name = 'wind-movie-v' + version + '-android.apk';
    const url = 'https://github.com/niefeng712/wind-movie/releases/download/v' + version + '/' + name;
    const item = assets.find(asset => asset.name === name && asset.browser_download_url === url);
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(item?.digest ?? '');
    if (digest) return { version, sha256: digest[1].toLowerCase() };
}

export function androidInstaller() {
    const { Capacitor } = window as unknown as { Capacitor?: {
        getPlatform?: () => string;
        nativePromise: (plugin: string, method: string, args: object) => Promise<void>;
    } };
    if (Capacitor?.getPlatform?.() === 'android') {
        return (args: NonNullable<ReturnType<typeof androidUpdate>>) =>
            Capacitor.nativePromise('WindUpdate', 'install', args);
    }
}

export function getDesktopUpdateLabels(mode?: DesktopUpdateMode): {
    actionLabel: string;
    progressLabel: string;
} {
    switch (mode) {
        case 'portable-replace':
            return {
                actionLabel: '后台更新并重启',
                progressLabel: '正在下载校验并准备后台替换…',
            };
        case 'silent-installer':
            return {
                actionLabel: '后台静默更新并重启',
                progressLabel: '正在下载校验并准备静默更新…',
            };
        case 'signed':
            return {
                actionLabel: '立即更新并重启',
                progressLabel: '正在下载并校验签名…',
            };
        case 'manual':
        default:
            return {
                actionLabel: '前往官方下载页',
                progressLabel: '正在打开下载页…',
            };
    }
}

export type DesktopUpdateStage =
    | 'idle'
    | 'preparing'
    | 'checking'
    | 'downloading'
    | 'verifying'
    | 'extracting'
    | 'applying'
    | 'done'
    | 'error';

export interface DesktopUpdateProgress {
    stage: DesktopUpdateStage;
    percent: number;
    downloaded: number;
    total?: number | null;
    speedBps: number;
    message: string;
    error?: string | null;
    logs: string[];
    logFile?: string | null;
}

export function formatUpdateBytes(bytes: number): string {
    const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (safe >= 1024 * 1024) {
        return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
    }
    if (safe >= 1024) {
        return `${Math.round(safe / 1024)} KB`;
    }
    return `${Math.round(safe)} B`;
}

export function formatUpdateSpeed(bps: number): string {
    if (!Number.isFinite(bps) || bps <= 0) return '';
    return `${formatUpdateBytes(bps)}/s`;
}

export interface DesktopAppLogs {
    logFile: string;
    lines: string[];
    updateLogFile: string;
    updateLines: string[];
}

export function desktopUpdate<T>(
    command: 'check_desktop_update' | 'apply_desktop_update' | 'get_desktop_update_progress',
    version?: string,
) {
    const bridge = window as unknown as {
        __TAURI_INTERNALS__: {
            invoke<R>(cmd: string, args: Record<string, unknown>): Promise<R>;
        }
    };
    return bridge.__TAURI_INTERNALS__.invoke<T>(command, version ? { version } : {});
}

export function getDesktopAppLogs() {
    const bridge = window as unknown as {
        __TAURI_INTERNALS__: {
            invoke<R>(cmd: string, args?: Record<string, unknown>): Promise<R>;
        }
    };
    return bridge.__TAURI_INTERNALS__.invoke<DesktopAppLogs>('get_app_logs');
}

export function clearDesktopAppLogs() {
    const bridge = window as unknown as {
        __TAURI_INTERNALS__: {
            invoke<R>(cmd: string, args?: Record<string, unknown>): Promise<R>;
        }
    };
    return bridge.__TAURI_INTERNALS__.invoke<void>('clear_app_logs');
}
