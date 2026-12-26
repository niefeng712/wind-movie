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
    const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
        configurable: true, value: {
            __TAURI_INTERNALS__: {
                invoke: async (_: string, { url }: { url: string }) => {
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

