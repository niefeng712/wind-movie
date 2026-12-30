import test from 'node:test';
import assert from 'node:assert/strict';
import Hls, { type LoaderCallbacks, type LoaderConfiguration, type LoaderContext } from 'hls.js';
import { createAdFilterLoader } from '../src/services/adFilter';

test('playlist compatibility policy runs before HLS receives the first encrypted playlist, including when ad filtering is disabled', t => {
  const original = Hls.DefaultConfig.loader;
  const playlist = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:2,\npart.ts\n#EXT-X-ENDLIST';
  class FixtureLoader extends original {
    // The fixture never starts browser XHRs or timers to clean up.
    destroy() {}
    load(context: LoaderContext, _config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>) {
      callbacks.onSuccess({ url: context.url, data: playlist }, this.stats, context, null);
    }
  }
  Hls.DefaultConfig.loader = FixtureLoader;
  t.after(() => { Hls.DefaultConfig.loader = original; });
  for (const filterAds of [true, false]) {
    const order: string[] = [];
    const Loader = createAdFilterLoader(() => {}, text => {
      assert.equal(text, playlist);
      order.push('policy');
    }, filterAds)!;
    const loader = new Loader(Hls.DefaultConfig);
    loader.load({ url: 'https://playlist.invalid/test.m3u8' } as never, {} as never, {
      onSuccess: (response: { data: unknown }) => { assert.equal(response.data, playlist); order.push('HLS'); },
    } as never);
    assert.deepEqual(order, ['policy', 'HLS']);
    loader.destroy();
  }
});
