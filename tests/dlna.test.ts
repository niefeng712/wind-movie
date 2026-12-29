import assert from 'node:assert/strict';
import test from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import { cast, castable, discover, seek } from '../src/services/dlna';

const device = { id: 'tv', host: '192.168.1.2', name: 'TV', service: 'urn:schemas-upnp-org:service:AVTransport:2' };
const media = 'https://media.invalid/episode.m3u8?query=a%2Bb&token=1';

test('投屏只使用可供电视访问的原始地址', () => {
  assert.equal(castable(media), true);
  for (const url of ['file:///demo.mp4', 'blob:http://localhost/abc', 'http://127.0.0.1:4555/media?url=x',
    'http://user:pass@site.invalid/', 'http://[::1]/a', 'https://localhost/video', '']) {
    assert.equal(castable(url), false);
  }
});

for (const android of [true, false]) {
  test((android ? 'Android' : 'Windows') + ' DLNA 保留签名参数，兼容空元数据，换集时不发旧播放指令', async t => {
    const commands: { action: string; body: string }[] = [];
    const controller = new AbortController();
    let cancel = false;
    const reply = async (method: string, args: typeof commands[number]) => {
      if (method === 'discover') return { devices: [device, { ...device, service: 'invalid' }] };
      assert.equal(method, 'command');
      if (cancel) controller.abort();
      commands.push(args);
      return { status: commands.length === 1 ? 500 : 200 };
    };
    const w = android ? { Capacitor: { getPlatform: () => 'android',
      nativePromise: (plugin: string, ...args: Parameters<typeof reply>) => {
        assert.equal(plugin, 'WindDlna');
        return reply(...args);
      } } } : { __TAURI_INTERNALS__: { invoke: (cmd: string, args: typeof commands[number]) =>
        reply(cmd.replace(/^dlna_/, ''), args) } };
    const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: w });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, 'window', old);
      else Reflect.deleteProperty(globalThis, 'window');
    });
    assert.deepEqual(await discover(), [device]);
    const title = '美凤 & <有约>';
    await cast(device, media, title, true, controller.signal);
    await seek(device, 3702.9);
    assert.deepEqual(commands.map(c => c.action), ['SetAVTransportURI','SetAVTransportURI','Play','Seek']);
    const xml = (s: string) => new DOMParser().parseFromString(s, 'application/xml');
    const msg = xml(commands[0].body);
    assert.equal(msg.getElementsByTagName('CurrentURI')[0].textContent, media);
    const didl = xml(msg.getElementsByTagName('CurrentURIMetaData')[0].textContent!);
    assert.equal(didl.getElementsByTagName('res')[0].textContent, media);
    assert.equal(didl.getElementsByTagName('dc:title')[0].textContent, title);
    assert.match(commands[1].body, /<CurrentURIMetaData><\/CurrentURIMetaData>/);
    assert.match(commands[3].body, /<Target>01:01:42<\/Target>/);
    cancel = true;
    await assert.rejects(cast(device, media, title, true, controller.signal), { name: 'AbortError' });
    assert.equal(commands.length, 5);
  });
}
