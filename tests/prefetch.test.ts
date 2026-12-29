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
      onAbort: () => events.push('abort' + i), onError: () => assert.fail(), onTimeout: () => assert.fail(),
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

test('预取失败由正常加载器接手，跳播取消旧预取，销毁播放器清理最后一段', async () => {
  const { load, requests, reset } = fixture();
  load(0);
  const next = requests[1];
  next.callbacks.onTimeout(next.loader.stats as Context['frag']['stats'], next.context, null);
  load(1);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(requests.map(r => r.context.frag.sn), [10, 11, 12, 11]);
  load(0);
  assert.equal(requests[2].loader.stopped, true);
  reset();
  assert.equal(requests.at(-1)?.loader.stopped, true);
});

test('直播、范围请求和最后一个分片不触发预取', () => {
  for (const [live, index, rangeEnd] of [[true, 0, 0], [false, 0, 64], [false, 3, 0]] as const) {
    const { load, requests } = fixture(live);
    load(index, rangeEnd);
    assert.equal(requests.length, 1);
  }
});
