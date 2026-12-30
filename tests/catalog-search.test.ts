import assert from 'node:assert/strict';
import test from 'node:test';
import { clearCatalogPageCache, fetchRemoteCatalog, findAlternativeSourcesForMedia, searchAllSources } from '../src/services/vodAdapter';
import { resolveSwitchSourceEpisode } from '../src/services/playback';
import type { VodSource } from '../src/types/movie';

const mt: VodSource = { id: 'mt', name: '茅台', type: 'maccms', enabled: true, priority: 1,
  url: 'https://caiji.maotaizy.cc/api.php/provide/vod/', useProxy: false };
const bf = { ...mt, id: 'bf', name: '暴风', url: 'https://bf.invalid/api' };
const episode = (label: string) => label + '$https://media.invalid/a.m3u8';
const show = { vod_id: 7, vod_name: '美凤有约', type_name: '港台综艺', vod_year: '2004',
  vod_play_url: episode('第20260504期') };

function mockFeed(t: import('node:test').TestContext, read: (url: URL) => unknown) {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: URL[] = [];
  clearCatalogPageCache();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async (cmd: string, { url }: { url: string }) => {
      if (cmd !== 'native_fetch_text') return;
      const request = new URL(url);
      calls.push(request);
      const value = read(request);
      return typeof value === 'string' ? value : JSON.stringify(value);
    }},
  }});
  t.after(() => {
    clearCatalogPageCache();
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return calls;
}

function feed({ hostname, searchParams: p }: URL) {
  if (hostname === 'bf.invalid') return { list: [{ ...show, vod_play_url: episode('20261224') }] };
  if (p.has('wd')) return { code: 1002, msg: 'Current API forbids keyword search.' };
  if (p.get('ac') === 'list') return { class: [{ type_id: 27, type_name: '港台综艺' }] };
  const match = p.get('t') === '27' && p.get('pg') === '1';
  return { list: match ? [show] : [{ ...show, vod_id: 8, vod_name: '其他节目' }], pagecount: 7800 };
}

test('茅台冷启动换源只读取相关分类片单，缺期时不回退第一期', async t => {
  const requests = mockFeed(t, feed);
  const [current] = (await fetchRemoteCatalog(bf, { keyword: '美凤有约' })).items;
  const [, match] = await findAlternativeSourcesForMedia(current, [bf, mt]);
  assert.equal(match?.item.sourceId, 'mt');
  assert.ok(resolveSwitchSourceEpisode(match.item.lines, '20260504'));
  assert.equal(resolveSwitchSourceEpisode(match.item.lines, '20261224期'), undefined);
  assert.ok(requests.slice(1).every(u => !u.searchParams.has('wd')));
  assert.ok(requests.length <= 4, requests.map(u => u.search).join(' '));
});

test('多源搜索用命中节目的分类在茅台片单中匹配，并明示范围', async t => {
  const requests = mockFeed(t, feed);
  const [local, remote] = await searchAllSources('美凤有约', [mt, bf]);
  assert.deepEqual(local.items.map(i => i.title), ['美凤有约']);
  assert.equal(local.catalogOnly, true);
  assert.ok(!remote.catalogOnly);
  assert.ok(requests.every(u => u.hostname === 'bf.invalid' || !u.searchParams.has('wd')));
  const cached = await searchAllSources('美凤', [mt]);
  assert.equal(cached[0].items[0]?.sourceId, 'mt');
  const edited = { ...mt, url: 'https://changed.invalid/' };
  const [miss] = await searchAllSources('美凤', [edited]);
  assert.equal(miss.catalogOnly, true);
  assert.equal(miss.items.length, 0);
  assert.ok(requests.some(u => u.host === 'changed.invalid' && u.searchParams.has('wd')));
});

test('自定义备用仍可搜索，普通接口故障不当作搜索受限', async t => {
  const requests = mockFeed(t, url => url.hostname === 'mirror.invalid' ? { list: [show] }
    : url.hostname === 'broken.invalid' ? { code: 500 } : feed(url));
  const [custom, broken] = await searchAllSources('美凤', [
    { ...mt, backupUrls: ['https://mirror.invalid/'] },
    { ...mt, id: 'broken', url: 'https://broken.invalid/' },
  ]);
  assert.equal(custom.items[0]?.title, '美凤有约');
  assert.ok(!custom.catalogOnly && !broken.catalogOnly);
  assert.ok(broken.error);
  assert.ok(requests.every(u => u.searchParams.has('wd')));
});

test('中止片单匹配后不再请求分类或详情', async t => {
  const controller = new AbortController();
  const calls = mockFeed(t, u => {
    if (u.hostname !== 'bf.invalid') controller.abort();
    return feed(u);
  });
  const [current] = (await fetchRemoteCatalog(bf, { keyword: '美凤有约' })).items;
  const results = await findAlternativeSourcesForMedia(current, [bf, mt], { signal: controller.signal });
  assert.equal(results.length, 1);
  assert.equal(calls.length, 2);
});

test('新导入的任意接口拒绝关键词时自动查本源，换源复用结果，修改接口立即重试', async t => {
  const requests = mockFeed(t, u => {
    if (u.host === 'normal.invalid' || u.host === 'bf.invalid') return { list: [show] };
    if (u.searchParams.has('wd')) throw '系统默认:HTTP 403(120ms)';
    return feed(u);
  });
  const added = { ...bf, id: 'new', url: 'https://new.invalid/vod/' };
  const [limited, normal] = await searchAllSources('美凤有约', [added, bf]);
  assert.equal(limited.catalogOnly, true);
  assert.equal(limited.items[0]?.sourceId, 'new');
  const matches = await findAlternativeSourcesForMedia(normal.items[0], [bf, added]);
  assert.equal(matches.length, 2);
  assert.equal(requests.filter(u => u.host === 'new.invalid' && u.searchParams.has('wd')).length, 1);
  const [edited] = await searchAllSources('美凤', [{...added, url: 'https://normal.invalid/'}]);
  assert.equal(edited.catalogOnly, false);
  const [backup] = await searchAllSources('美凤', [{...added, backupUrls:['https://normal.invalid/']}]);
  assert.equal(backup.catalogOnly, false);
});

test('新源的 XML、TVBox、验证页与业务拒绝共用回退，正常空结果与整站故障仍可区分', async t => {
  const calls = mockFeed(t, u => {
    if (u.host === 'down.invalid') throw new Error('HTTP 403');
    if (u.host === 'empty.invalid') return { list: [] };
    if (u.searchParams.has('wd')) {
      if (u.host === 'tv.invalid') return '<html><title>Just a moment...</title></html>';
      if (u.host === 'xml.invalid') return '<rss><msg>接口禁止搜索</msg></rss>';
      return { code: 403, msg: '禁止访问' };
    }
    return '<rss><list><video><id>9</id><name>你最想做的事</name></video></list></rss>';
  });
  const results = await searchAllSources('你最想做的事', ['tv','xml','new','empty','down'].map(id => ({
    ...bf, id, url: 'https://' + id + '.invalid/', format: id === 'xml' ? 'xml' : undefined,
    provider: id === 'tv' ? 'tvbox' : undefined,
  })));
  for (const r of results.slice(0,3)) {
    assert.equal(r.catalogOnly, true);
    assert.equal(r.items[0]?.sourceId, r.sourceId);
  }
  assert.equal(results[3].catalogOnly, false);
  assert.equal(calls.filter(u => u.hostname === 'empty.invalid').length, 1);
  assert.match(results[4].error!, /403/);
});

test('新源常见的非字符串字段不导致整页崩溃，可用其它站分类别名匹配本源节目', async t => {
  mockFeed(t, u => {
    if (u.host === 'bf.invalid') return { list: [show] };
    if (u.searchParams.has('wd')) throw new Error('HTTP 403');
    if (u.searchParams.get('ac') === 'list') return { class: [
      { type_id: 9, type_name: '台湾综艺' }, { type_id: 10, type_name: '大陆综艺' },
    ] };
    return { list: u.searchParams.get('t') === '9' ? [
      { ...show, vod_id: 22, vod_name: '节目预告', vod_play_from: null, vod_play_url: null },
      { ...show, vod_class: ['综艺'], vod_actor: ['甲','乙'], vod_director: null, vod_duration: 45 },
    ] : [] };
  });
  const [result] = await searchAllSources('美凤有约', [{...bf, id: 'new', url:'https://new.invalid/'}, bf]);
  assert.deepEqual(result.items[0].actors, ['甲', '乙']);
  assert.equal(result.items[0].durationLabel, '45');
  assert.equal(result.items[0].lines.length, 1);
});

test('Android 自动识别新增 TVBox XML 站点的 HTTP 403，无需预置域名', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {configurable: true, value: {
    location: {protocol:'https:', hostname:'localhost'}, Capacitor: {isNativePlatform: () => true},
  }});
  clearCatalogPageCache();
  t.after(() => {
    clearCatalogPageCache();
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const calls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const u = new URL(url);
    calls.push(u);
    if (u.searchParams.has('wd')) return new Response('Forbidden', {status:403});
    return new Response('<rss><list><video><id>42</id><name>美凤有约</name></video></list></rss>');
  });
  const [result] = await searchAllSources('美凤', [
    {...bf, id:'xml', provider:'tvbox', format:'xml', url:'https://new.invalid/at/xml/'},
  ]);
  assert.equal(result.catalogOnly, true);
  assert.equal(result.items[0].id, 'xml::42');
  assert.deepEqual(calls.map(u=>u.searchParams.get('wd')), ['美凤',null]);
});

test('临时 403 只降级当前搜索，用户下一次搜索立即尝试关键词', async t => {
  let attempts = 0;
  mockFeed(t, u => {
    if (u.searchParams.has('wd') && ++attempts === 1) throw new Error('HTTP 403');
    return { list: [show] };
  });
  const [first] = await searchAllSources('美凤', [bf]);
  assert.equal(first.catalogOnly, true);
  const [second] = await searchAllSources('美凤有约', [bf]);
  assert.equal(second.catalogOnly, false);
  assert.equal(attempts, 2);
});

test('同名但明确年份不同的影片不能作为换源候选，包括补详情后才得到年份', async t => {
  mockFeed(t, u => {
    if (u.host === 'bf.invalid') return { list: [show] };
    const summary = u.host === 'summary.invalid' && !u.searchParams.has('ids');
    return { list: [{ ...show, vod_year: summary ? '' : '1999', vod_play_url: summary ? '' : episode('第20260504期') }] };
  });
  const [item] = (await fetchRemoteCatalog(bf, { keyword: '美凤' })).items;
  const matches = await findAlternativeSourcesForMedia(item, [bf, ...['other', 'summary'].map(id => ({ ...bf, id, url: 'https://' + id + '.invalid/' }))]);
  assert.deepEqual(matches.map(m => m.sourceId), ['bf']);
});

test('普通媒体和协议相对海报不会误作清单或占位图', async t => {
  mockFeed(t, () => ({ list: ['webm', 'mkv', 'flv'].map((ext, vod_id) => ({ ...show, vod_id,
    vod_pic: '//cdn.invalid/img.jpg', vod_play_url: '正片$https://cdn.invalid/file.' + ext + '?sig=a%2Bb' })) }));
  const { items } = await fetchRemoteCatalog(bf, { keyword: '美凤' });
  assert.equal(items.length, 3);
  for (const item of items) {
    assert.notEqual(item.lines[0].format, 'hls');
    assert.equal(item.posterUrl, 'https://cdn.invalid/img.jpg');
  }
});

test('手动刷新已重置连接，下次检查不重复刷新；外部切换只通知一次', async t => {
  const { networkChanged } = await import('../src/services/vodAdapter');
  let epoch = 20;
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {configurable:true, value:{ __TAURI_INTERNALS__: {
    invoke: async (_: string, {reset}: {reset: boolean}) => String(reset ? ++epoch : epoch),
  }}});
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  await networkChanged();
  clearCatalogPageCache();
  assert.equal(await networkChanged(), false);
  epoch++;
  assert.equal(await networkChanged(), true);
  assert.equal(await networkChanged(), false);
});

test('Android 自动模式遇网关失败尝试原生直连，手动系统与直连各自独立', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const attempts: string[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    location: { protocol:'https:', hostname:'localhost' }, Capacitor: {
      getPlatform: () => 'android', isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'WindTransport',
      nativePromise: async (_plugin: string, method: string, args: {url:string}) => {
        if (method === 'get') attempts.push('direct');
        return {url:args.url,status:200,data:JSON.stringify({ list: [show] })};
      },
    },
  }});
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  t.mock.method(globalThis, 'fetch', async () => { attempts.push('system'); return new Response('', {status:502}); });
  const search = (apiRoute: VodSource['apiRoute']) => fetchRemoteCatalog({...bf,apiRoute}, {keyword:'美凤'});
  assert.equal((await search('auto')).items.length, 1);
  await assert.rejects(search('system'), /502/);
  assert.equal((await search('direct')).items.length, 1);
  assert.deepEqual(attempts, ['system','direct','system','direct']);
});
