import { useEffect, useState } from 'react';
import { isTauriRuntime } from './vodAdapter';

type DockLayout = { width: number; browserWidth: number; windowWidth: number };
let commands: Promise<unknown> = Promise.resolve();

export function usePlayerDock(enabled: boolean) {
  const [ratio, setRatio] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('wind_movie_player_dock_ratio_v1'));
      return saved > 0 && saved < 1 ? saved : .5;
    }
    catch { return .5; }
  });
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke: <T>(cmd: string, args: unknown) => Promise<T> };
      __TAURI__?: { core: { invoke: <T>(cmd: string, args: unknown) => Promise<T> } };
    };
    const invoke = w.__TAURI__?.core.invoke ?? w.__TAURI_INTERNALS__?.invoke;
    commands = commands.catch(() => {}).then(() => invoke?.<DockLayout>('set_player_dock', { enabled }))
      .catch(() => {});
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
  // Render both panes on the first frame; native geometry must not control
  // whether the desktop player exists or collapse it when playback stops.
  const width = enabled && isTauriRuntime() ? Math.round(clampWidth(viewport * ratio)) : 0;
  return { width, browserWidth: viewport - width, resize };
}
