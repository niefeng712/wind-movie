import type { AppView } from '../types/movie';

interface FooterProps {
  onNavigate: (view: AppView) => void;
}

export function Footer({ onNavigate }: FooterProps) {
  return (
    <footer className="mt-16 border-t border-hairline bg-canvas">
      <div className="mx-auto flex max-w-[1440px] flex-col items-start justify-between gap-4 px-5 py-8 text-xs text-ink-muted sm:flex-row sm:items-center sm:px-8">
        <div>
          <span className="font-display font-semibold text-ink">風的影视屋</span>
          <span className="mx-2 text-ink-subtle" aria-hidden="true">·</span>
          <span>wind-movie</span>
          <span className="mx-2 text-ink-subtle" aria-hidden="true">·</span>
          <span>按 <kbd className="font-mono text-ink">/</kbd> 或 <kbd className="font-mono text-ink">⌘K</kbd> 全局搜索</span>
        </div>
        <div className="flex flex-wrap items-center gap-5">
          <button
            type="button"
            onClick={() => onNavigate('discover')}
            className="cursor-pointer transition-colors hover:text-ink"
          >
            发现
          </button>
          <button
            type="button"
            onClick={() => onNavigate('catalog')}
            className="cursor-pointer transition-colors hover:text-ink"
          >
            片库
          </button>
          <button
            type="button"
            onClick={() => onNavigate('sources')}
            className="cursor-pointer transition-colors hover:text-ink"
          >
            源管理与备份
          </button>
        </div>
      </div>
    </footer>
  );
}
