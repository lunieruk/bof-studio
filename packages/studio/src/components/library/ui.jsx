"use client";

import React from 'react';

export const Btn = ({ children, onClick, tone = 'default', disabled, title, className = '' }) => {
  const tones = {
    default: 'bg-white/5 hover:bg-white/10 border-white/10 text-white/80',
    primary: 'bg-[#22d3ee] hover:bg-[#67e8f9] border-transparent text-black font-semibold',
    danger: 'bg-red-500/10 hover:bg-red-500/20 border-red-500/30 text-red-300',
  };
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`px-3 py-1.5 rounded-lg border text-xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${tones[tone]} ${className}`}
    >
      {children}
    </button>
  );
};

export const Spinner = ({ label = 'Loading...' }) => (
  <div className="p-8 text-center text-white/40 text-sm animate-pulse">{label}</div>
);

export const Empty = ({ title, hint }) => (
  <div className="p-10 text-center">
    <div className="text-white/60 text-sm">{title}</div>
    {hint && <div className="text-white/30 text-xs mt-1">{hint}</div>}
  </div>
);

export const ErrorBox = ({ error, onRetry }) => (
  <div className="m-4 p-4 rounded-xl border border-red-500/30 bg-red-500/5 text-sm text-red-300 flex items-center gap-3">
    <span className="flex-1">{error?.message || String(error)}</span>
    {onRetry && <Btn onClick={onRetry}>Retry</Btn>}
  </div>
);

export const Thumb = ({ src, alt, onClick, selected, aspect = 'aspect-[3/4]', children }) => (
  <button
    type="button"
    onClick={onClick}
    className={`group relative block w-full ${aspect} rounded-xl overflow-hidden bg-white/[0.03] border transition-all ${
      selected ? 'border-[#22d3ee]' : 'border-white/10 hover:border-white/30'
    }`}
  >
    <img src={src} alt={alt || ''} loading="lazy" decoding="async" className="w-full h-full object-cover" />
    {children}
  </button>
);

export const Pill = ({ children, tone = 'none' }) => {
  const tones = {
    good: 'bg-emerald-500/15 text-emerald-300',
    bad: 'bg-red-500/15 text-red-300',
    warn: 'bg-amber-500/15 text-amber-300',
    none: 'bg-white/5 text-white/50',
  };
  return <span className={`px-2 py-0.5 rounded-full text-[10px] ${tones[tone]}`}>{children}</span>;
};

/** Run an async loader on mount / when deps change. Returns {data, error, loading, reload}. */
export function useLoad(loader, deps, enabled = true) {
  // Latch: once enabled, stay enabled so hiding the tab never cancels an in-flight load.
  const armedRef = React.useRef(false);
  if (enabled) armedRef.current = true;
  const armed = armedRef.current;
  const [state, setState] = React.useState({ data: null, error: null, loading: enabled });
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!armed) return undefined;
    let live = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    loader().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (error) => live && setState({ data: null, error, loading: false }),
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, armed]);
  return { ...state, reload: () => setTick((t) => t + 1) };
}
