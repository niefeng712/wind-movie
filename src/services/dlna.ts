export type Renderer = { id: string; name: string; host: string; service: string };
type Response = { devices?: Renderer[]; status?: number };
type Desktop = { invoke: (command: string, args: object) => Promise<Response> };
type Mobile = {
  getPlatform?: () => string;
  nativePromise: (plugin: string, method: string, args: object) => Promise<Response>;
};

function bridge() {
  const w = window as unknown as {
    __TAURI__?: { core?: Desktop }; __TAURI_INTERNALS__?: Desktop; Capacitor?: Mobile;
  };
  const desktop = w.__TAURI__?.core ?? w.__TAURI_INTERNALS__;
  const mobile = w.Capacitor;
  if (desktop) return (method: string, args: object) => desktop.invoke('dlna_' + method, args);
  if (mobile?.getPlatform?.() === 'android') {
    return (method: string, args: object) => mobile.nativePromise('WindDlna', method, args);
  }
}

export const supportsDlna = () => !!bridge();

export async function discover() {
  const call = bridge();
  if (!call) throw new Error();
  const { devices } = await call('discover', {});
  if (!Array.isArray(devices)) throw new Error();
  return devices.filter(d => /^urn:schemas-upnp-org:service:AVTransport:\d+$/.test(d.service));
}

function escapeXml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

type Action = 'SetAVTransportURI' | 'Play' | 'Pause' | 'Stop' | 'Seek';
async function send(device: Renderer, action: Action, params: Record<string, string>) {
  const call = bridge();
  if (!call || !/^urn:schemas-upnp-org:service:AVTransport:\d+$/.test(device.service)) throw new Error();
  const fields = Object.entries({ InstanceID: '0', ...params }).map(([key, value]) =>
    '<' + key + '>' + escapeXml(value) + '</' + key + '>').join('');
  const body = '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    '<s:Body><u:' + action + ' xmlns:u="' + device.service + '">' + fields +
    '</u:' + action + '></s:Body></s:Envelope>';
  const { status } = await call('command', { id: device.id, action, body });
  return status !== undefined && status >= 200 && status < 300;
}

export async function control(device: Renderer, action: 'Play' | 'Pause' | 'Stop') {
  if (!await send(device, action, action === 'Play' ? { Speed: '1' } : {})) throw new Error();
}

export function castable(raw: string) {
  try {
    const address = new URL(raw);
    return /^https?:$/.test(address.protocol) && !address.username && !address.password &&
      !/^(?:localhost\.?|127\.|0\.0\.0\.0|\[::1\]|\[::\])/i.test(address.hostname) &&
      !/[\x00-\x1f]/.test(raw);
  } catch { return false; }
}

export async function cast(device: Renderer, raw: string, title: string, hls: boolean, signal: AbortSignal) {
  if (!castable(raw)) throw new Error();
  const type = hls ? 'application/vnd.apple.mpegurl' : 'video/mp4';
  const metadata = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="0" parentID="-1" restricted="1"><dc:title>' +
    escapeXml(title.replace(/[\x00-\x1f]/g, ' ').slice(0, 200)) + '</dc:title>' +
    '<upnp:class>object.item.videoItem</upnp:class><res protocolInfo="http-get:*:' + type + ':*">' +
    escapeXml(raw) + '</res></item></DIDL-Lite>';
  const set = (value: string) => send(device, 'SetAVTransportURI', { CurrentURI: raw, CurrentURIMetaData: value });
  signal.throwIfAborted();
  if (!await set(metadata)) {
    // Some televisions reject DIDL-Lite and only accept the raw URL.
    signal.throwIfAborted();
    if (!await set('')) throw new Error();
  }
  signal.throwIfAborted();
  await control(device, 'Play');
}

export async function seek(device: Renderer, time: number) {
  const parts = [Math.floor(time / 3600), Math.floor(time / 60) % 60, Math.floor(time) % 60];
  return send(device, 'Seek', { Unit: 'REL_TIME', Target: parts.map(n => String(n).padStart(2, '0')).join(':') });
}
