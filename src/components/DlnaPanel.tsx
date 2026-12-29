import { useEffect, useRef, useState } from 'react';
import { Cast, Loader2, RefreshCw, X } from 'lucide-react';
import { cast, castable, control, discover, seek, type Renderer } from '../services/dlna';

type Props = {
  open: boolean;
  close: () => void;
  url: string;
  title: string;
  hls: boolean;
  position: () => number;
  onConnected: () => void;
  onDisconnected: () => void;
  inPlayer?: boolean;
};

export function DlnaPanel({ open, close, url, title, hls, position, onConnected, onDisconnected, inPlayer = false }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [devices, setDevices] = useState<Renderer[]>([]);
  const active = useRef<Renderer | undefined>(undefined);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const session = useRef(new AbortController());
  const device = active.current;

  useEffect(() => {
    const controller = session.current = new AbortController();
    return () => {
      controller.abort();
      const current = active.current;
      if (current) void control(current, 'Stop').catch(() => {});
      active.current = undefined;
    };
  }, []);

  async function scan() {
    setBusy('正在搜索局域网设备…');
    setMessage('');
    setDevices([]);
    try {
      const found = await discover();
      setDevices(found);
      if (!found.length) setMessage('未发现设备。请开启电视的 DLNA 投屏，检查 Wi-Fi 设备隔离和防火墙后重试。');
    } catch {
      setMessage('无法搜索设备，请检查局域网连接及网络权限。');
    } finally { setBusy(''); }
  }

  useEffect(() => {
    if (!open) {
      dialog.current?.close();
      return;
    }
    // Desktop keeps discovery and controls within the left video area.
    // Native modal dialogs remain available for mobile and fullscreen video.
    if (dialog.current?.open) dialog.current.close();
    if (inPlayer) dialog.current?.show();
    else dialog.current?.showModal();
    if (!active.current && !busy && castable(url)) void scan();
  }, [open, inPlayer]);

  async function connect(target: Renderer) {
    const { signal } = session.current;
    setBusy('正在连接 ' + target.name + '…');
    setMessage('');
    try {
      await cast(target, url, title, hls, signal);
      if (signal.aborted) {
        void control(target, 'Stop').catch(() => {});
        return;
      }
      active.current = target;
      const time = position();
      onConnected();
      setPaused(false);
      if (Number.isFinite(time) && time >= 5 && !await seek(target, time).catch(() => false)) {
        setMessage('电视已接受播放请求，但未能跳到当前进度，可用电视遥控器快进。');
      }
    } catch {
      setMessage('电视未接受投屏。请检查设备及片源格式，或切换片源重试。');
    } finally { setBusy(''); }
  }

  async function change(action: 'Pause' | 'Play' | 'Stop') {
    if (!device) return;
    setBusy('正在发送指令…');
    setMessage('');
    try {
      await control(device, action);
      if (action === 'Stop') {
        active.current = undefined;
        onDisconnected();
        close();
      }
      setPaused(action === 'Pause');
    } catch {
      setMessage('设备未响应，请重试或用电视遥控器操作。');
    } finally { setBusy(''); }
  }

  const button = 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-hairline px-3 py-2 text-sm hover:bg-surface-hover disabled:opacity-50';
  return (
    <dialog ref={dialog} aria-label="DLNA 投屏" onCancel={close}
      className={(inPlayer ? 'absolute inset-2 z-50 max-h-[calc(100%-1rem)] w-[calc(100%-1rem)] max-w-sm p-3 ' :
        'fixed inset-0 max-h-[85dvh] w-[min(24rem,92vw)] p-5 ') +
        'm-auto overflow-y-auto rounded-2xl border border-hairline bg-surface text-ink shadow-xl backdrop:bg-black/65'}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold"><Cast className="size-5 text-accent" />DLNA 投屏</h3>
        <button type="button" aria-label="关闭投屏面板" onClick={close} className="cursor-pointer p-2"><X className="size-4" /></button>
      </div>
      <p className="my-3 break-all text-sm">{title}</p>
      {device ? (
        <>
          <p className="mb-3 break-all text-sm text-accent">{paused ? '已暂停' : '已连接'} · {device.name}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={!!busy} onClick={() => change(paused ? 'Play' : 'Pause')}>
              {paused ? '继续投屏' : '暂停投屏'}
            </button>
            <button type="button" className={button} disabled={!!busy} onClick={() => change('Stop')}>停止投屏</button>
          </div>
          <p className="mt-3 text-xs leading-5 text-ink-muted">换集或换源会结束本次投屏。电视需能直接播放该片源。</p>
        </>
      ) : !castable(url) ? <p className="text-sm">此视频没有电视可访问的网络地址。</p> : (
        <>
          <p className="mb-3 text-xs leading-5 text-ink-muted">请连接同一局域网。选择设备后会将本集播放地址发送给电视，请只选择可信设备。</p>
          <div className="grid gap-2">
            {devices.map(d => (
              <button key={d.id} type="button" disabled={!!busy} className={button + ' justify-between'} onClick={() => connect(d)}>
                <span className="truncate">{d.name}</span><span className="text-xs text-ink-muted">{d.host}</span>
              </button>
            ))}
          </div>
          {!busy && <button type="button" className={button + ' mt-3'} onClick={scan}><RefreshCw className="size-4" />重新搜索</button>}
        </>
      )}
      {busy && <p role="status" className="mt-3 flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" />{busy}</p>}
      {message && <p role="status" className="mt-3 text-sm text-ink-muted">{message}</p>}
    </dialog>
  );
}
