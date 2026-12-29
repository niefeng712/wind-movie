import { useEffect, useState } from 'react';
import { isTauriRuntime } from './vodAdapter';

export function usePlayerDock(enabled: boolean) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke: <T>(cmd: string, args: unknown) => Promise<T> };
      __TAURI__?: { core: { invoke: <T>(cmd: string, args: unknown) => Promise<T> } };
    };
    const invoke = w.__TAURI__?.core.invoke ?? w.__TAURI_INTERNALS__?.invoke;
    void invoke?.<{ width: number }>('set_player_dock', { enabled }).then(result => {
      if (!disposed) setWidth(enabled && result?.width ? result.width : 0);
    }).catch(() => { if (!disposed) setWidth(0); });
    return () => { disposed = true; };
  }, [enabled]);
  return width;
}
