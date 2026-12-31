import test from 'node:test';
import assert from 'node:assert/strict';
import type Hls from 'hls.js';
import type { FragmentLoaderContext, HlsConfig, LoaderCallbacks, LoaderConfiguration } from 'hls.js';
import { createVodPrefetch } from '../src/services/vodPrefetch';

type Context = FragmentLoaderContext;
type Callbacks = LoaderCallbacks<Context>;

function fixture(live = false) {
  const fragments = Array.from({ length: 4 }, (_, i) => ({
    sn: i + 10, type: 'main', level: 0, cc: 1, url: 'https://media.invalid/' + i + '.ts?k=a%2Bb',
  }));
  const player = { levels: [{ details: { fragments, live, startSN: 10 } }] };
  const prefetch = createVodPrefetch(() => player as unknown as Hls);
  const requests: { context: Context; callbacks: Callbacks; loader: MockLoader }[] = [];
  class MockLoader {
    stats = { loaded: 0 };
    stopped = false;
    load(context: Context, _options: LoaderConfiguration, callbacks: Callbacks) {
      requests.push({ context, callbacks, loader: this });
    }
    abort() { this.stopped = true; }
    destroy() { this.stopped = true; }
  }
  const events: string[] = [];
  const load = (i: number, rangeEnd = 0) => {
    const loader = new prefetch.FragmentLoader({ loader: MockLoader } as unknown as HlsConfig);
    const context = { frag: fragments[i], url: fragments[i].url, rangeEnd } as unknown as Context;
    loader.load(context, {} as LoaderConfiguration, {
      onSuccess: () => events.push('done' + i), onProgress: () => events.push('data' + i),
      onAbort: () => events.push('abort' + i), onError: err => events.push('error' + err.code),
      onTimeout: () => events.push('timeout' + i),
    });
    return loader;
  };
  return { load, events, requests, reset: prefetch.reset, onStall: prefetch.onStall, fragments };
}

test('任意点播源卡顿后最多预取两片，滑动复用，跳播或跨不连续点时不多取', () => {
  const { load, requests, reset, onStall, fragments } = fixture();
  load(0);
  onStall();
  load(1);
  assert.deepEqual(requests.map(r => r.context.frag.sn), [10,11,12,13]);
  load(2);
  assert.equal(requests.length, 4);
  reset();
  assert.equal(requests[3].loader.stopped, true);
  fragments[2].cc++;
  onStall();
  load(0);
  assert.equal(requests.length, 6);
  load(3);
  assert.equal(requests[5].loader.stopped, true);
});

test('直接命中第二片会释放前面跳过的预取任务', () => {
  const { load, requests, onStall } = fixture();
  onStall();
  load(0);
  load(2);
  assert.ok(requests[1].loader.stopped);
  assert.deepEqual(requests.map(r => r.context.frag.sn), [10,11,12,13]);
});

test('单码率点播只提前一段，复用在途下载并按顺序交付', async () => {
  const { load, events, requests } = fixture();
  load(0);
  assert.equal(requests.length, 2);
  const next = requests[1];
  load(1);
  assert.deepEqual(requests.map(r => r.context.frag.sn), [10, 11, 12]);
  assert.equal(next.context.url, 'https://media.invalid/1.ts?k=a%2Bb');
  next.callbacks.onSuccess({ url: next.context.url, data: new ArrayBuffer(1) }, next.loader.stats as Context['frag']['stats'], next.context, null);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(events, ['data1', 'done1']);
});

test('预取超时后只补当前分片，稳定两片才恢复预取，销毁时取消剩余请求', async () => {
  const { load, requests, reset, onStall } = fixture();
  load(0);
  const next = requests[1];
  next.callbacks.onTimeout(next.loader.stats as Context['frag']['stats'], next.context, null);
  onStall();
  load(1);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(requests.map(r => r.context.frag.sn), [10, 11, 11]);
  const complete = (r: typeof next) => r.callbacks.onSuccess({ url: r.context.url, data: new ArrayBuffer(1) },
    r.loader.stats as Context['frag']['stats'], r.context, null);
  complete(requests[2]);
  load(2);
  assert.equal(requests.length, 4);
  complete(requests[3]);
  load(1);
  assert.deepEqual(requests.slice(4).map(r => r.context.frag.sn), [11, 12]);
  reset();
  assert.equal(requests.at(-1)?.loader.stopped, true);
});

test('502 后立刻取消两片预取，HLS 重试同一片时不加压', () => {
  const { load, requests, onStall, events } = fixture();
  onStall();
  load(0);
  const [current, next, last] = requests;
  current.callbacks.onError({ code: 502, text: 'Bad Gateway' }, current.context, null, current.loader.stats as Context['frag']['stats']);
  assert.deepEqual(events, ['error502']);
  assert.ok(next.loader.stopped && last.loader.stopped);
  onStall();
  load(0);
  assert.deepEqual(requests.map(r => r.context.frag.sn), [10, 11, 12, 10]);
});

test('慢于播放的低速分片成功后不增加并发，连续两片正常后恢复预取', async t => {
  const { load, requests, fragments, onStall } = fixture();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const frag of fragments) Object.assign(frag, { duration: 5 });
  const finish = (i: number) => {
    const { callbacks, loader, context } = requests[i];
    loader.stats.loaded = 174 * 1024;
    callbacks.onSuccess({ url: context.url, data: new ArrayBuffer(1) },
      loader.stats as Context['frag']['stats'], context, null);
  };
  load(0);
  now = 17627;
  finish(0);
  onStall();
  load(1);
  assert.deepEqual(requests.map(r => r.context.frag.sn), [10, 11], '复用已发出的请求，不额外抢带宽');
  finish(1);
  await new Promise(resolve => setTimeout(resolve, 0));
  load(2);
  assert.equal(requests.length, 3);
  finish(2);
  load(1);
  assert.deepEqual(requests.slice(3).map(r => r.context.frag.sn), [11, 12]);
});

test('已经交给播放器的预取遇到 502 也只补原片，取消后不会重新下载', async () => {
  for (const cancel of [true, false]) {
    const { load, requests } = fixture();
    load(0);
    const loader = load(1);
    const [, hit, next] = requests;
    hit.callbacks.onError({ code: 502, text: 'Bad Gateway' }, hit.context, null, hit.loader.stats as Context['frag']['stats']);
    if (cancel) loader.abort();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(next.loader.stopped);
    assert.deepEqual(requests.map(r => r.context.frag.sn), cancel ? [10, 11, 12] : [10, 11, 12, 11]);
  }
});

test('直播、范围请求和最后一个分片不触发预取', () => {
  for (const [live, index, rangeEnd] of [[true, 0, 0], [false, 0, 64], [false, 3, 0]] as const) {
    const { load, requests } = fixture(live);
    load(index, rangeEnd);
    assert.equal(requests.length, 1);
  }
});
