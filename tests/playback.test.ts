import test from 'node:test';
import assert from 'node:assert/strict';
import { probeVodSource, fetchRemoteCatalog, fetchAndParseSourceImportUrl } from '../src/services/vodAdapter';
import { clientMediaUrl, preferNativeHls } from '../src/services/playback';

test('仅非凡的桌面 HLS 入口选择自动网络，保留签名和原有播放路径', () => {
    const base = 'http://127.0.0.1:12000';
    const api = 'https://cj.ffzyapi.com/api.php/provide/vod/at/json/';
    const raw = 'https://demo.invalid/master.m3u8?k=a%2Bb&route=foo';
    const url = new URL(clientMediaUrl(raw, true, base, api));
    assert.equal(url.searchParams.get('route'), 'auto');
    assert.equal(url.searchParams.get('url'), raw);
    assert.equal(clientMediaUrl(raw, true, base, 'https://cj.ffzyapi.com.example.org/'),
        clientMediaUrl(raw, true, base));
    assert.equal(clientMediaUrl(raw, true, null, api), raw);
    assert.equal(clientMediaUrl(raw, false, base, api), raw);
});

test('桌面 HLS 保留查询参数，普通视频直接交给系统流式播放', () => {
    const base = 'http://127.0.0.1:12000';
    const raw = 'https://example.org/a.m3u8?token=x%2By&v=1';
    assert.equal(new URL(clientMediaUrl(raw, true, base)).searchParams.get('url'), raw);
    assert.equal(clientMediaUrl(raw, true, null), raw);
    assert.equal(clientMediaUrl(raw, true, undefined), '');
    const mp4 = 'https://example.org/video.mp4';
    assert.equal(clientMediaUrl(mp4, false, base), mp4);
    assert.equal(preferNativeHls(true, 'probably'), true);
    assert.equal(preferNativeHls(true, ''), false);
    assert.equal(preferNativeHls(false, 'maybe'), false);
});
const source = { id: 'demo', name: 'demo', type: 'maccms', url: 'https://example.org/api.php/provide/vod/', enabled: true, priority: 1, useProxy: true } as Parameters<typeof probeVodSource>[0];
for (const platform of ['windows', 'macos', 'android', 'ios']) {
    test(`${platform}: 原生探测不误报 HTML，保留 HTTP 错误，搜索不依赖网页后端`, async t => {
        const desktop = ['windows', 'macos'].includes(platform);
        let status = 200, body = '<html>Unavailable</html>';
        const urls: string[] = [];
        const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
        Object.defineProperty(globalThis, 'window', {
            configurable: true, value: {
                location: new URL('https://localhost'),
                Capacitor: { isNativePlatform: () => !desktop },
                __TAURI_INTERNALS__: desktop ? { invoke: async (_: string, { url }: { url: string }) => { urls.push(url); if (status !== 200) throw `HTTP ${status}`; return body; } } : undefined
            }
        });
        t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else Reflect.deleteProperty(globalThis, 'window'); });
        t.mock.method(globalThis, 'fetch', async (url: string) => { urls.push(url); return new Response(body, { status }); });
        assert.equal((await probeVodSource(source)).ok, false);
        for (status of [403, 429]) assert.equal((await probeVodSource(source)).status, status);
        status = 200; body = JSON.stringify({ code: 1, list: [], page: 1, pagecount: 1, total: 0 });
        assert.equal((await probeVodSource(source)).ok, true);
        await fetchRemoteCatalog(source, { keyword: '测试' });
        body = JSON.stringify([source]);
        assert.equal((await fetchAndParseSourceImportUrl(source.url)).sources.length, 1);
        const controller = new AbortController();
        const pending = fetchRemoteCatalog(source, {}, controller.signal);
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        assert.ok(urls.length >= 5 && urls.every(url => url.startsWith(source.url)));
    });
}
