import { useEffect, useState } from 'react';
import { isTauriRuntime } from './vodAdapter';

type DockLayout = { width: number; browserWidth: number; windowWidth: number };
const CLOSED: DockLayout = { width: 0, browserWidth: 0, windowWidth: 0 };
let commands: Promise<unknown> = Promise.resolve();

export function usePlayerDock(enabled: boolean) {
  const [layout, setLayout] = useState(CLOSED);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke: <T>(cmd: string, args: unknown) => Promise<T> };
      __TAURI__?: { core: { invoke: <T>(cmd: string, args: unknown) => Promise<T> } };
    };
    const invoke = w.__TAURI__?.core.invoke ?? w.__TAURI_INTERNALS__?.invoke;
    commands = commands.catch(() => {}).then(() => invoke?.<DockLayout>('set_player_dock', { enabled }))
      .then(result => { if (!disposed) setLayout(enabled && result?.width ? result : CLOSED); })
      .catch(() => { if (!disposed) setLayout(CLOSED); });
    return () => { disposed = true; };
  }, [enabled]);
  const [viewport, setViewport] = useState(window.innerWidth);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  return { width: layout.width, browserWidth: Math.max(320, layout.browserWidth + viewport - layout.windowWidth) };
}
