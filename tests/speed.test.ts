import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpeedSampler, probeMediaSpeed, formatTransferSpeed, type SpeedReading } from '../src/services/sourceSpeed';

test('speed follows playlists and measures video bytes with a bounded Range', async () => {
  const calls: string[] = [];
  let cancelled = false;
  const fetcher = (async (url, options) => {
    calls.push(String(url));
    assert.equal(new Headers(options?.headers).get('Range'), calls.length === 3 ? 'bytes=0-262143' : null);
    if (calls.length === 1) return new Response('#EXTM3U\nsub/index.m3u8\n');
    if (calls.length === 2) return new Response('#EXTM3U\n#EXTINF:4,\nsegment.ts?key=x%2By\n');
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(300000).fill(0x47)); },
      cancel() { cancelled = true; },
    }));
  }) as typeof fetch;
  assert.ok(await probeMediaSpeed('https://media.invalid/main.m3u8', new AbortController().signal, fetcher) > 0);
  assert.deepEqual(calls, ['https://media.invalid/main.m3u8', 'https://media.invalid/sub/index.m3u8', 'https://media.invalid/sub/segment.ts?key=x%2By']);
  assert.ok(cancelled, 'Range ignored by server still cancels at the sample budget');
});

test('sampling starts at once, stays bounded and keeps running probes as sources arrive', async () => {
  const started: string[] = [];
  const finish = new Map<string, (speed: number) => void>();
  const readings = new Map<string, SpeedReading['state']>();
  const sampler = createSpeedSampler((id, reading) => readings.set(id, reading.state),
    url => new Promise(resolve => { started.push(url); finish.set(url, resolve); }), 2);
  const sample = (id: string, url = id) => ({ id, url, hls: true });
  sampler.add([sample('a')]);
  sampler.add([sample('a'), sample('b'), sample('c'), sample('mirror', 'a')]);
  assert.deepEqual(started, ['a', 'b']);
  assert.deepEqual([...readings.values()], ['measuring', 'measuring', 'measuring', 'measuring']);
  finish.get('a')!(1024);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.equal(readings.get('a'), 'ready');
  assert.equal(readings.get('mirror'), 'ready');
  sampler.stop();
  finish.get('b')!(1024);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readings.get('b'), 'measuring', 'a stopped sampler reports nothing more');
});

test('a sample the player cannot fetch directly is measured through its fallback', async () => {
  const calls: string[] = [];
  const readings: SpeedReading[] = [];
  const sampler = createSpeedSampler((_id, reading) => readings.push(reading), async url => {
    calls.push(url);
    if (url === 'direct') throw Error('blocked');
    return 2048;
  });
  sampler.add([{ id: 'a', url: 'direct', fallback: 'relay', hls: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['direct', 'relay']);
  assert.deepEqual(readings.map(r => r.state), ['measuring', 'ready']);
});

test('errors and cancellation do not become a speed reading', async () => {
  await assert.rejects(probeMediaSpeed('https://media.invalid/a.ts', new AbortController().signal,
    (async () => new Response('Bad Gateway', { status: 502 })) as typeof fetch));
  await assert.rejects(probeMediaSpeed('https://media.invalid/a.ts', new AbortController().signal,
    (async () => new Response('<html>denied</html>')) as typeof fetch));
  const abort = new AbortController(); abort.abort();
  await assert.rejects(probeMediaSpeed('https://media.invalid/a.ts', abort.signal,
    (async (_url, options) => { assert.ok(options?.signal?.aborted); throw Error('cancelled'); }) as typeof fetch));
  assert.equal(formatTransferSpeed(1024 * 1024), '1.0 MB/s');
  assert.equal(formatTransferSpeed(1536), '2 KB/s');
});
