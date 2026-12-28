import test from 'node:test';
import assert from 'node:assert/strict';
import { probeVodSource, fetchRemoteCatalog, fetchAndParseSourceImportUrl } from '../src/services/vodAdapter';
import { bufferedAhead, refillTarget, clientMediaUrl, preferNativeHls, resolveSwitchSourceEpisode } from '../src/services/playback';

test('所有导入的 HLS 入口均自动选择网络并保留签名参数', () => {
    const base = 'http://127.0.0.1:12000';
    const raw = 'https://demo.invalid/master.m3u8?k=a%2Bb&route=foo';
    for (const api of [
        'https://cj.ffzyapi.com/api.php/provide/vod/at/json/',
        'https://other.example.org/api.php/provide/vod/',
        undefined,
    ]) {
        const url = new URL(clientMediaUrl(raw, true, base, api));
        assert.equal(url.searchParams.get('route'), 'auto');
        assert.equal(url.searchParams.get('url'), raw);
    }
    assert.equal(clientMediaUrl(raw, true, null), raw);
    assert.equal(clientMediaUrl(raw, false, base), raw);
});

test('换源优先匹配集数，缺集时不错误延续播放进度并提示用户选择', () => {
    const shortLines = [
        { id: 'l1', format: 'hls', episodes: [{ id: 'e1', name: '第1集' }, { id: 'e2', name: '第2集' }] },
    ];
    const miss = resolveSwitchSourceEpisode(shortLines, 9, 600);
    assert.equal(miss.episodeId, 'e1');
    assert.equal(miss.resumeTime, 0);
    assert.match(miss.switchNotice || '', /仅收录 2 集.*第 10 集/);

    const fullLines = [
        { id: 'l2', format: 'hls', episodes: Array.from({ length: 12 }, (_, i) => ({ id: `e${i + 1}`, name: `第${i + 1}集` })) },
    ];
    const hit = resolveSwitchSourceEpisode(fullLines, 9, 600);
    assert.equal(hit.episodeId, 'e10');
    assert.equal(hit.resumeTime, 600);
    assert.equal(hit.switchNotice, undefined);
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
                __TAURI_INTERNALS__: desktop ? { invoke: async (cmd: string, { url }: { url: string }) => { if (cmd === "cancel_feed") { assert.equal(url, undefined); return; } if (cmd === "log_webview_result") { assert.equal(url, new URL(source.url).origin); return; } urls.push(url); if (status !== 200) throw `HTTP ${status}`; return body; } } : undefined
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

import { probePlayback } from '../src/services/mediaProbe';

test('安卓播放检测跟随相对地址并区分分片失败和接口成功', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {configurable:true, value:{
    location:new URL('https://localhost'), Capacitor:{ isNativePlatform:() => true }
  }});
  t.after(() => {
    if (old) Object.defineProperty(globalThis,'window',old);
    else Reflect.deleteProperty(globalThis,'window');
  });
  let status = 403;
  t.mock.method(globalThis,'fetch',async (url:string) => {
    if (url.includes('/api.php/')) return new Response(JSON.stringify({list:[{
      vod_id:1, vod_name:'样本', vod_play_url:'https://media.invalid/master.m3u8'
    }]}));
    if (url.endsWith('master.m3u8')) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv/index.m3u8');
    if (url.endsWith('v/index.m3u8')) return new Response('#EXTM3U\n#EXTINF:6,\nseg.ts?sig=demo');
    assert.equal(url,'https://media.invalid/v/seg.ts?sig=demo');
    return new Response('TS bytes',{status});
  });
  assert.match(await probePlayback(source), /分片.*403/);
  status=200;
  assert.match(await probePlayback(source), /首个分片可读取/);
});

import { refreshEpisodeUrl, findAlternativeSourcesForMedia } from '../src/services/vodAdapter';

test('仅直连保留线路设置，备用接口只接收查询字段，刷新仅匹配同一集', async t => {
  const calls: URL[] = [];
  const provider = { ...source, apiRoute: 'direct' as const, url: source.url + '?secret=private',
    backupUrls: ['https://mirror.invalid/api?key=mirror'] };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async (cmd: string, args: {url:string; apiRoute:string}) => {
      assert.equal(cmd, 'native_fetch_text');
      assert.equal(args.apiRoute, 'direct');
      const url = new URL(args.url);
      calls.push(url);
      if (url.hostname !== 'mirror.invalid') throw new Error('连接被重置');
      return JSON.stringify({ list: [{ vod_id: 7, vod_name: '测试', vod_play_from: '线路',
        vod_play_url: '第一集$https://media.invalid/new.m3u8' }] });
    }}
  }});
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  const signal = new AbortController().signal;
  const [item] = (await fetchRemoteCatalog(provider, { keyword: '测试' }, signal)).items;
  assert.equal(calls[1].searchParams.get('wd'), '测试');
  assert.equal(calls[1].searchParams.get('key'), 'mirror');
  assert.equal(calls[1].searchParams.has('secret'), false);
  assert.equal(await refreshEpisodeUrl(provider, item, '线路', '第一集', signal), 'https://media.invalid/new.m3u8');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].hostname, 'mirror.invalid');
  assert.equal(calls[2].searchParams.get('ids'), '7');
  assert.equal(await refreshEpisodeUrl(provider, item, '线路', '第二集', signal), undefined);
});

test('卡顿恢复只计算播放位置连续缓冲，跳过远端区间', () => {
  const ranges = { length: 2, start: (i: number) => [1, 50][i], end: (i: number) => [10, 100][i] };
  assert.equal(bufferedAhead(ranges, 8), 2);
  assert.equal(bufferedAhead(ranges, 30), 0);
  assert.equal(bufferedAhead(ranges, 50), 50);
});

test('加速播放多缓冲，片尾不要求额外分片', () => {
  assert.equal(refillTarget(100, 1), 6);
  assert.equal(refillTarget(100, 2), 12);
  assert.equal(refillTarget(3, 1), 2.75);
  assert.equal(refillTarget(0.1, 1), 0);
});

test('切换网络后可重试上次超时的片源，编辑接口后不再复用旧的同名影片', async t => {
  const other = { ...source, id: 'alt', name: 'other', url: 'https://alt.invalid/api' };
  let available = false;
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async (cmd: string, {url}: {url:string}) => {
      if (cmd !== 'native_fetch_text') return;
      const host = new URL(url).hostname;
      if (host === 'alt.invalid' && !available) throw new Error('连接超时');
      return JSON.stringify({list: [{ vod_id: host === 'edited.invalid' ? 3 : 2, vod_name: '同一部测试影片',
        vod_play_from: '线路', vod_play_url: '正片$https://media.invalid/test.m3u8' }]});
    }}
  }});
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('断网'); });
  const [item] = (await fetchRemoteCatalog(source, { keyword: '测试影片' })).items;
  const search = () => findAlternativeSourcesForMedia(item, [source, other]);
  assert.equal((await search()).length, 1);
  available = true;
  const recovered = await search();
  assert.equal(recovered.length, 2);
  other.url = 'https://edited.invalid/api';
  assert.notEqual((await search())[1].item.id, recovered[1].item.id);
});
