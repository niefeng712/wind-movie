import { useEffect, useState } from 'react';
import { Bookmark, BookmarkCheck, Info, Play } from 'lucide-react';
import { HERO_BANNER_IMAGE } from '../data/catalog';
import type { MediaItem } from '../types/movie';

interface HeroShowcaseProps {
  featuredItems: MediaItem[];
  activeIndex: number;
  onSelectIndex: (index: number) => void;
  onPlay: (item: MediaItem) => void;
  onOpenDetail: (item: MediaItem) => void;
  isBookmarked: (mediaId: string) => boolean;
  onToggleBookmark: (item: MediaItem) => void;
}

export function HeroShowcase({
  featuredItems,
  activeIndex,
  onSelectIndex,
  onPlay,
  onOpenDetail,
  isBookmarked,
  onToggleBookmark,
}: HeroShowcaseProps) {
  const [heroImgError, setHeroImgError] = useState(false);
  const current = featuredItems[activeIndex] || featuredItems[0];
  const backdrop = current?.backdropUrl || HERO_BANNER_IMAGE;

  useEffect(() => {
    setHeroImgError(false);
  }, [current?.id, backdrop]);

  if (!current) return null;

  const bookmarked = isBookmarked(current.id);

  return (
    <section className="relative overflow-hidden border-b border-hairline bg-[#08090c]">
      <div className="relative min-h-[460px] w-full sm:min-h-[520px] lg:min-h-[560px]">
        {!heroImgError ? (
          <img
            src={backdrop}
            alt={current.title}
            referrerPolicy="no-referrer"
            onError={() => setHeroImgError(true)}
            className="absolute inset-0 h-full w-full object-cover object-center transition-opacity duration-500"
          />
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-slate-900 via-zinc-950 to-black" />
        )}

        {/* Measured contrast scrim */}
        <div className="absolute inset-0 bg-gradient-to-r from-[#08090c]/95 via-[#08090c]/70 to-[#08090c]/20" />
        <div className="absolute inset-0 bg-gradient-to-t from-[#08090c] via-transparent to-[#08090c]/40" />

        <div className="relative mx-auto flex min-h-[460px] max-w-[1440px] flex-col justify-end px-5 pb-12 pt-16 sm:min-h-[520px] sm:px-8 lg:min-h-[560px] lg:pb-14">
          <div className="max-w-2xl">
            <p className="mb-3 text-xs font-medium text-amber-300/90 tabular-nums">
              {current.category}
              {current.year > 0 && (
                <>
                  <span className="mx-2 text-white/35" aria-hidden="true">·</span>
                  {current.year}
                </>
              )}
              <span className="mx-2 text-white/35" aria-hidden="true">·</span>
              {current.region}
              {current.rating > 0 ? (
                <>
                  <span className="mx-2 text-white/35" aria-hidden="true">·</span>
                  {current.rating.toFixed(1)} 分
                </>
              ) : (
                current.remarks && (
                  <>
                    <span className="mx-2 text-white/35" aria-hidden="true">·</span>
                    {current.remarks}
                  </>
                )
              )}
            </p>

            <h1 className="text-balance font-display text-4xl font-bold tracking-tight text-white sm:text-5xl lg:text-6xl">
              {current.title}
            </h1>

            <p className="mt-4 max-w-xl text-sm leading-relaxed text-slate-200/90 sm:text-base line-clamp-3">
              {current.synopsis}
            </p>

            <div className="mt-7 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onPlay(current)}
                className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-[#f5b742] px-6 py-3 text-sm font-semibold text-[#0a0b0e] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                <span>立即播放</span>
              </button>

              <button
                type="button"
                onClick={() => onToggleBookmark(current)}
                className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap shrink-0 rounded-lg border border-white/20 bg-white/10 px-5 py-3 text-sm font-medium text-white backdrop-blur-sm transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                {bookmarked ? (
                  <>
                    <BookmarkCheck className="h-4 w-4 text-[#f5b742]" aria-hidden="true" />
                    <span>已在追剧</span>
                  </>
                ) : (
                  <>
                    <Bookmark className="h-4 w-4" aria-hidden="true" />
                    <span>加入追剧</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => onOpenDetail(current)}
                className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap shrink-0 rounded-lg px-4 py-3 text-sm font-medium text-white/80 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Info className="h-4 w-4" aria-hidden="true" />
                <span>影片详情</span>
              </button>
            </div>
          </div>

          {/* Featured title switcher */}
          <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-white/10 pt-5">
            {featuredItems.map((item, idx) => {
              const active = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectIndex(idx)}
                  className={`cursor-pointer whitespace-nowrap text-left text-xs transition-colors focus-visible:outline-none ${
                    active
                      ? 'font-semibold text-[#f5b742]'
                      : 'text-white/60 hover:text-white'
                  }`}
                >
                  <span className="mr-1.5 font-mono tabular-nums">
                    0{idx + 1}
                  </span>
                  {item.title}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
