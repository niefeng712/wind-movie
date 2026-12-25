import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../src/App';
import { CURATED_CATALOG, DEFAULT_SOURCES } from '../src/data/catalog';
import { saveHistory, saveSources } from '../src/services/storage';
import { fetchAggregatedMacCmsCatalog } from '../src/services/vodAdapter';
import type { VodSource } from '../src/types/movie';

const source: VodSource = {
  id: 'demo', name: '导入测试源', type: 'maccms', enabled: true,
  url: 'https://demo.invalid/api.php/provide/vod/', priority: 1, useProxy: true,
};

test('发现首屏不展示内置影片；只显示已启用源的续播记录', (t) => {
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  function firstRender() {
    const html = renderToStaticMarkup(createElement(App));
    for (const item of CURATED_CATALOG) {
      assert.equal(html.includes(item.title), false, `发现页不应展示 ${item.title}`);
    }
    return html;
  }

  assert.match(firstRender(), /暂无启用的苹果 CMS 源/);
  const demo = CURATED_CATALOG[0];
  const remote = { ...demo, id: 'demo::1', sourceId: source.id, title: '导入影片记录' };
  saveHistory([demo, remote].map((item) => ({
    mediaId: item.id, sourceId: item.sourceId, title: item.title, mediaSnapshot: item,
    lineId: 'line', lineName: '线路', episodeId: '1', episodeName: '第一集',
    currentTime: 20, duration: 80, updatedAt: 1,
  })));
  saveSources([...DEFAULT_SOURCES, source]);
  const loading = firstRender();
  assert.match(loading, /正在连接导入源/);
  assert.match(loading, /导入影片记录/);
  saveSources([...DEFAULT_SOURCES, { ...source, enabled: false }]);
  const disabled = firstRender();
  assert.match(disabled, /暂无启用的苹果 CMS 源/);
  assert.doesNotMatch(disabled, /导入影片记录|正在连接导入源/);
});

test('发现页先显示已返回的首页，不等待慢源，最终仍按原顺序汇总', async (t) => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const invoke = async (_: string, { url }: { url: string }) => {
    calls++;
    const target = new URL(url);
    const pg = Number(target.searchParams.get('pg'));
    const slow = target.hostname === 'slow.invalid';
    if (slow || pg === 2) await gate;
    return JSON.stringify({ list: [{ vod_id: pg, vod_name: `${slow ? '慢源' : '快源'}第${pg}页` }], page: pg });
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: { invoke } },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const slow = { ...source, id: 'slow', url: 'https://slow.invalid/api.php/provide/vod/' };
  const previews: string[][] = [];
  const result = fetchAggregatedMacCmsCatalog([slow, source], 1, undefined, {
    onFirstItems: (items) => previews.push(items.map((item) => item.title)),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  assert.deepEqual(previews, [['快源第1页']]);
  assert.deepEqual((await result).items.map((item) => item.title),
    ['慢源第1页', '慢源第2页', '快源第1页', '快源第2页']);
  assert.equal(previews.length, 1);
  assert.equal(calls, 4);
});