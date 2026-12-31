import type { FragmentLoaderContext, HlsConfig, Loader, LoaderCallbacks, LoaderConfiguration } from 'hls.js';
import type Hls from 'hls.js';

type Context = FragmentLoaderContext;
type Callbacks = LoaderCallbacks<Context>;
type Download = {
  context: Context;
  loader: Loader<Context>;
  result: Promise<Parameters<Callbacks['onSuccess']> | null>;
};

// Start one segment ahead. On slow VOD, allow one extra in-flight segment.
// The player still handles decryption, demuxing, retries and buffering in order.
export function createVodPrefetch(player: () => Hls | null) {
  const pending = new Map<Context['frag'], Download>();
  let boost = 0;
  let recovery = 0;
  function onStall() { if (!recovery) boost = 6; }

  function reset() {
    const discarded = [...pending.values()];
    pending.clear();
    boost = 0;
    for (const job of discarded) job.loader.destroy();
  }

  // A slow but working connection can benefit from lookahead. After a failure
  // reserve bandwidth for HLS retries until two main fragments have completed.
  function backOff() {
    recovery = 2;
    reset();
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
      const job = pending.get(context.frag);
      const hit = main && job && job.context.url === context.url && !context.part &&
        !context.rangeEnd && !context.rangeStart && !context.resetIV ? job : undefined;
      const started = performance.now();
      const success: Callbacks['onSuccess'] = (...args) => {
        if (main && !this.cancelled) {
          const { loaded, loading } = args[1];
          const waited = performance.now() - started;
          // A claimed prefetch can have spent most of its time in flight
          // before load(). Don't double the lookahead on a trickling link.
          const elapsed = Math.max(waited, loading ? loading.end - loading.start : 0);
          if (elapsed > Math.max(6000, context.frag.duration * 1000) &&
              loaded > 0 && loaded * 1000 < 100 * 1024 * elapsed) {
            boost = 0;
            recovery = 2; // reuse already requested fragments; pause new speculative work
          } else if (recovery) recovery--;
          else if (waited > Math.max(800, context.frag.duration * 650)) onStall();
        }
        callbacks.onSuccess(...args);
      };
      const loadCurrent = () => this.normal.load(context, options, {
        ...callbacks, onSuccess: success,
        onError: (...args) => {
          if (main && !this.cancelled) backOff();
          callbacks.onError(...args);
        },
        onTimeout: (...args) => {
          if (main && !this.cancelled) backOff();
          callbacks.onTimeout(...args);
        },
      });
      if (hit) {
        this.claimed = hit;
        pending.delete(context.frag);
        // If the player skipped straight to the second job, discard the older one.
        for (const [frag, other] of pending) {
          if (frag !== nextContext(context)?.frag) {
            pending.delete(frag);
            other.loader.destroy();
          }
        }
        this.cancelWait = () => callbacks.onAbort?.(this.stats, context, null);
        void hit.result.then(result => {
          if (this.cancelled) return;
          this.cancelWait = undefined;
          if (!result) {
            backOff();
            loadCurrent();
            return;
          }
          const [response, stats, , network] = result;
          Object.assign(this.stats, stats);
          callbacks.onProgress?.(this.stats, context, response.data as ArrayBuffer, network);
          success(response, this.stats, context, network);
        });
      } else {
        if (main && pending.size) reset();
        loadCurrent();
      }

      if (!main || this.cancelled || recovery) return;
      const depth = boost > 0 ? 2 : 1;
      if (boost > 0) boost--;
      let previous = context;
      for (let i = 0; i < depth; i++) {
        const next = nextContext(previous);
        if (!next || next.url === context.url) break;
        if (!pending.has(next.frag)) this.prefetch(next, options);
        previous = next;
      }
    }

    private prefetch(next: Context, options: LoaderConfiguration) {
      const loader = new this.config.loader(this.config) as Loader<Context>;
      const result = new Promise<Parameters<Callbacks['onSuccess']> | null>(resolve => {
        const fail = () => {
          resolve(null);
          if (pending.get(next.frag)?.loader === loader) backOff();
        };
        loader.load(next, { ...options }, {
          onSuccess: (...args) => resolve(args), onError: fail, onTimeout: fail, onAbort: () => resolve(null),
        });
      }).catch(() => null);
      pending.set(next.frag, { context: next, loader, result });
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

  return { FragmentLoader, reset, onStall };
}
