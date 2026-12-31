import { useState } from 'react';
import { Search } from 'lucide-react';
import type { AppView } from '../types/movie';

interface NavbarProps {
  activeView: AppView;
  onNavigate: (view: AppView) => void;
  onOpenSearch: (term: string) => void;
}

const NAV_ITEMS: { id: AppView; label: string }[] = [
  { id: 'discover', label: '首页' },
  { id: 'catalog', label: '片库' },
  { id: 'bookmarks', label: '追剧' },
  { id: 'history', label: '历史' },
  { id: 'sources', label: '源管理' },
];

export function Navbar({ activeView, onNavigate, onOpenSearch }: NavbarProps) {
  const [query, setQuery] = useState('');

  return (
    <header className="sticky top-0 z-40 border-b border-hairline bg-canvas/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-3 px-4 @[480px]:gap-5 @[480px]:px-5 @[768px]:px-8">
        {/* Zone 1: Single wordmark */}
        <button
          type="button"
          onClick={() => onNavigate('discover')}
          className="cursor-pointer whitespace-nowrap shrink-0 font-display text-lg font-bold tracking-tight text-ink transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          風的影视屋
        </button>

        {/* Zone 2: 5 single-line nav links */}
        <nav
          aria-label="主导航"
          className="hidden items-center gap-7 @[768px]:flex"
        >
          {NAV_ITEMS.map((item) => {
            const isActive =
              activeView === item.id ||
              (activeView === 'player' && item.id === 'discover');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                className={`relative cursor-pointer whitespace-nowrap shrink-0 py-1 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  isActive
                    ? 'text-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {item.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 -bottom-[19px] h-[2px] bg-accent"
                  />
                )}
              </button>
            );
          })}
        </nav>

        <form
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            onOpenSearch(query.trim());
            setQuery('');
          }}
          className="flex min-w-0 max-w-xs flex-1 items-center rounded-lg border border-hairline bg-surface focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20"
        >
          <input
            type="search"
            enterKeyHint="search"
            aria-label="搜索影片"
            placeholder="搜索片名"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-9 min-w-0 flex-1 bg-transparent px-3 text-sm text-ink placeholder:text-ink-subtle focus:outline-none"
          />
          <button
            type="submit"
            aria-label="搜索"
            className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-r-lg bg-accent px-3 text-xs font-semibold text-accent-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-accent"
          >
            <Search className="size-4" aria-hidden="true" />
            <span className="hidden @[420px]:inline">搜索</span>
          </button>
        </form>
      </div>

      {/* Compact mobile nav row */}
      <nav
        aria-label="移动端导航"
        className="flex items-center gap-5 overflow-x-auto border-t border-hairline px-5 py-2 @[768px]:hidden"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              className={`cursor-pointer whitespace-nowrap shrink-0 py-1 text-xs font-medium transition-colors ${
                isActive ? 'text-accent' : 'text-ink-muted'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
