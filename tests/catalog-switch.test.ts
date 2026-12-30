import test from 'node:test';
import assert from 'node:assert/strict';
import * as vod from '../src/services/vodAdapter';

test('TVBox 发现到片库复用两页；刷新和换源重新请求', async t => {
    const imported = vod.parseSourceImportDetailed(JSON.stringify({
        sites: [
            { name: 'CMS', type: 1, api: 'https://demo.invalid/api.php/provide/vod/' },
            { name: 'Spider', type: 3, api: 'csp_demo' }
        ]
    }));
    assert.equal(imported.format, 'tvbox');
    assert.equal(imported.tvboxSpiderCount, 1);
    const source = imported.sources[0];
    let calls = 0;
    let resets = 0;
    const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
        configurable: true, value: {
            __TAURI_INTERNALS__: {
                invoke: async (cmd: string, { url, reset }: { url: string; reset?: boolean }) => {
                    if (cmd === 'network_generation') { if (reset) resets++; return '2'; }
                    assert.equal(cmd, 'native_fetch_text');
                    calls++;
                    const pg = Number(new URL(url).searchParams.get('pg'));
                    await new Promise(resolve => setTimeout(resolve, 180));
                    return JSON.stringify({ list: [{ vod_id: pg, vod_name: `示例${pg}`, vod_play_from: 'hls', vod_play_url: 'https://demo.invalid/test.m3u8' }], page: pg, pagecount: 2, total: 2 });
                }
            }
        }
    });
    t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
    const start = performance.now();
    const home = await vod.fetchAggregatedMacCmsCatalog([source], 1, new AbortController().signal);
    const switched = performance.now();
    const library = await vod.fetchAggregatedMacCmsCatalog([source], 1, new AbortController().signal, { channel: '全部', genre: '全部' });
    console.log({ firstMs: Math.round(switched - start), switchMs: Math.round(performance.now() - switched), calls });
    assert.ok(home.items.length);
    assert.deepEqual(library.items, home.items);
    assert.equal(calls, 2);
    vod.clearCatalogPageCache();
    await vod.fetchAggregatedMacCmsCatalog([source]);
    assert.equal(calls, 4);
    assert.equal(resets, 1);
    await vod.fetchRemoteCatalog({ ...source, url: 'https://other.invalid/api.php/provide/vod/' });
    assert.equal(calls, 5);
});

test('部分源失败时先返回可用源总数与页数，并准确标记 failedSources', async t => {
    const okSource = {
        id: 'ok', name: '可用源', type: 'maccms' as const, enabled: true,
        url: 'https://ok.invalid/api.php/provide/vod/', priority: 1, useProxy: false,
    };
    const badSource = {
        id: 'bad', name: '失效源', type: 'maccms' as const, enabled: true,
        url: 'https://bad.invalid/api.php/provide/vod/', priority: 2, useProxy: false,
    };
    const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
        configurable: true, value: {
            __TAURI_INTERNALS__: {
                invoke: async (_: string, { url }: { url: string }) => {
                    const target = new URL(url);
                    if (target.hostname === 'bad.invalid') {
                        throw new Error('代理:超时；直连:网络连接失败');
                    }
                    const pg = Number(target.searchParams.get('pg'));
                    return JSON.stringify({
                        list: [{ vod_id: pg, vod_name: `影片${pg}`, vod_play_from: 'hls', vod_play_url: 'https://ok.invalid/a.m3u8' }],
                        page: pg,
                        pagecount: 100,
                        total: 2000,
                    });
                },
            },
        },
    });
    t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });

    let firstMeta: { total: number; pageCount: number; sourceTotals: { id: string; name: string; total: number }[] } | undefined;
    const res = await vod.fetchAggregatedMacCmsCatalog([badSource, okSource], 1, new AbortController().signal, {
        onFirstItems: (_items, meta) => { firstMeta = meta; },
    });

    assert.equal(firstMeta?.total, 2000);
    assert.equal(firstMeta?.pageCount, 50);
    assert.deepEqual(firstMeta?.sourceTotals, [{ id: 'ok', name: '可用源', total: 2000 }]);
    assert.equal(res.items.length, 2);
    assert.equal(res.total, 2000);
    assert.equal(res.failedSources?.length, 1);
    assert.equal(res.failedSources?.[0].id, 'bad');
    assert.equal(res.failedSources?.[0].name, '失效源');
});

test('3个及以上源时每源仅拉1页并按完成顺序流式回调 onPartialResult', async t => {
    const mk = (id: string, name: string) => ({
        id, name, type: 'maccms' as const, enabled: true,
        url: `https://${id}.invalid/api.php/provide/vod/`, priority: 1, useProxy: false,
    });
    const sources = [mk('s1', '源1'), mk('s2', '源2'), mk('s3', '源3')];
    let calls = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });

    const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
        configurable: true, value: {
            __TAURI_INTERNALS__: {
                invoke: async (_: string, { url }: { url: string }) => {
                    calls++;
                    const host = new URL(url).hostname;
                    if (host === 's3.invalid') await slowGate;
                    if (host === 's2.invalid') await new Promise((r) => setTimeout(r, 20));
                    return JSON.stringify({
                        list: [{ vod_id: host, vod_name: `${host}片`, vod_play_from: 'hls', vod_play_url: 'https://ok.invalid/a.m3u8' }],
                        page: 1,
                        pagecount: 500,
                        total: 10000,
                    });
                },
            },
        },
    });
    t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });

    const totalsSeen: number[] = [];
    const task = vod.fetchAggregatedMacCmsCatalog(sources, 1, new AbortController().signal, {
        onPartialResult: (partial) => totalsSeen.push(partial.total),
    });

    await new Promise((r) => setTimeout(r, 60));
    assert.ok(totalsSeen.includes(10000), '快源应先回调');
    assert.ok(totalsSeen.includes(20000), '中速源到达后应立刻叠加，不等最慢源');
    releaseSlow();

    const finalRes = await task;
    assert.equal(calls, 3);
    assert.equal(finalRes.total, 30000);
    assert.equal(finalRes.pageCount, 500);
});

test('短时缓存失效域名避免重复卡顿，清理缓存后立即重试', async t => {
    vod.clearCatalogPageCache();
    const dead = {
        id: 'dead-host', name: '失效测试源', type: 'maccms' as const, enabled: true,
        url: 'https://dead-cache.invalid/api.php/provide/vod/', priority: 1, useProxy: false,
    };
    let calls = 0;
    let resets = 0;
    const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
        configurable: true, value: {
            __TAURI_INTERNALS__: {
                invoke: async (cmd: string, { reset }: { reset?: boolean }) => {
                    if (cmd === 'network_generation') { if (reset) resets++; return '2'; }
                    assert.equal(cmd, 'native_fetch_text');
                    calls++;
                    throw new Error('系统默认:超时；系统TLS直连:超时');
                },
            },
        },
    });
    t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });

    await assert.rejects(() => vod.fetchRemoteCatalog(dead, { page: 1 }));
    assert.equal(calls, 1);
    await assert.rejects(() => vod.fetchRemoteCatalog(dead, { page: 1 }));
    assert.equal(calls, 1);

    vod.clearCatalogPageCache();
    await assert.rejects(() => vod.fetchRemoteCatalog(dead, { page: 1 }));
    assert.equal(calls, 2);
    assert.equal(resets, 1);
});

test('失败冷却仅作用于同一源的普通片库，搜索、换线路及恢复后可重试', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: string[] = [];
  let down = true;
  const source = { id: 'a', name: 'A', type: 'maccms' as const, enabled: true, priority: 1,
    url: 'https://a.invalid/api.php/provide/vod/', useProxy: true };
  const all = [source, ...['b', 'c'].map(id => ({...source, id, name:id, url:'https://' + id + '.invalid/'}))];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  Object.defineProperty(globalThis, 'window', { configurable:true, value:{ __TAURI_INTERNALS__:{
    invoke: async (_:string, {url, apiRoute}:{url:string; apiRoute:string}) => {
      const u = new URL(url);
      calls.push([u.host, u.searchParams.get('pg'), apiRoute].join(':'));
      if (down && u.host !== 'a.invalid') throw new Error('系统默认:超时');
      return JSON.stringify({ list:[{vod_id:1,vod_name:u.host}], pagecount:40, total:800 });
    }
  }}});
  t.after(() => {
    vod.clearCatalogPageCache();
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  vod.clearCatalogPageCache();
  assert.equal((await vod.fetchAggregatedMacCmsCatalog(all,1)).failedSources?.length,2);
  calls.length=0;
  await vod.fetchAggregatedMacCmsCatalog(all,2);
  assert.deepEqual(calls,['a.invalid:2:auto']);
  down=false;
  await vod.fetchRemoteCatalog(all[1], {keyword:'test'});
  await vod.fetchRemoteCatalog({...all[2], apiRoute:'direct'}, {page:1});
  assert.deepEqual(calls.slice(1),['b.invalid:1:auto','c.invalid:1:direct']);
  now+=15001;
  assert.equal((await vod.fetchAggregatedMacCmsCatalog(all,3)).sourceTotals.length,3);
  assert.ok(calls.includes('c.invalid:3:auto'));
});
