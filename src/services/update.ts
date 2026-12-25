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

export function desktopUpdate<T>(command: 'check_desktop_update' | 'apply_desktop_update', version?: string) {
    const bridge = window as unknown as {
        __TAURI_INTERNALS__: {
            invoke<R>(cmd: string, args: Record<string, unknown>): Promise<R>;
        }
    };
    return bridge.__TAURI_INTERNALS__.invoke<T>(command, version ? { version } : {});
}
