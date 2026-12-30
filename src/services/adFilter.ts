/**
 * Generic HLS ad stripper for MacCMS / TVBox resource-site playlists.
 *
 * Those sites splice ads into the episode playlist as short segment runs, usually
 * fenced by #EXT-X-DISCONTINUITY. The playlist is rewritten before hls.js parses it.
 * Rule of thumb: when in doubt, keep the segment.
 */
import Hls, {
  type HlsConfig,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type LoaderContext,
} from 'hls.js';

export interface AdFilterResult {
  text: string;
  removedSegments: number;
  removedSeconds: number;
}

interface Segment {
  tags: string[];
  uri: string;
  url: string;
  duration: number;
  disc: boolean;
  cue: boolean;
  key: string;
  map: string;
}

const AD_PATH = /\/(adjump|ads?|adv|advert|guanggao)\//i;
const HEADER_TAG =
  /^#(EXTM3U|EXT-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|PLAYLIST-TYPE|ALLOW-CACHE|INDEPENDENT-SEGMENTS|START))\b/;
const MAX_AD_BLOCK_SECONDS = 90;
const MAX_REMOVED_RATIO = 0.3; // more than this means the guess is wrong

const isEncrypted = (key: string) => key !== '' && !key.includes('METHOD=NONE');

function parsePlaylist(text: string, baseUrl: string) {
  const header: string[] = [];
  const segments: Segment[] = [];
  let tags: string[] = [];
  let duration = 0;
  let disc = false;
  let cue = false;
  let key = '';
  let map = '';
  let sequence = 0;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === '#EXT-X-ENDLIST') continue;
    if (line.startsWith('#EXT-X-KEY:')) key = line;
    else if (line.startsWith('#EXT-X-MAP:')) map = line;
    else if (line === '#EXT-X-DISCONTINUITY') disc = true;
    else if (line.startsWith('#EXT-X-CUE-IN')) cue = false;
    else if (line.startsWith('#EXT-X-CUE')) cue = cue || /^#EXT-X-CUE-OUT(:|$)/.test(line);
    else if (HEADER_TAG.test(line)) {
      header.push(line);
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = Number(line.split(':')[1]) || 0;
    } else if (line.startsWith('#')) {
      if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8)) || 0;
      tags.push(line);
    } else {
      let url = line;
      try {
        url = new URL(line, baseUrl).href;
      } catch {
        // relative base: compare the raw URI instead
      }
      segments.push({ tags, uri: line, url, duration, disc, cue, key, map });
      tags = [];
      duration = 0;
      disc = false;
    }
  }
  return { header, segments, sequence };
}

function unwrapProxiedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (
      (parsed.pathname.endsWith('/media') || parsed.pathname.includes('/api/proxy/')) &&
      parsed.searchParams.has('url')
    ) {
      const inner = parsed.searchParams.get('url');
      if (inner && /^https?:\/\//i.test(inner)) {
        return inner;
      }
    }
  } catch {
    // Keep original URL if unparseable
  }
  return url;
}

function fileParts(rawUrl: string) {
  const url = unwrapProxiedUrl(rawUrl);
  const path = url.split(/[?#]/)[0];
  const cut = path.lastIndexOf('/') + 1;
  const stem = path.slice(cut).replace(/\.[a-z0-9]+$/i, '');
  const num = stem.match(/^(.*?)(\d+)$/);
  return {
    dir: path.slice(0, cut),
    stemLength: String(stem.length),
    prefix: num?.[1] ?? '',
    index: num ? Number(num[2]) : NaN,
  };
}

/** True when b is the file right after a in the same numbering series. */
function follows(a?: Segment, b?: Segment): boolean {
  if (!a || !b) return false;
  const x = fileParts(a.url);
  const y = fileParts(b.url);
  return x.prefix === y.prefix && y.index === x.index + 1;
}

/** The value covering most of the playtime, i.e. what the film itself looks like. */
function dominant(segments: Segment[], pick: (s: Segment) => string) {
  const weight = new Map<string, number>();
  let total = 0;
  for (const s of segments) {
    weight.set(pick(s), (weight.get(pick(s)) ?? 0) + s.duration);
    total += s.duration;
  }
  const [value, best] = [...weight].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
  return { value, share: total ? best / total : 0 };
}

export function filterPlaylist(text: string, baseUrl: string): AdFilterResult {
  const untouched = { text, removedSegments: 0, removedSeconds: 0 };
  // VOD media playlists only: never touch master, live or byte-range lists
  if (
    !text.includes('#EXT-X-ENDLIST') ||
    /#EXT-X-(STREAM-INF|BYTERANGE|I-FRAMES-ONLY)/.test(text)
  ) {
    return untouched;
  }

  const { header, segments, sequence } = parsePlaylist(text, baseUrl);
  const blocks: number[][] = [];
  segments.forEach((s, i) => {
    const prev = segments[i - 1];
    if (!prev || s.disc || isEncrypted(prev.key) !== isEncrypted(s.key)) blocks.push([]);
    blocks[blocks.length - 1].push(i);
  });

  const sumSeconds = (ids: number[]) => ids.reduce((sum, i) => sum + segments[i].duration, 0);
  const lengths = blocks.map(sumSeconds);
  const signatures = blocks.map((b) => b.map((i) => segments[i].url).join('|'));
  const dirs = dominant(segments, (s) => fileParts(s.url).dir);
  const names = dominant(segments, (s) => fileParts(s.url).stemLength);
  const crypto = dominant(segments, (s) => String(isEncrypted(s.key)));
  const isMiddle = (n: number) => n > 0 && n < blocks.length - 1;
  const shortMiddle = lengths.filter((len, n) => isMiddle(n) && len <= 40).length;

  const drop = new Set<number>();
  // 1. Explicit markers: CUE-OUT ranges and well-known ad folders
  segments.forEach((s, i) => {
    if (s.cue || AD_PATH.test(unwrapProxiedUrl(s.url))) drop.add(i);
  });

  // 2. Heuristics on whole discontinuity blocks
  blocks.forEach((block, n) => {
    const len = lengths[n];
    if (blocks.length < 2 || len > MAX_AD_BLOCK_SECONDS) return;
    const part = block.map((i) => segments[i]);
    const before = segments[block[0] - 1];
    const after = segments[block[block.length - 1] + 1];

    // identical files showing up twice can't be part of the film
    const repeated = len <= 60 && signatures.indexOf(signatures[n]) !== signatures.lastIndexOf(signatures[n]);
    // numbering runs on from a neighbour, so this is the film
    const continues = follows(before, part[0]) || follows(part[part.length - 1], after);
    const suspicious =
      follows(before, after) || // the film joins up around this block
      (dirs.share >= 0.7 && part.every((s) => fileParts(s.url).dir !== dirs.value)) ||
      (crypto.value === 'true' && crypto.share >= 0.7 && part.every((s) => !isEncrypted(s.key))) ||
      (len <= 60 && names.share >= 0.8 && part.every((s) => fileParts(s.url).stemLength !== names.value)) ||
      // short clip wedged between two long stretches (hash-named ads)
      (len <= 40 && shortMiddle <= 4 && isMiddle(n) && lengths[n - 1] >= 60 && lengths[n + 1] >= 60);

    if (repeated || (suspicious && !continues)) block.forEach((i) => drop.add(i));
  });

  const removedSeconds = sumSeconds([...drop]);
  const total = lengths.reduce((a, b) => a + b, 0);
  if (!drop.size || removedSeconds > total * MAX_REMOVED_RATIO) return untouched;

  const out = [...header];
  let lastKey = '';
  let lastMap = '';
  let gap = false;
  let shifted = false;
  let kept = 0;
  segments.forEach((s, i) => {
    if (drop.has(i)) {
      gap = true;
      shifted = true;
      return;
    }
    if (kept > 0 && (s.disc || gap)) out.push('#EXT-X-DISCONTINUITY');
    let key = s.key;
    // AES-128 without IV derives it from the sequence number, which shifts after
    // a removal, so pin the original one.
    if (shifted && key.includes('METHOD=AES-128') && !/[:,]IV=/.test(key)) {
      key += `,IV=0x${(sequence + i).toString(16).padStart(32, '0')}`;
    }
    if (key && key !== lastKey) out.push((lastKey = key));
    if (s.map && s.map !== lastMap) out.push((lastMap = s.map));
    out.push(...s.tags, s.uri);
    gap = false;
    kept += 1;
  });
  out.push('#EXT-X-ENDLIST');

  return { text: out.join('\n'), removedSegments: drop.size, removedSeconds };
}

/** hls.js playlist loader that filters ads before the playlist is parsed. */
export function createAdFilterLoader(
  onFiltered: (result: AdFilterResult) => void,
  onPlaylist?: (text: string) => void,
  filterAds = true
): HlsConfig['pLoader'] {
  const Base = Hls.DefaultConfig.loader;
  class AdFilterLoader extends Base {
    load(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>
    ) {
      super.load(context, config, {
        ...callbacks,
        onSuccess: (response, stats, ctx, networkDetails) => {
          if (typeof response.data === 'string') {
            let playlistText = response.data;
            try {
              if (filterAds) {
                const result = filterPlaylist(playlistText, response.url || ctx.url);
                if (result.removedSegments) {
                  playlistText = result.text;
                  onFiltered(result);
                }
              }
            } catch (err) {
              console.warn('[adFilter] kept original playlist', err);
            }
            response.data = playlistText;
            // Run before HLS parses the playlist and starts its first fragment.
            onPlaylist?.(playlistText);
          }
          callbacks.onSuccess(response, stats, ctx, networkDetails);
        },
      });
    }
  }
  return AdFilterLoader as unknown as HlsConfig['pLoader'];
}
