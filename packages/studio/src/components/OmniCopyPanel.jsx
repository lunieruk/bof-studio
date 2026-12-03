"use client";

import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { uploadFile } from "../muapi.js";
import { fetchPersonas, fetchPersonaRefs, groupPersonas, personaRefImageUrl, uploadClip } from "../library.js";
import {
  OMNI_CLIP_MIN_SECONDS, OMNI_CLIP_MAX_SECONDS, OMNI_RESOLUTIONS, MAX_OMNI_PICTURES, MAX_ELEMENT_IMAGES,
  clipFileProblem, clipLengthProblem, elementNameFor, defaultElementDescription, pickElementRefs,
  numberPictures, placeOmniPicture, removeOmniPicture, omniProblem, renamePersonaMention,
} from "../libraryAttach.js";
import RoomPicker from "./library/RoomPicker.jsx";

// The three slots of the Kling 3.0 Omni "copy a clip" model: Source clip, Persona, Pictures.
// State lives in VideoStudio (so Generate and "Use in Studio" can reach it); this file is the view.

function readClipSeconds(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    const done = (n) => { URL.revokeObjectURL(url); resolve(n); };
    v.preload = "metadata";
    v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? v.duration : null);
    v.onerror = () => done(null);
    v.src = url;
  });
}

const slotBox = "rounded-xl border border-white/10 bg-white/[0.03] p-3 flex flex-col gap-2 min-w-0";
const slotTitle = "text-[11px] font-bold uppercase tracking-wide text-[#22d3ee]";
const smallBtn = "rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-white/80 hover:border-[#22d3ee]/60 disabled:opacity-40";

function Badge({ children }) {
  return <span className="absolute left-1 top-1 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold text-[#22d3ee]">{children}</span>;
}

export default function OmniCopyPanel({
  apiKey, omni, setOmni, notice, setNotice, disabled = false, prompt = "", setPrompt,
  pictureBusy = false, setPictureBusy, track = (fn) => fn(), clipProgress = null, setClipProgress,
  needsConfirm = false, sendAnyway = false, setSendAnyway,
}) {
  const clipInput = useRef(null);
  const productInput = useRef(null);
  const extraInput = useRef(null);
  const [personas, setPersonas] = useState([]);
  const [loadingPersona, setLoadingPersona] = useState(false);
  const [clipError, setClipError] = useState("");

  useEffect(() => {
    let live = true;
    fetchPersonas().then((list) => { if (live) setPersonas(groupPersonas(list).active); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const numbered = numberPictures(omni.pictures);
  const product = numbered.find((p) => p.role === "product");
  const room = numbered.find((p) => p.role === "room");
  const extras = numbered.filter((p) => p.role === "image");
  const element = omni.element;
  const personaId = element?.personaId || ""; // follows the element, so a template's persona shows in the dropdown too
  const problem = omniProblem(omni, prompt);

  const patch = (next) => setOmni((cur) => ({ ...cur, ...next }));
  // Late async results must never overwrite newer inputs: each load remembers the epoch (changed by a template
  // attach) and its own ticket (changed by a newer pick of the same slot), and only applies if both still match.
  const omniRef = useRef(omni);
  omniRef.current = omni;
  const tickets = useRef({ clip: 0, persona: 0 });
  const begin = (slot) => ({ epoch: omniRef.current?.epoch, t: ++tickets.current[slot], slot });
  const stillCurrent = (tk) => tk.t === tickets.current[tk.slot] && omniRef.current?.epoch === tk.epoch;
  const patchIf = (tk, next) => setOmni((cur) => (tk.t === tickets.current[tk.slot] && cur?.epoch === tk.epoch ? { ...cur, ...next } : cur));

  // ── Source clip ──
  const chooseClip = (file) => track(() => chooseClipInner(file));
  const chooseClipInner = async (file) => {
    setClipError("");
    const tk = begin("clip");
    const bad = clipFileProblem(file);
    if (bad) { setClipError(bad); return; }
    const seconds = await readClipSeconds(file);
    const tooLong = clipLengthProblem(seconds);
    if (tooLong) { setClipError(tooLong); return; }
    setClipProgress?.(0);
    try {
      const res = await uploadClip(file, { onProgress: (v) => setClipProgress?.(v) });
      if (!stillCurrent(tk)) return;
      const late = clipLengthProblem(res.seconds);
      if (late) { setClipError(late); return; }
      patchIf(tk, { clip: { src: res.clip, seconds: res.seconds ?? seconds, name: file.name, from: "upload" } });
      setNotice("");
    } catch (e) {
      setClipError(e?.message || "Could not upload the clip.");
    } finally {
      setClipProgress?.(null);
    }
  };

  // ── Persona ──
  const choosePersona = (id) => track(() => choosePersonaInner(id));
  const choosePersonaInner = async (id) => {
    const tk = begin("persona");
    if (!id) { patch({ element: null }); return; }
    setLoadingPersona(true);
    try {
      const data = await fetchPersonaRefs(id);
      if (!stillCurrent(tk)) return;
      const refs = pickElementRefs(data?.refs);
      if (!refs.length) { toast.error("That persona has no reference pictures yet."); return; }
      const name = elementNameFor(id);
      if (!name) { toast.error("That persona's id cannot be used as a name in the prompt."); return; }
      const display = data?.persona?.name || personas.find((p) => p.id === id)?.name || id;
      // The prompt calls her @<element name>: when the persona changes, follow the name so the prompt still points at her.
      const oldName = omni.element?.name;
      if (oldName && oldName !== name && setPrompt) {
        const renamed = renamePersonaMention(prompt, oldName, name);
        if (renamed.changed) {
          setPrompt(renamed.prompt);
          toast(`Changed @${oldName} to @${name} in your prompt.`);
        }
      }
      patchIf(tk, {
        element: {
          name,
          description: defaultElementDescription(display),
          personaId: id,
          images: refs.map((r) => ({ src: personaRefImageUrl(id, r.id), label: r.label || r.id })),
        },
      });
      setNotice("");
    } catch (e) {
      toast.error(e?.message || "Could not load that persona.");
    } finally {
      setLoadingPersona(false);
    }
  };

  // ── Pictures ──
  const addPicture = (pic) => {
    let overflow = false;
    setOmni((cur) => {
      const placed = placeOmniPicture(cur.pictures, pic, MAX_OMNI_PICTURES);
      overflow = placed.overflow;
      return placed.overflow ? cur : { ...cur, pictures: placed.pictures };
    });
    if (overflow) toast.error(`Kling Omni holds ${MAX_OMNI_PICTURES} pictures.`);
  };
  const uploadPicture = (file, role) => track(() => uploadPictureInner(file, role));
  const uploadPictureInner = async (file, role) => {
    if (!file) return;
    setPictureBusy?.(true);
    try {
      const url = await uploadFile(apiKey, file);
      addPicture({ role, src: url, name: file.name });
    } catch (e) {
      toast.error(e?.message || "Could not upload that picture.");
    } finally {
      setPictureBusy?.(false);
    }
  };
  const removeAt = (src) => {
    let shifted = false;
    setOmni((cur) => {
      const at = cur.pictures.findIndex((p) => p.src === src);
      const res = removeOmniPicture(cur.pictures, at);
      shifted = res.shifted;
      return { ...cur, pictures: res.pictures };
    });
    if (shifted) toast("Picture numbers moved up. Check the @image_N in your prompt.");
  };

  const renderThumb = ({ p, onRemove, wide }) => (
    <div className={`relative ${wide ? "h-24 w-24" : "h-20 w-16"} shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/40`}>
      <img src={p.src} alt={p.name || ""} className="h-full w-full object-cover" />
      <Badge>{p.label}</Badge>
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={`Remove ${p.label}`}
          className="absolute right-1 top-1 rounded bg-black/75 px-1.5 text-xs text-white/80 hover:text-white">x</button>
      )}
    </div>
  );

  return (
    <div className="mx-3 mb-2 rounded-2xl border border-[#22d3ee]/25 bg-[#22d3ee]/[0.04] p-3" data-testid="omni-panel">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <div className="text-sm font-semibold text-white">Copy a clip</div>
        <div className="text-[11px] text-white/50">Her face and body, your product and room, the motion of the source clip.</div>
      </div>

      {notice && (
        <div className="mb-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200" role="status">{notice}</div>
      )}

      <div className="grid gap-3 md:grid-cols-3">
        {/* 1. Source clip */}
        <div className={slotBox}>
          <div className={slotTitle}>1. Source clip</div>
          {omni.clip ? (
            <>
              <video key={omni.clip.src} src={omni.clip.src} muted loop playsInline controls preload="metadata"
                className="aspect-[9/16] max-h-56 w-full rounded-lg bg-black object-contain" />
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-white/60">
                <span className="truncate">{omni.clip.name}</span>
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-white/80">
                  {typeof omni.clip.seconds === "number" ? `${Math.round(omni.clip.seconds * 10) / 10} s` : "from template"}
                </span>
              </div>
              <div className="flex gap-2">
                <button type="button" disabled={disabled || clipProgress !== null} onClick={() => clipInput.current?.click()} className={smallBtn}>Replace</button>
                <button type="button" disabled={disabled} onClick={() => patch({ clip: null })} className={smallBtn}>Remove</button>
              </div>
            </>
          ) : (
            <button type="button" disabled={disabled || clipProgress !== null} onClick={() => clipInput.current?.click()}
              className="flex min-h-32 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-[#22d3ee]/50 bg-[#22d3ee]/5 px-3 py-6 text-center hover:bg-[#22d3ee]/10 disabled:opacity-40"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer?.files?.[0]; if (f) chooseClip(f); }}>
              <span className="text-sm font-medium text-white">Add the clip to copy</span>
              <span className="text-[11px] text-white/50">mp4 or mov, {OMNI_CLIP_MIN_SECONDS} to {OMNI_CLIP_MAX_SECONDS} seconds. Drop it here or click.</span>
            </button>
          )}
          {clipProgress !== null && (
            <div className="h-1.5 w-full overflow-hidden rounded bg-white/10" role="progressbar" aria-valuenow={Math.round(clipProgress * 100)}>
              <div className="h-full bg-[#22d3ee] transition-all" style={{ width: `${Math.round(clipProgress * 100)}%` }} />
            </div>
          )}
          {clipError && <div className="text-xs text-red-300" role="alert">{clipError}</div>}
          <input ref={clipInput} type="file" accept="video/mp4,video/quicktime,.mp4,.mov" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) chooseClip(f); }} />
        </div>

        {/* 2. Persona */}
        <div className={slotBox}>
          <div className={slotTitle}>2. Persona</div>
          <select value={personaId} disabled={disabled || loadingPersona} onChange={(e) => choosePersona(e.target.value)}
            className="rounded-lg border border-white/10 bg-[#17191c] px-2 py-1.5 text-xs text-white">
            <option value="">{element && !personaId ? `${element.name} (from template)` : "Pick a persona"}</option>
            {personaId && !personas.some((p) => p.id === personaId) && <option value={personaId}>{personaId}</option>}
            {personas.map((p) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
          </select>
          {loadingPersona && <div className="text-[11px] text-white/40">Loading pictures...</div>}
          {element ? (
            <>
              <div className="flex gap-1.5 overflow-x-auto">
                {element.images.slice(0, MAX_ELEMENT_IMAGES).map((img, i) => (
                  <div key={img.src} className="relative h-20 w-16 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/40">
                    <img src={img.src} alt={img.label || ""} className="h-full w-full object-cover" />
                    {i === 0 && <Badge>face</Badge>}
                  </div>
                ))}
              </div>
              {element.images.length < MAX_ELEMENT_IMAGES && (
                <div className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-2 py-1 text-[11px] text-amber-200" role="status">
                  Only {element.images.length} face {element.images.length === 1 ? "picture" : "pictures"} for her (4 keep her face most steady).
                </div>
              )}
              <div className="rounded-lg bg-black/30 px-2 py-1.5 text-[11px] text-white/70">
                In your prompt, call her <span className="font-semibold text-[#22d3ee]">@{element.name}</span>
              </div>
              <label className="flex flex-col gap-1 text-[11px] text-white/50">
                How she is described
                <textarea value={element.description} disabled={disabled} rows={4} maxLength={800}
                  onChange={(e) => patch({ element: { ...element, description: e.target.value } })}
                  className="resize-y rounded-lg border border-white/10 bg-[#17191c] px-2 py-1 text-xs text-white" />
              </label>
            </>
          ) : (
            <div className="text-[11px] text-white/40">Her first four reference pictures are used, the default face first.</div>
          )}
        </div>

        {/* 3. Pictures */}
        <div className={slotBox}>
          <div className={slotTitle}>3. Pictures</div>
          <div className="text-[11px] text-white/50">Name them in your prompt by their label, for example @image_1.</div>
          <div className="flex flex-wrap items-start gap-2">
            {numbered.map((p) => (
              <div key={p.src} className="flex flex-col gap-0.5">
                {renderThumb({ p, wide: true, onRemove: disabled ? undefined : () => removeAt(p.src) })}
                <span className="text-[10px] capitalize text-white/40">{p.role === "image" ? "extra" : p.role}</span>
              </div>
            ))}
            {numbered.length === 0 && <div className="text-[11px] text-white/40">No pictures yet. Product and room are optional but usual.</div>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={disabled || pictureBusy} onClick={() => productInput.current?.click()} className={smallBtn}>
              {product ? "Replace product" : "Add product"}
            </button>
            <button type="button" disabled={disabled || pictureBusy || numbered.length >= MAX_OMNI_PICTURES} onClick={() => extraInput.current?.click()} className={smallBtn}>
              Add picture
            </button>
          </div>
          <RoomPicker
            room={room ? { id: room.roomId, name: room.name, thumb: room.roomId ? undefined : room.src } : null}
            note={`Name it in your prompt as @image_${room ? room.number : "N"}`}
            disabled={disabled}
            onPick={(pic) => addPicture({ role: "room", src: pic.src, name: pic.name, roomId: pic.roomId })}
            onClear={() => room && removeAt(room.src)}
          />
          <input ref={productInput} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; uploadPicture(f, "product"); }} />
          <input ref={extraInput} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; uploadPicture(f, "image"); }} />
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-1.5 text-white/60">
          Resolution
          <select value={omni.resolution} disabled={disabled} onChange={(e) => patch({ resolution: e.target.value })}
            className="rounded-lg border border-white/10 bg-[#17191c] px-2 py-1 text-xs text-white">
            {OMNI_RESOLUTIONS.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
        {needsConfirm && (
          <label className="flex items-center gap-1.5 text-amber-200">
            <input type="checkbox" checked={sendAnyway} onChange={(e) => setSendAnyway?.(e.target.checked)} />
            Send anyway (kie may charge for a second video)
          </label>
        )}
        <span className={problem ? "text-amber-300/90" : "text-emerald-300/90"}>{problem || "Ready to generate."}</span>
      </div>
    </div>
  );
}
