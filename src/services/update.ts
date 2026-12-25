export function selectMobileAsset(names: string[], platform: 'android' | 'ios') {
    const suffix = platform === 'android' ? '-android.apk' : '-ios-unsigned.ipa';
    return names.find(name => name.startsWith('wind-movie-') && name.endsWith(suffix));
}

export function desktopUpdate<T>(command: 'check_desktop_update' | 'apply_desktop_update', version?: string) {
    const bridge = window as unknown as {
        __TAURI_INTERNALS__: {
            invoke<R>(cmd: string, args: Record<string, unknown>): Promise<R>;
        }
    };
    return bridge.__TAURI_INTERNALS__.invoke<T>(command, version ? { version } : {});
}
