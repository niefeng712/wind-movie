import { useEffect, useState } from 'react';
import { isTauriRuntime } from './vodAdapter';

type DockLayout = { width: number; browserWidth: number; windowWidth: number };
const CLOSED: DockLayout = { width: 0, browserWidth: 0, windowWidth: 0 };
let commands: Promise<unknown> = Promise.resolve();

export function usePlayerDock(enabled: boolean) {
  const [layout, setLayout] = useState(CLOSED);
  const [ratio, setRatio] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('wind_movie_player_dock_ratio_v1'));
      return saved > 0 && saved < 1 ? saved : .5;
    }
    catch { return .5; }
  });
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
  const clampWidth = (width: number) => Math.max(Math.min(280, viewport * .4),
    Math.min(viewport - Math.min(360, viewport * .6), width));
  const resize = (x: number) => {
    const next = clampWidth(x) / viewport;
    setRatio(next);
    try { localStorage.setItem('wind_movie_player_dock_ratio_v1', String(next)); } catch { /* optional preference */ }
  };
  const width = layout.width ? Math.round(clampWidth(viewport * ratio)) : 0;
  return { width, browserWidth: viewport - width, resize };
}
