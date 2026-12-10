"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import { groupForPicker, priceLabel, alsoOnText, catalogueCacheUsable, classifyCatalogue, LEGACY_NOTE, RETRY_FAILED_MS } from "../../catalogueAdapter.js";

// BOF Studio model picker, Magnific style: search, Your favourites (starred), Featured, then All
// models grouped by maker, with a detail pane for the hovered or selected model. The list comes
// from /api/bof/catalogue (server merges VidLab, WaveSpeed and Codex). If that call fails the
// studios keep using their old static list (see useModelCatalogue).

const ROUTES = [["all", "All routes"], ["vidlab", "VidLab"], ["wavespeed", "WaveSpeed"], ["fal", "fal.ai"], ["codex", "Codex"]];
const MODES = [["all", "Any"], ["text", "Text-to"], ["image", "Image-to"], ["reference", "Reference"], ["motion", "Motion"]];

// priceLabel and alsoOnText live in catalogueAdapter.js (pure, unit-tested).
export { priceLabel };

// One fetch per kind per page load. A good answer is kept; a failed or degraded one (VidLab's list
// never loaded) is kept only about 30 seconds, so the next time the picker opens it tries again.
// While it is failed or degraded the studios show their old built-in picker, with a small note.
const cache = {};
export function useModelCatalogue(kind) {
  const [state, setState] = useState(() => (catalogueCacheUsable(cache[kind]) ? cache[kind] : { status: "loading" }));
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    let timer = null;
    // While failed or degraded, look again about every 30 seconds (a handful of times).
    const arm = (entry) => {
      if (!live || entry.status === "ready" || attempt >= 5) return;
      timer = setTimeout(() => { if (live) setAttempt((n) => n + 1); }, Math.max(1000, RETRY_FAILED_MS - (Date.now() - entry.at) + 50));
    };
    if (catalogueCacheUsable(cache[kind])) {
      setState(cache[kind]);
      arm(cache[kind]);
    } else {
      const done = (next) => {
        cache[kind] = { ...next, at: Date.now() };
        if (live) setState(cache[kind]);
        arm(cache[kind]);
      };
      fetch(`/api/bof/catalogue?kind=${kind}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((data) => done(classifyCatalogue(data)))
        .catch(() => done({ status: "failed" }));
    }
    return () => { live = false; clearTimeout(timer); };
  }, [kind, attempt]);
  const setStars = useCallback((stars) => {
    setState((s) => {
      if (s.status !== "ready") return s;
      const next = { ...s, data: { ...s.data, stars } };
      cache[kind] = next;
      return next;
    });
  }, [kind]);
  return { ...state, setStars };
}

/** The small note shown above the old built-in picker when the live list could not be loaded. */
export function LegacyPickerNote({ status }) {
  if (status !== "degraded" && status !== "failed") return null;
  return <div className="text-[10px] text-amber-300/80 px-3 py-1.5">{LEGACY_NOTE}</div>;
}

function Star({ on, onClick }) {
  return (
    <button
      type="button"
      aria-label={on ? "Remove from favourites" : "Add to favourites"}
      aria-pressed={on}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      className={`shrink-0 p-1 rounded ${on ? "text-yellow-400" : "text-white/25 hover:text-white/70"}`}
    >
      <svg width="13" height="13" viewBox="0 0 24 24" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2">
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
      </svg>
    </button>
  );
}

function Row({ e, selected, starred, onPick, onHover, onStar }) {
  return (
    <div
      role="option"
      aria-selected={selected}
      onClick={() => onPick(e)}
      onMouseEnter={() => onHover(e)}
      className={`flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer border border-transparent hover:bg-white/5 ${selected ? "bg-white/5 border-white/5" : ""}`}
    >
      <span className="flex-1 min-w-0 text-xs font-bold text-white truncate">{e.label}</span>
      {e.status && e.status !== "operational" && <span className="text-[9px] uppercase text-amber-300/80 shrink-0" title={`VidLab reports this model as ${e.status}`}>{e.status}</span>}
      <span className="text-[10px] text-white/40 shrink-0">{priceLabel(e)}</span>
      <Star on={starred} onClick={() => onStar(e)} />
      {selected && <span className="text-cyan-400 text-xs shrink-0">✓</span>}
    </div>
  );
}

function Detail({ e }) {
  if (!e) return null;
  const inp = e.inputs || {};
  const takes = [
    inp.images ? `Up to ${inp.images} reference image${inp.images === 1 ? "" : "s"}` : null,
    inp.video ? "A video" : null,
    inp.audio ? "Audio" : null,
    inp.endImage ? "End frame" : null,
  ].filter(Boolean);
  const res = e.params?.resolution?.values;
  return (
    <div className="hidden md:flex flex-col gap-2 w-56 shrink-0 pl-3 border-l border-white/5 overflow-y-auto custom-scrollbar">
      <div className="text-sm font-black text-white">{e.label}</div>
      <div className="text-[11px] text-white/60 leading-snug">{e.description}</div>
      <div className="text-[11px] text-white/80">
        <span className="text-white/40">Price </span>{priceLabel(e) || "unknown"}{e.priceUnit === "per image" && e.priceFrom ? " per image" : ""}
        {(e.route === "wavespeed" || e.route === "fal") && <div className="text-[10px] text-white/40">Price checked before each run</div>}
      </div>
      {e.alsoOn?.length > 0 && (
        <div className="text-[10px] text-white/40">Also on {alsoOnText(e)}</div>
      )}
      {e.example?.kind === "video" ? (
        <video src={e.example.url} poster={e.example.poster || undefined} muted loop autoPlay playsInline className="rounded-lg w-full" />
      ) : e.example?.url ? (
        <img src={e.example.url} alt="" className="rounded-lg w-full object-cover" loading="lazy" />
      ) : null}
      <div className="flex flex-wrap gap-1">
        {(e.tags || []).map((t) => <span key={t} className="text-[10px] bg-white/5 rounded px-1.5 py-0.5 text-white/70">{t}</span>)}
      </div>
      <div className="text-[10px] uppercase text-white/40">Inputs</div>
      <div className="text-[11px] text-white/70">{["Prompt", ...takes].join(" · ")}</div>
      <div className="text-[10px] uppercase text-white/40">Output</div>
      <div className="text-[11px] text-white/70">{e.kind === "video" ? "Video" : "Image"}{res?.length ? ` · ${res[0]} – ${res[res.length - 1]}` : ""}</div>
    </div>
  );
}

/**
 * kind: "image" | "video". data: the /api/bof/catalogue answer. selectedModel: the studio's current
 * model id. onPick(entry): the studio turns the row into its own selection (see ImageStudio).
 */
export default function CatalogueModelPicker({ kind, data, setStars, selectedModel, onPick, onClose }) {
  const [search, setSearch] = useState("");
  const [route, setRoute] = useState("all");
  const [mode, setMode] = useState("all");
  const [open, setOpen] = useState({});
  const [hover, setHover] = useState(null);
  const stars = data.stars || [];
  const g = useMemo(
    () => groupForPicker({ entries: data.entries, favourites: data.favourites?.[kind] || [], stars, search, route, mode }),
    [data, kind, stars, search, route, mode],
  );
  const selectedKey = (selectedModel || "").split("#")[0];
  const selected = data.entries.find((e) => e.key === selectedKey || (e.legacyEndpoints || []).includes(selectedModel));
  const shown = hover || selected || g.favourites[0] || null;

  const toggleStar = async (e) => {
    const on = !stars.includes(e.key);
    setStars(on ? [...stars, e.key] : stars.filter((k) => k !== e.key));
    try {
      const r = await fetch("/api/bof/catalogue/star", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: e.key, starred: on }) });
      if (r.ok) setStars((await r.json()).stars);
    } catch { /* the optimistic star stays until the next reload */ }
  };
  const pick = (e) => { onPick(e); onClose(); };
  const rowProps = (e) => ({ e, selected: selected?.key === e.key, starred: stars.includes(e.key), onPick: pick, onHover: setHover, onStar: toggleStar });
  const chip = (cur, set, id, label) => (
    <button key={id} type="button" onClick={() => set(id)} className={`shrink-0 rounded-lg px-2 py-1 text-[10px] font-bold border ${cur === id ? "bg-primary/15 text-primary border-primary/30" : "bg-white/[0.02] text-white/50 border-white/[0.04] hover:text-white"}`}>{label}</button>
  );

  return (
    <div className="flex gap-3 h-full max-h-[60vh] min-h-[350px] overflow-hidden">
      <div className="flex-1 flex flex-col gap-2 min-w-0">
        <input
          type="text"
          placeholder="Search models"
          value={search}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => setSearch(e.target.value)}
          className="bg-white/5 border border-white/5 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-primary/50 shrink-0"
        />
        <div className="flex gap-1.5 overflow-x-auto custom-scrollbar shrink-0">
          {ROUTES.map(([id, label]) => chip(route, setRoute, id, label))}
          <span className="w-px bg-white/10 shrink-0" />
          {MODES.map(([id, label]) => chip(mode, setMode, id, label))}
        </div>
        <div role="listbox" className="flex flex-col gap-0.5 overflow-y-auto custom-scrollbar pr-1 pb-2 flex-1">
          {g.favourites.length > 0 && (
            <>
              <div className="text-[10px] font-bold uppercase text-white/40 px-1 pt-1">Your favourites</div>
              {g.favourites.map((e) => <Row key={`f-${e.key}`} {...rowProps(e)} />)}
            </>
          )}
          {g.featured.length > 0 && (
            <>
              <div className="text-[10px] font-bold uppercase text-white/40 px-1 pt-2">Featured</div>
              {g.featured.map((e) => <Row key={`t-${e.key}`} {...rowProps(e)} />)}
            </>
          )}
          <div className="text-[10px] font-bold uppercase text-white/40 px-1 pt-2">All models</div>
          {g.groups.length === 0 && <div className="text-xs text-white/30 text-center py-6">No models found</div>}
          {g.groups.map(({ maker, rows }) => {
            const isOpen = search.trim() ? true : !!open[maker];
            return (
              <div key={maker}>
                <button type="button" onClick={() => setOpen((o) => ({ ...o, [maker]: !o[maker] }))} className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg hover:bg-white/5 text-xs font-bold text-white">
                  <span>{maker}</span>
                  <span className="text-[10px] font-normal text-white/40">{rows.length} model{rows.length === 1 ? "" : "s"} {isOpen ? "▴" : "▾"}</span>
                </button>
                {isOpen && rows.map((e) => <Row key={e.key} {...rowProps(e)} />)}
              </div>
            );
          })}
        </div>
      </div>
      <Detail e={shown} />
    </div>
  );
}
