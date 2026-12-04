import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  loadState, saveState, getPlatform, STATUS_META,
  type AccountStatus, type PlatformId, type PoolState,
} from './pool-shared';

/** Shared pool state hook: loads once, persists every change. */
export function usePool(): [PoolState, (updater: (prev: PoolState) => PoolState) => void] {
  const [state, setState] = useState<PoolState>(() => loadState());
  const update = useCallback((updater: (prev: PoolState) => PoolState) => {
    setState((prev) => {
      const next = updater(prev);
      saveState(next);
      return next;
    });
  }, []);
  // Pick up changes made by other pages/components in the same tab.
  useEffect(() => {
    const onNav = () => setState(loadState());
    window.addEventListener('pool:navigate', onNav);
    return () => window.removeEventListener('pool:navigate', onNav);
  }, []);
  return [state, update];
}

export function StatusPill({ status }: { status: AccountStatus }) {
  const meta = STATUS_META[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${meta.pill}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
      {meta.label}
    </span>
  );
}

export function PlatformBadge({ platformId, showName = true }: { platformId: PlatformId; showName?: boolean }) {
  const p = getPlatform(platformId);
  return (
    <span className="inline-flex items-center gap-2">
      <span
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sm font-bold text-white"
        style={{ backgroundColor: p.brandColor, color: p.id === 'x' ? '#000' : '#fff' }}
        aria-hidden
      >
        {p.shortName.charAt(0)}
      </span>
      {showName && <span className="font-medium text-pool-text">{p.name}</span>}
    </span>
  );
}

export function PlatformDot({ platformId }: { platformId: PlatformId }) {
  const p = getPlatform(platformId);
  return <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: p.brandColor }} aria-hidden />;
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-2xl border border-pool-border bg-pool-surface ${className}`}>{children}</div>
  );
}

export function PageShell({
  title, subtitle, actions, children,
}: {
  title: string; subtitle?: string; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-pool-text">{title}</h1>
          {subtitle && <p className="mt-1 text-sm text-pool-muted">{subtitle}</p>}
        </div>
        {actions}
      </div>
      {children}
    </div>
  );
}

export const btnPrimary =
  'inline-flex items-center justify-center gap-2 rounded-xl bg-pool-accent px-4 py-2 text-sm font-semibold text-slate-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50';
export const btnGhost =
  'inline-flex items-center justify-center gap-2 rounded-xl border border-pool-border bg-pool-surface-2 px-3 py-1.5 text-xs font-medium text-pool-text transition hover:border-pool-accent/60 disabled:cursor-not-allowed disabled:opacity-50';
export const btnDanger =
  'inline-flex items-center justify-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 transition hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-50';
export const inputCls =
  'w-full rounded-xl border border-pool-border bg-pool-surface-2 px-3 py-2 text-sm text-pool-text placeholder:text-pool-muted/60 outline-none focus:border-pool-accent/70';
export const labelCls = 'mb-1 block text-xs font-medium uppercase tracking-wide text-pool-muted';
