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
      return JSON.stringify(read(request));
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
