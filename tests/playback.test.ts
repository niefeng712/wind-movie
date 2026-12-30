import test from 'node:test';
import assert from 'node:assert/strict';
import { probeVodSource, fetchRemoteCatalog, fetchAndParseSourceImportUrl } from '../src/services/vodAdapter';
import { bufferedAhead, refillTarget, clientMediaUrl, preferNativeHls, resolveSwitchSourceEpisode,
    isHlsMedia, createProgressWatch } from '../src/services/playback';

test('回拖后用当前位置判断进展，暂停和拖动不占用卡顿时间', () => {
    const stalled = createProgressWatch();
    assert.equal(stalled(600, true, 0), false);
    for (let second = 1; second <= 40; second++) {
        assert.equal(stalled(480 + second, true, second * 1000), false);
    }
    assert.equal(stalled(520, false, 90000), false);
    assert.equal(stalled(520, true, 130000), false);
    assert.equal(stalled(520, true, 159000), false);
    assert.equal(stalled(520, true, 161000), true);
    assert.equal(stalled(521, true, 162000), false);
});

test('混合线路按本集路径识别格式，签名参数中的文件名不影响选择', () => {
    for (const ext of ['mp4', 'WEBM', 'mkv', 'flv']) {
        assert.equal(isHlsMedia(`https://media.test/file.${ext}?next=other.m3u8`, 'hls'), false);
    }
    assert.equal(isHlsMedia('https://media.test/file.m3u8?name=other.mp4', 'mp4'), true);
    assert.equal(isHlsMedia('https://media.test/play?id=7', 'hls'), true);
});

test('HLS 默认自动选路，按源选择优先直连，保留签名参数', () => {
    const base = 'http://127.0.0.1:12000';
    const raw = 'https://demo.invalid/master.m3u8?k=a%2Bb&route=foo';
    for (const route of ['auto', 'direct', undefined] as const) {
        const url = new URL(clientMediaUrl(raw, true, base, route));
        assert.equal(url.searchParams.get('route'), route ?? 'auto');
        assert.equal(url.searchParams.get('url'), raw);
    }
    assert.equal(clientMediaUrl(raw, true, null), raw);
    assert.equal(clientMediaUrl(raw, true, null, 'direct'), raw);
    const extensionless = new URL(clientMediaUrl('https://demo.invalid/play?id=1', true, base, 'direct'));
    assert.equal(extensionless.searchParams.get('route'), 'direct');
    assert.equal(extensionless.searchParams.get('playlist'), '1');
    assert.equal(extensionless.searchParams.get('url'), 'https://demo.invalid/play?id=1');
    assert.equal(clientMediaUrl(raw, false, base), raw);
});

test('换源按日期匹配美凤有约，暴风第358项对应非凡第210项', () => {
    const episodes = Array.from({ length: 210 }, (_, i) => ({
        id: String(i), name: i === 209 ? '20261224期' : i === 0 ? '20221101期' : '其他' + i
    }));
    const lines = [{ id: 'ff', format: 'hls', episodes }];
    for (const name of ['20261224', '２０２６１２２４期', '2026年12月24日', '2026-12-24', '第20261224期']) {
        assert.deepEqual(resolveSwitchSourceEpisode(lines, name), { lineId: 'ff', episodeId: '209' });
    }
    episodes.reverse();
    assert.equal(resolveSwitchSourceEpisode(lines, '20261224')?.episodeId, '209');
    assert.equal(resolveSwitchSourceEpisode(lines, '20261225期'), undefined);
    assert.equal(resolveSwitchSourceEpisode(lines, '20261224上'), undefined);
});

test('换线路查找同集，缺集、重复标签或不同加更不自动切换', () => {
    const line = (id: string, ...names: string[]) => ({ id, format: 'hls', episodes: names.map((name, index) => ({ id: String(index), name })) });
    const lines = [line('first', '第01集', '第02集'), line('second', '11', '10')];
    assert.deepEqual(resolveSwitchSourceEpisode(lines, '第 10 集'), { lineId: 'second', episodeId: '1' });
    assert.equal(resolveSwitchSourceEpisode(lines, '第3集'), undefined);
    const unnamed = { id: 'unnamed', name: '第1集', generatedName: true };
    assert.equal(resolveSwitchSourceEpisode([{ ...lines[0], episodes: [unnamed] }], '第1集'), undefined);
    assert.equal(resolveSwitchSourceEpisode([line('a', '正片')], '20261224期'), undefined);
    assert.equal(resolveSwitchSourceEpisode([line('a', '20261224期加更')], '20261224期'), undefined);
    assert.equal(resolveSwitchSourceEpisode([line('a', '20261224期', '20261224')], '20261224'), undefined);
    assert.equal(resolveSwitchSourceEpisode([line('a', 'HD')], '正片')?.episodeId, '0');
    assert.equal(resolveSwitchSourceEpisode([line('a', '下')], '上'), undefined);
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

test('片源分别回报，检索受限时只复用同一接口片单，搜索摘要按 ID 补详情', async t => {
  const src = (id: string) => ({ ...source, id, name: id, url: 'https://' + id + '.invalid/api' });
  const restricted = src('restricted');
  const detail = src('detail');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: URL[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async (cmd: string, { url }: { url: string }) => {
      if (cmd !== 'native_fetch_text') return;
      const endpoint = new URL(url);
      calls.push(endpoint);
      const search = endpoint.searchParams.has('wd');
      if (endpoint.hostname === 'restricted.invalid' && search) {
        return JSON.stringify({ code: 1002, msg: 'Current API forbids keyword search.' });
      }
      const summary = endpoint.hostname === 'detail.invalid' && search;
      return JSON.stringify({ code: 1, list: [{
        vod_id: 8, vod_name: endpoint.hostname === 'other.invalid' ? '节目第二季' : '节目',
        vod_play_url: summary ? '' : '第1集$https://example.invalid/demo.m3u8',
      }] });
    } },
  } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else Reflect.deleteProperty(globalThis,'window'); });
  const [item] = (await fetchRemoteCatalog(source, { keyword: '节目' })).items;
  const disabled = { ...src('disabled'), enabled: false };
  const lookup = async () => {
    const result = new Map<string, string>();
    await findAlternativeSourcesForMedia(item, [source, restricted, detail, src('other'), disabled], {
      onResult: row => result.set(row.sourceId, row.match?.item.lines[0]?.episodes[0]?.name ?? row.message ?? ''),
    });
    return result;
  };
  const first = await lookup();
  assert.equal(first.get('restricted'), '第1集');
  assert.equal(first.get('detail'), '第1集');
  assert.equal(first.get('other'), '未搜到同名影片');
  assert.equal(first.has('disabled'), false);
  assert.ok(calls.some(url => url.hostname === 'detail.invalid' && url.searchParams.get('ids') === '8'));
  await fetchRemoteCatalog(restricted, { page: 1 });
  assert.equal((await lookup()).get('restricted'), '第1集');
  restricted.url += '/changed';
  assert.equal((await lookup()).get('restricted'), '第1集');
  assert.ok(calls.some(url => url.pathname === '/api/changed' && !url.searchParams.has('wd')));
  assert.equal(calls.filter(url => url.hostname === 'restricted.invalid' && url.searchParams.has('wd')).length, 2);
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
