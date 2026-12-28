import type { FragmentLoaderContext, HlsConfig, Loader, LoaderCallbacks, LoaderConfiguration } from 'hls.js';
import type Hls from 'hls.js';

type Context = FragmentLoaderContext;
type Callbacks = LoaderCallbacks<Context>;
type Download = {
  context: Context;
  loader: Loader<Context>;
  result: Promise<Parameters<Callbacks['onSuccess']> | null>;
};

// Per player, keep at most one adjacent segment. The player still handles decryption,
// demuxing, retries and buffering in its original order.
export function createVodPrefetch(player: () => Hls | null) {
  let pending: Download | undefined;

  function reset() {
    pending?.loader.destroy();
    pending = undefined;
  }

  function nextContext(context: Context): Context | undefined {
    const { frag } = context;
    const hls = player();
    if (!hls || hls.levels.length !== 1 || frag.type !== 'main' || typeof frag.sn !== 'number' ||
        context.part || context.rangeStart || context.rangeEnd || context.resetIV || frag.bitrateTest) return;
    const details = hls.levels[frag.level]?.details;
    if (!details || details.live) return;
    const next = details.fragments[frag.sn - details.startSN + 1];
    if (!next || next.sn !== frag.sn + 1 || next.gap || next.byteRangeEndOffset !== undefined ||
        next.cc !== frag.cc || !next.url || next.url === context.url) return;
    return { ...context, frag: next, url: next.url, headers: {} };
  }

  class FragmentLoader implements Loader<Context> {
    context: Context | null = null;
    private normal: Loader<Context>;
    private claimed?: Download;
    private cancelled = false;
    private cancelWait?: () => void;
    readonly stats: Loader<Context>['stats'];

    constructor(private config: HlsConfig) {
      this.normal = new config.loader(config) as Loader<Context>;
      this.stats = this.normal.stats;
    }

    load(context: Context, options: LoaderConfiguration, callbacks: Callbacks) {
      this.context = context;
      const main = context.frag.type === 'main';
      const hit = main && pending && pending.context.frag === context.frag &&
        pending.context.url === context.url && !context.part && !context.rangeEnd && !context.rangeStart &&
        !context.resetIV ? pending : undefined;
      if (hit) {
        this.claimed = hit;
        pending = undefined;
        this.cancelWait = () => callbacks.onAbort?.(this.stats, context, null);
        void hit.result.then(result => {
          if (this.cancelled) return;
          this.cancelWait = undefined;
          if (!result) {
            this.normal.load(context, options, callbacks);
            return;
          }
          const [response, stats, , network] = result;
          Object.assign(this.stats, stats);
          callbacks.onProgress?.(this.stats, context, response.data as ArrayBuffer, network);
          callbacks.onSuccess(response, this.stats, context, network);
        });
      } else {
        if (main) reset();
        this.normal.load(context, options, callbacks);
      }

      const next = nextContext(context);
      if (!next || this.cancelled) return;
      const loader = new this.config.loader(this.config) as Loader<Context>;
      const result = new Promise<Parameters<Callbacks['onSuccess']> | null>(resolve => {
        const fail = () => resolve(null);
        loader.load(next, { ...options }, {
          onSuccess: (...args) => resolve(args), onError: fail, onTimeout: fail, onAbort: fail,
        });
      }).catch(() => null);
      pending = { context: next, loader, result };
    }

    abort() {
      if (this.cancelled) return;
      this.cancelled = true;
      if (this.context?.frag.type === 'main') reset();
      if (this.cancelWait) {
        this.stats.aborted = true;
        this.claimed?.loader.abort();
        this.cancelWait();
      } else {
        this.normal.abort();
      }
    }

    destroy() {
      this.cancelled = true;
      this.claimed?.loader.destroy();
      this.normal.destroy();
    }
  }

  return { FragmentLoader, reset };
}
