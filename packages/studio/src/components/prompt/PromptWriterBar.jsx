"use client";

// "Write prompt" strip under the prompt box: Claude, Grok or Gemini writes the prompt and it
// lands in the box for Haris to edit. Built only from the shared prompt primitives.
// Text is English constants on purpose (BOF Studio is English-only; no messages/ files touched).

import { useCallback, useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import {
  PROMPT_CONTROL_LABEL_CLASS,
  PromptChevronIcon,
  PromptMenuItem,
  PromptMenuList,
  PromptPopover,
  PromptPopoverHeader,
  PromptSegmentOption,
  PromptSegmentedControl,
  promptControlClassName,
} from "./PromptComposer.jsx";
import usePromptMenu from "./usePromptMenu.js";
import {
  fetchWriters,
  requestPrompt,
  shouldHold,
  isAlreadyWritten,
  loadPrefs,
  savePrefs,
  pickWriter,
  writerKey,
  formatStatus,
  fetchPersonas,
  facePictureFor,
  roomPictureFor,
  AUTO_MODE_LABEL,
  autoPicturesStale,
  loadAutoLabels,
  saveAutoLabels,
  autoRecordAfterApply,
  pictureStrip,
  loadConvo,
  saveConvo,
  changeRequestBody,
  describeChanged,
  convoMatches,
} from "../../promptWriter.js";

const STYLIST_HINT =
  "Picture 1 = her face, picture 2 = the product. Type the product in your own words.";
const faceHint = (name) => `${name}'s face is picture 1. Add the product photo and type what you want.`;
const AUTO_STALE =
  "Pictures changed since this prompt was written: the @image numbers may point at the wrong photos. Press Write prompt again.";
function autoHint(count, faceName, facePic) {
  if (count === 0) return "Attach the face and product photos (up to 8). Studio labels each one: just say what you want.";
  const pics = `${count} picture${count === 1 ? "" : "s"} attached.`;
  if (faceName && facePic) return `${pics} ${faceName}'s face is picture ${facePic}. Studio labels the rest: just say what you want.`;
  return `${pics} Studio labels each one: just say what you want.`;
}

export default function PromptWriterBar({
  target = "image",
  prompt,
  setPrompt,
  imageUrls = [],
  modelName = "",
  disabled = false,
  onBusyChange,
  textareaRef,
  personaFace = null, // { id, name, url } once the studio has attached her face as picture 1
  personaBusy = null, // name being attached right now, or null
  onPersonaChange, // (persona | null) => void; the studio does the uploading
  roomUrl = null, // the library room's picture link when one is attached (Stylist and Auto use it)
}) {
  const [prefs, setPrefs] = useState(() => ({ mode: "write", writerKey: null, persona: null }));
  const [personas, setPersonas] = useState([]);
  const [personaMenuOpen, setPersonaMenuOpen] = useState(false);
  const [writers, setWriters] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null); // { text, warnings, notes }
  const [notesOpen, setNotesOpen] = useState(false);
  const [held, setHeld] = useState(null); // result waiting behind "Apply written prompt"
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  // Auto: the picture list the box's @image numbers were written for ({ urls } or null), kept across reloads.
  const [autoRecord, setAutoRecord] = useState(null);
  // "Change it": what Haris first asked + each change since ({ brief, changes, written } or null).
  const [convo, setConvo] = useState(null);
  const [changeText, setChangeText] = useState("");

  // Latest values for async callbacks.
  const live = useRef({ prompt, urls: imageUrls });
  live.current = { prompt, urls: imageUrls };
  const requestId = useRef(0);
  // brief = what Haris typed; written = last prompt we inserted; steps = changes applied since
  // ({ ask, before }), so Undo steps back one change at a time; undone = the last change undone (for Redo).
  // failed = a change that errored (Redo retries it); writeStatus = the write's picture strip and
  // warnings, carried onto every change's status so they never disappear.
  const history = useRef({ brief: null, written: null, steps: [], undone: null, failed: null, writeStatus: null });
  const containerRef = useRef(null);

  const mode = target === "video" ? "write" : prefs.mode;
  const writer = pickWriter(writers, prefs.writerKey);

  // Load saved prefs once (after mount, so server and first client render agree).
  useEffect(() => {
    setPrefs(loadPrefs(window.localStorage));
    setAutoRecord(loadAutoLabels(window.localStorage));
  }, []);
  useEffect(() => {
    setConvo(loadConvo(window.localStorage, target));
  }, [target]);

  // Load the writer list.
  useEffect(() => {
    const ac = new AbortController();
    fetchWriters({ signal: ac.signal })
      .then((data) => {
        setWriters(data.writers);
        setLoadError(null);
        setLoaded(true);
      })
      .catch((err) => {
        if (err?.name !== "AbortError") setLoadError(err.message);
      });
    return () => ac.abort();
  }, []);

  // Load the persona list (empty is normal: the picker is then hidden).
  useEffect(() => {
    const ac = new AbortController();
    fetchPersonas({ signal: ac.signal })
      .then(setPersonas)
      .catch(() => {});
    return () => ac.abort();
  }, []);

  const updatePrefs = useCallback((patch) => {
    setPrefs((p) => {
      const next = { ...p, ...patch };
      savePrefs(window.localStorage, next);
      return next;
    });
  }, []);

  // The saved pick follows what is really attached: when the studio has no face (attach failed,
  // picture removed, model switched), the picker goes back to None. Never re-adds a face.
  // Only a bar that can attach faces (Image Studio) may clear it; the hidden Video bar shares
  // these prefs and never has a face, so it must not reset the pick.
  useEffect(() => {
    if (!onPersonaChange) return;
    if (prefs.persona && !personaFace && !personaBusy) updatePrefs({ persona: null });
  }, [onPersonaChange, prefs.persona, personaFace, personaBusy, updatePrefs]);

  const pickPersona = (p) => {
    updatePrefs({ persona: p ? p.id : null });
    pm.closeMenu(true);
    onPersonaChange?.(p ? { id: p.id, name: p.name } : null);
  };

  // If the strip unmounts mid-write (e.g. a Video workflow hides it), drop the
  // in-flight result and give Generate back, so a late answer can never
  // overwrite what Haris typed meanwhile.
  const busyChangeRef = useRef(onBusyChange);
  busyChangeRef.current = onBusyChange;
  useEffect(
    () => () => {
      requestId.current++;
      busyChangeRef.current?.(false);
    },
    [],
  );

  const setBusyBoth = useCallback(
    (v) => {
      setBusy(v);
      onBusyChange?.(v);
    },
    [onBusyChange],
  );

  const heldAt = () => ({ prompt: live.current.prompt, urls: live.current.urls.join("\n") });

  const updateConvo = useCallback((next) => {
    setConvo(next);
    saveConvo(window.localStorage, next, target);
  }, [target]);

  const applyResult = useCallback(
    (result, brief, urls, face) => {
      // Auto: remember which pictures the @image numbers belong to (and which slot holds the
      // persona's face); any other IMAGE write clears it. Video writes never touch it.
      const record = autoRecordAfterApply(result, urls, face);
      if (record !== undefined) {
        saveAutoLabels(window.localStorage, record);
        setAutoRecord(record);
      }
      history.current = {
        brief, written: result.prompt, steps: [], undone: null, failed: null,
        writeStatus: { warnings: result.warnings || [], strip: result.mode === "auto" ? pictureStrip(result.pictures, urls) : null },
      };
      updateConvo({ brief, changes: [], written: result.prompt, target });
      setPrompt(result.prompt);
      setCanUndo(true);
      setCanRedo(false);
      setHeld(null);
      requestAnimationFrame(() => textareaRef?.current?.focus());
    },
    [setPrompt, textareaRef, updateConvo, target],
  );

  // A change goes in as one Undo step; replaceLast = Redo of the latest change (another take).
  const applyChange = useCallback(
    (result, ask, before, replaceLast = false) => {
      const h = history.current;
      const steps = replaceLast ? h.steps.slice(0, -1) : h.steps;
      history.current = { ...h, written: result.prompt, steps: [...steps, { ask, before }], undone: null, failed: null };
      setConvo((c) => {
        const base = c || { brief: h.brief || "", changes: [], target };
        const changes = replaceLast ? base.changes.slice(0, -1) : base.changes;
        const next = { ...base, changes: [...changes, ask], written: result.prompt };
        saveConvo(window.localStorage, next, target);
        return next;
      });
      setPrompt(result.prompt);
      setCanUndo(true);
      setCanRedo(true);
      setHeld(null);
      setChangeText("");
      requestAnimationFrame(() => textareaRef?.current?.focus());
    },
    [setPrompt, textareaRef, target],
  );

  const run = useCallback(
    async (brief) => {
      if (!writer) {
        toast.error("No prompt writer is available on this server.");
        return;
      }
      const urls = [...live.current.urls];
      if (!brief.trim() && urls.length === 0) {
        toast.error("Type what you want first.");
        return;
      }
      const id = ++requestId.current;
      const snapshot = { prompt: live.current.prompt, urls };
      // A new write supersedes any pending change retry, so Redo can never replay an older change.
      history.current = { ...history.current, failed: null };
      const facePic = facePictureFor(personaFace, urls);
      const face = facePic ? { id: personaFace.id, n: facePic } : null;
      setBusyBoth(true);
      setStatus(null);
      setHeld(null);
      try {
        const result = await requestPrompt({
          mode,
          target,
          writer: writer.id,
          model: writer.model,
          brief,
          image_urls: urls,
          model_name: modelName || "",
          face_picture: mode !== "write" ? facePictureFor(personaFace, urls) : undefined,
          face_name: mode !== "write" && personaFace?.name ? personaFace.name : undefined,
          room_picture: mode !== "write" ? roomPictureFor(roomUrl, urls) : undefined,
        });
        if (id !== requestId.current) return; // a newer request owns the box
        const label = writers.find((w) => w.id === result.writer && w.model === result.model)?.label || writer.label;
        setStatus({
          text: formatStatus(result, label),
          warnings: result.warnings || [],
          notes: result.notes,
          costNote: result.cost_note,
          strip: result.mode === "auto" ? pictureStrip(result.pictures, urls) : null,
        });
        if (shouldHold({ snapshot, current: live.current })) {
          setHeld({ result, brief, urls, face, reason: "changed", at: heldAt() });
          toast("Your prompt or pictures changed while it was writing. The written prompt is waiting for you.");
        } else if (result.needs_check) {
          // Auto fails closed: any doubt about a label means Haris looks before it goes in the box.
          setHeld({ result, brief, urls, face, reason: "check", at: heldAt() });
        } else {
          applyResult(result, brief, urls, face);
        }
      } catch (err) {
        if (id !== requestId.current) return;
        if (err.code === "bad_format") {
          console.warn("Prompt writer returned an unusable format. Raw answer:", err.raw);
          toast.error(`${err.message} Press Redo.`);
        } else {
          toast.error(err.message);
        }
      } finally {
        if (id === requestId.current) setBusyBoth(false);
      }
    },
    [writer, mode, target, modelName, writers, applyResult, setBusyBoth, personaFace, roomUrl],
  );

  const runChange = useCallback(
    async (ask, before, { replaceLast = false, expect = null } = {}) => {
      if (!writer) {
        toast.error("No prompt writer is available on this server.");
        return;
      }
      if (!ask.trim()) {
        toast.error("Say what you want changed first.");
        return;
      }
      if (!before.trim()) {
        toast.error("There is no prompt to change yet. Write one first.");
        return;
      }
      // Undo/Redo steps assume the box still holds what the writer last put there. If Haris has
      // typed in it since, refuse rather than answer for a prompt he no longer has.
      if (expect != null && live.current.prompt !== expect) {
        toast("You've edited the prompt since. Use Change it to change your edited version.");
        return;
      }
      const urls = [...live.current.urls];
      const id = ++requestId.current;
      const snapshot = { prompt: live.current.prompt, urls };
      const retry = { ask: ask.trim(), before, replaceLast, box: snapshot.prompt };
      setBusyBoth(true);
      setStatus(null);
      setHeld(null);
      try {
        const result = await requestPrompt(
          changeRequestBody({
            // The first brief goes with the change only while the box is still that conversation's prompt.
            mode, target, writer, brief: convoMatches(convo, before) ? convo.brief : "", urls, modelName, prompt: before, ask: ask.trim(),
          }),
        );
        if (id !== requestId.current) return;
        const label = writers.find((w) => w.id === result.writer && w.model === result.model)?.label || writer.label;
        const changedLine = describeChanged(result.changed);
        const ws = history.current.writeStatus;
        // An unchanged answer keeps the change on Redo (another try), never a fall-through to a full rewrite.
        // The retry stays until a change is actually applied (applyChange clears it): an unchanged
        // answer, or a held one that is dismissed, leaves Redo on this change, never a full rewrite.
        history.current = { ...history.current, failed: retry };
        setCanRedo(true);
        setStatus({
          text: formatStatus(result, label),
          // The change's own warnings first, then the write's (picture labels and checks stay visible).
          warnings: [...(result.warnings || []), ...((ws?.warnings || []).filter((w) => !(result.warnings || []).includes(w)))],
          notes: null,
          costNote: result.cost_note,
          strip: ws?.strip || null,
          changed: result.unchanged ? "The writer made no change. Try saying it another way." : changedLine,
        });
        // Nothing changed: no Undo step, no "Then:" line.
        if (result.unchanged) {
          setCanRedo(true);
          return;
        }
        // Redo of a change restores the prompt it started from first, so compare against that.
        if (shouldHold({ snapshot, current: live.current })) {
          setHeld({ kind: "change", result, ask: ask.trim(), before, replaceLast, reason: "changed", at: heldAt() });
          toast("Your prompt or pictures changed while it was writing. The changed prompt is waiting for you.");
        } else if (result.needs_check) {
          setHeld({ kind: "change", result, ask: ask.trim(), before, replaceLast, reason: "pictures", at: heldAt() });
        } else {
          applyChange(result, ask.trim(), before, replaceLast);
        }
      } catch (err) {
        if (id !== requestId.current) return;
        // Redo (or Change again) retries exactly this change; the box is never touched by a failure.
        history.current = { ...history.current, failed: retry };
        setCanRedo(true);
        if (err.code === "bad_format") console.warn("Prompt writer returned an unusable format. Raw answer:", err.raw);
        toast.error(err.message);
      } finally {
        if (id === requestId.current) setBusyBoth(false);
      }
    },
    [writer, mode, target, modelName, writers, convo, applyChange, setBusyBoth],
  );

  const onChange = () => runChange(changeText, live.current.prompt);

  // A held result goes in only over the box it was held against; if Haris edited again meanwhile,
  // say so and ask for one more press, so a later hand edit is never replaced unseen.
  const onApplyHeld = () => {
    if (!held) return;
    const now = heldAt();
    if (held.at && (held.at.prompt !== now.prompt || held.at.urls !== now.urls)) {
      setHeld({ ...held, diverged: true, at: now });
      toast("Your prompt or pictures changed again since this was ready. Press Apply once more to replace them.");
      return;
    }
    if (held.kind === "change") applyChange(held.result, held.ask, held.before, held.replaceLast);
    else applyResult(held.result, held.brief, held.urls, held.face);
  };

  const onWrite = () => {
    const text = live.current.prompt;
    if (mode !== "write" && isAlreadyWritten(text, history.current.written)) {
      toast("This is already a written prompt. Use Change it to adjust it, Redo for another take, or Undo to change your brief.");
      return;
    }
    run(text);
  };
  const onUndo = () => {
    const h = history.current;
    if (h.steps.length) {
      // Step back one change: the box gets the prompt as it was before it. Never over a hand edit.
      if (live.current.prompt !== h.written) {
        toast("You've edited the prompt by hand, so Undo would lose that. Use Change it, or clear your edit first.");
        return;
      }
      const last = h.steps[h.steps.length - 1];
      history.current = { ...h, steps: h.steps.slice(0, -1), written: last.before, undone: last, failed: null };
      setConvo((c) => {
        if (!c) return c;
        const next = { ...c, changes: c.changes.slice(0, -1), written: last.before };
        saveConvo(window.localStorage, next, target);
        return next;
      });
      setPrompt(last.before);
      setHeld(null);
      setStatus(null);
      setChangeText(last.ask);
      setCanUndo(h.steps.length > 1 || h.brief != null);
      setCanRedo(true);
      requestAnimationFrame(() => textareaRef?.current?.focus());
      return;
    }
    if (h.brief == null) return;
    history.current = { ...h, undone: null, failed: null };
    updateConvo(null);
    setPrompt(h.brief);
    setHeld(null);
    setCanUndo(false);
    setCanRedo(true);
    requestAnimationFrame(() => textareaRef?.current?.focus());
  };
  const onRedo = () => {
    const h = history.current;
    // The box is never touched here: the answer replaces it only when it arrives (and is held
    // behind Apply if the box changed meanwhile), so a failed Redo loses nothing.
    if (h.failed) {
      runChange(h.failed.ask, h.failed.before, { replaceLast: h.failed.replaceLast, expect: h.failed.box });
      return;
    }
    // After undoing a change: ask for it again (the box already holds the prompt it starts from).
    if (h.undone) {
      runChange(h.undone.ask, h.undone.before, { expect: h.written });
      return;
    }
    // After a change: another take of the latest one, from the prompt it started from.
    if (h.steps.length) {
      const last = h.steps[h.steps.length - 1];
      runChange(last.ask, last.before, { replaceLast: true, expect: h.written });
      return;
    }
    if (h.brief == null) return;
    if (h.written != null && live.current.prompt !== h.written && live.current.prompt !== h.brief) {
      toast("You've edited the prompt by hand, so Redo would replace it. Use Change it to change your edited version.");
      return;
    }
    run(h.brief);
  };

  // Close the writer menu on an outside click.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDown = (e) => {
      if (!containerRef.current?.contains(e.target)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  useEffect(() => {
    if (!personaMenuOpen) return undefined;
    const onDown = (e) => {
      if (!containerRef.current?.contains(e.target)) setPersonaMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [personaMenuOpen]);

  const { triggerRef, menuRef, onTriggerKeyDown, onMenuKeyDown, closeMenu } = usePromptMenu({
    open: menuOpen,
    onOpen: () => setMenuOpen(true),
    onClose: () => setMenuOpen(false),
    selectionKey: writer ? writerKey(writer) : "",
  });

  const pm = usePromptMenu({
    open: personaMenuOpen,
    onOpen: () => setPersonaMenuOpen(true),
    onClose: () => setPersonaMenuOpen(false),
    selectionKey: prefs.persona || "",
  });

  const eyeFirst = status?.notes
    ? [
        ["What to check by eye", status.notes.eye_checks],
        ["Recipe", status.notes.recipe],
        ["Colour word", status.notes.colour_word],
        ["Pieces", status.notes.pieces],
        ["Self-check", status.notes.self_check],
      ].filter(([, v]) => v)
    : [];

  const controlsDisabled = disabled || busy || !!personaBusy;
  const selectedPersona = personas.find((p) => p.id === (personaFace?.id ?? prefs.persona)) || null;
  const autoStale = target !== "video" && autoPicturesStale({ record: autoRecord, prompt, urls: imageUrls, mode, personaFace });
  // Change it shows once a prompt has been written for this bar and the box still holds a prompt.
  const showChange = !!convo && (convo.target || "image") === target && convoMatches(convo, prompt);
  const faceLabel = personaBusy ? `Attaching ${personaBusy}…` : personaFace ? personaFace.name : "Face: none";

  return (
    <div ref={containerRef} className="flex flex-col gap-1.5 px-1 pb-1">
      <div className="flex flex-wrap items-center gap-2">
        <PromptSegmentedControl>
          <PromptSegmentOption selected={mode === "write"} onClick={() => updatePrefs({ mode: "write" })} disabled={controlsDisabled}>
            Write
          </PromptSegmentOption>
          {target !== "video" && (
            <PromptSegmentOption selected={mode === "stylist"} onClick={() => updatePrefs({ mode: "stylist" })} disabled={controlsDisabled}>
              Stylist
            </PromptSegmentOption>
          )}
          {target !== "video" && (
            <PromptSegmentOption selected={mode === "auto"} onClick={() => updatePrefs({ mode: "auto" })} disabled={controlsDisabled}>
              {AUTO_MODE_LABEL}
            </PromptSegmentOption>
          )}
        </PromptSegmentedControl>

        {mode !== "write" && personas.length > 0 && (
          <div className="relative">
            <button
              type="button"
              ref={pm.triggerRef}
              onClick={() => setPersonaMenuOpen((o) => !o)}
              onKeyDown={pm.onTriggerKeyDown}
              disabled={controlsDisabled}
              aria-haspopup="menu"
              aria-expanded={personaMenuOpen}
              className={promptControlClassName({ active: personaMenuOpen, compact: true, className: "disabled:opacity-50 disabled:cursor-not-allowed" })}
            >
              <span className={PROMPT_CONTROL_LABEL_CLASS}>{faceLabel}</span>
              <PromptChevronIcon />
            </button>
            {personaMenuOpen && (
              <PromptPopover ref={pm.menuRef} onKeyDown={pm.onMenuKeyDown} fitViewport className="w-[220px]">
                <PromptPopoverHeader>Face</PromptPopoverHeader>
                <PromptMenuList>
                  <PromptMenuItem selected={!selectedPersona} onClick={() => pickPersona(null)}>
                    None
                  </PromptMenuItem>
                  {personas.map((p) => (
                    <PromptMenuItem key={p.id} selected={selectedPersona?.id === p.id} onClick={() => pickPersona(p)}>
                      {p.name}
                    </PromptMenuItem>
                  ))}
                </PromptMenuList>
              </PromptPopover>
            )}
          </div>
        )}

        <div className="relative">
          <button
            type="button"
            ref={triggerRef}
            onClick={() => setMenuOpen((o) => !o)}
            onKeyDown={onTriggerKeyDown}
            disabled={controlsDisabled || writers.length === 0}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className={promptControlClassName({ active: menuOpen, compact: true })}
          >
            <span className={PROMPT_CONTROL_LABEL_CLASS}>{writer ? writer.label : loadError ? "Writers unavailable" : loaded ? "No writers available" : "Loading…"}</span>
            <PromptChevronIcon />
          </button>
          {menuOpen && (
            <PromptPopover ref={menuRef} onKeyDown={onMenuKeyDown} fitViewport className="w-[260px]">
              <PromptPopoverHeader>Who writes it</PromptPopoverHeader>
              <PromptMenuList>
                {writers.map((w) => (
                  <PromptMenuItem
                    key={writerKey(w)}
                    selected={!!writer && writerKey(w) === writerKey(writer)}
                    disabled={!w.available}
                    description={w.available ? undefined : w.reason}
                    wrapDescription
                    onClick={() => {
                      updatePrefs({ writerKey: writerKey(w) });
                      closeMenu(true);
                    }}
                    className={w.available ? "" : "opacity-50 cursor-not-allowed"}
                  >
                    {w.label}
                  </PromptMenuItem>
                ))}
              </PromptMenuList>
            </PromptPopover>
          )}
        </div>

        <button
          type="button"
          onClick={onWrite}
          disabled={controlsDisabled || !writer}
          className={promptControlClassName({ compact: true, className: "text-[#22d3ee] disabled:opacity-50 disabled:cursor-not-allowed" })}
        >
          {busy ? (
            <>
              <span className="animate-spin inline-block">◌</span>
              <span className={PROMPT_CONTROL_LABEL_CLASS}>Writing…</span>
            </>
          ) : (
            <span className={PROMPT_CONTROL_LABEL_CLASS}>Write prompt</span>
          )}
        </button>

        <div className="flex flex-wrap items-center gap-x-2 text-xs text-white/40 sm:ml-auto">
          {status && <span>{status.text}</span>}
          {canUndo && (
            <button type="button" onClick={onUndo} disabled={controlsDisabled} className="underline-offset-2 hover:text-white/70 hover:underline disabled:opacity-40">
              Undo
            </button>
          )}
          {(canUndo || canRedo) && (
            <button type="button" onClick={onRedo} disabled={controlsDisabled} className="underline-offset-2 hover:text-white/70 hover:underline disabled:opacity-40">
              Redo
            </button>
          )}
        </div>
      </div>

      {showChange && (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            onChange();
          }}
        >
          <input
            type="text"
            value={changeText}
            onChange={(e) => setChangeText(e.target.value)}
            disabled={controlsDisabled || !writer}
            maxLength={1000}
            placeholder="Change it… e.g. say what to add, swap or take out"
            aria-label="Tell the writer what to change in this prompt"
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs text-white/80 placeholder:text-white/30 focus:border-[#22d3ee]/40 focus:outline-none disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={controlsDisabled || !writer || !changeText.trim()}
            className={promptControlClassName({ compact: true, className: "text-[#22d3ee] disabled:opacity-50 disabled:cursor-not-allowed" })}
          >
            <span className={PROMPT_CONTROL_LABEL_CLASS}>{busy ? "Changing…" : "Change"}</span>
          </button>
        </form>
      )}

      {/* R16: everything below the control row scrolls inside a capped height so the panel stays small on a phone. */}
      <div className="flex max-h-[28vh] flex-col gap-1.5 overflow-y-auto custom-scrollbar">
        {mode === "stylist" && (
          <p className="text-xs text-white/40">{personaBusy ? `Attaching ${personaBusy}…` : personaFace ? faceHint(personaFace.name) : STYLIST_HINT}</p>
        )}
        {mode === "auto" && (
          <p className="text-xs text-white/40">
            {personaBusy ? `Attaching ${personaBusy}…` : autoHint(imageUrls.length, personaFace?.name, facePictureFor(personaFace, imageUrls))}
          </p>
        )}
        {showChange && (
          <ol className="flex flex-col gap-0.5 text-xs text-white/50" aria-label="What you asked for">
            <li className="whitespace-pre-wrap">
              <span className="font-semibold text-white/70">You asked: </span>
              {convo.brief.trim() ? convo.brief : "(no words, just the pictures)"}
            </li>
            {convo.changes.map((c, i) => (
              <li key={`${i}-${c}`} className="whitespace-pre-wrap">
                <span className="font-semibold text-white/70">Then: </span>
                {c}
              </li>
            ))}
          </ol>
        )}
        {status?.changed && <p className="text-xs text-[#22d3ee]/80">{status.changed}</p>}
        {autoStale && <p className="text-xs font-semibold text-amber-300">{AUTO_STALE}</p>}
        {loadError && <p className="text-xs text-amber-300/80">{loadError}</p>}

        {held && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#22d3ee]/20 bg-[#22d3ee]/5 px-3 py-2 text-xs text-white/70">
            <span>
              {held.reason === "check"
                ? "A written prompt is ready. Check the picture labels and warnings below before using it."
                : held.reason === "pictures"
                  ? "The change is ready, but it touched the picture references. Check the warning below before using it."
                  : "A written prompt is ready, but your prompt or pictures changed meanwhile."}
              {held.diverged ? " Your prompt or pictures changed again since: press Apply once more to replace them." : ""}
            </span>
            <button
              type="button"
              onClick={onApplyHeld}
              className="font-semibold text-[#22d3ee] hover:underline"
            >
              {held.kind === "change" ? "Apply change" : "Apply written prompt"}
            </button>
            <button type="button" onClick={() => setHeld(null)} className="text-white/40 hover:text-white/70">
              Dismiss
            </button>
          </div>
        )}

        {status?.strip?.length > 0 && (
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs" aria-label="Picture labels">
            {status.strip.map((p) => (
              <li key={p.n} className={`flex items-center gap-1.5 ${p.unknown ? "text-amber-300" : "text-white/60"}`}>
                {p.url ? (
                  <img src={p.url} alt="" className={`h-7 w-7 rounded object-cover ${p.unknown ? "ring-1 ring-amber-300" : ""}`} />
                ) : (
                  <span className="h-7 w-7 rounded bg-white/10" />
                )}
                <span className="font-semibold">{p.n}</span>
                <span>{p.label}</span>
              </li>
            ))}
          </ul>
        )}

        {status?.warnings?.length > 0 && (
          <ul className="flex flex-col gap-0.5 text-xs text-amber-300/80">
            {status.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}

        {eyeFirst.length > 0 && (
          <div className="text-xs">
            <button type="button" onClick={() => setNotesOpen((o) => !o)} aria-expanded={notesOpen} className="text-white/50 hover:text-white/80">
              {notesOpen ? "Hide outfit notes" : "Outfit notes"}
            </button>
            {notesOpen && (
              <dl className="mt-1 max-h-40 overflow-y-auto custom-scrollbar rounded-lg border border-white/[0.06] bg-white/[0.02] p-2 text-white/60">
                {eyeFirst.map(([k, v]) => (
                  <div key={k} className="mb-1.5 last:mb-0">
                    <dt className="font-semibold text-white/70">{k}</dt>
                    <dd className="whitespace-pre-wrap">{v}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
