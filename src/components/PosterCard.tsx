import { useEffect, useState } from 'react';
import { Film, Play } from 'lucide-react';
import type { MediaItem } from '../types/movie';

interface PosterCardProps {
  item: MediaItem;
  progressPercent?: number;
  subtitleMeta?: string;
  onPlay: (item: MediaItem) => void;
  onOpenDetail: (item: MediaItem) => void;
}

export function PosterCard({
  item,
  progressPercent,
  subtitleMeta,
  onPlay,
  onOpenDetail,
}: PosterCardProps) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    const retry = () => setImgFailed(false);
    retry();
    window.addEventListener('wind-network-refresh', retry);
    return () => window.removeEventListener('wind-network-refresh', retry);
  }, [item.posterUrl]);
  const showImage = Boolean(item.posterUrl) && !imgFailed;

  return (
    <article className="group flex flex-col">
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpenDetail(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpenDetail(item);
          }
        }}
        className="relative aspect-[3/4] w-full cursor-pointer overflow-hidden rounded-xl border border-hairline bg-surface transition-transform duration-200 ease-out group-hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        {showImage ? (
          <img
            src={item.posterUrl}
            alt={item.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.04]"
          />
        ) : (
          <div
            className={`flex h-full w-full flex-col justify-between bg-gradient-to-br ${
              item.accentTone || 'from-slate-800 via-zinc-900 to-neutral-950'
            } p-5 text-white`}
          >
            <div className="flex items-center justify-between text-xs text-white/60 tabular-nums">
              <span>{item.category}</span>
              <span>{item.year}</span>
            </div>
            <div>
              <Film className="mb-3 h-5 w-5 text-amber-400/80" aria-hidden="true" />
              <p className="font-display text-lg font-semibold leading-snug tracking-tight text-white">
                {item.title}
              </p>
              {item.subtitle && (
                <p className="mt-1 truncate text-xs text-white/60">{item.subtitle}</p>
              )}
            </div>
          </div>
        )}

        {/* Scrim & quick play trigger */}
        <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent opacity-80 transition-opacity duration-200 group-hover:opacity-100" />

        <div className="absolute right-3 bottom-3 left-3 flex items-end justify-between gap-2">
          <span className="truncate text-xs font-medium text-white/90 tabular-nums">
            {item.rating > 0 ? `${item.rating.toFixed(1)} 分` : item.remarks || item.category}
          </span>
          <button
            type="button"
            aria-label={`播放 ${item.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onPlay(item);
            }}
            className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-accent-ink opacity-90 shadow-sm transition-transform duration-150 hover:scale-105 group-hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Play className="ml-0.5 h-4 w-4 fill-current" aria-hidden="true" />
          </button>
        </div>

        {typeof progressPercent === 'number' && progressPercent > 0 && (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-white/20">
            <div
              className="h-full bg-accent transition-[width]"
              style={{ width: `${Math.min(100, Math.max(2, progressPercent))}%` }}
            />
          </div>
        )}
      </div>

      {/* Unboxed clean metadata */}
      <div className="mt-3 flex flex-col gap-1">
        <button
          type="button"
          onClick={() => onOpenDetail(item)}
          className="cursor-pointer truncate text-left text-sm font-semibold text-ink transition-colors hover:text-accent focus-visible:outline-none"
        >
          {item.title}
        </button>
        <p className="truncate text-xs text-ink-muted tabular-nums">
          {subtitleMeta || `${item.year} · ${item.region} · ${item.category}`}
        </p>
      </div>
    </article>
  );
}
