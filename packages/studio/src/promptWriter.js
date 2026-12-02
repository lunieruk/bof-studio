// Browser-side helpers for the "Write prompt" strip. Plain JS, no React, so it can be unit tested.
// The server side lives in lib/bof/prompt-writer/ and is served at /api/bof/prompt.

export const PROMPT_API = '/api/bof/prompt';
export const PERSONAS_API = '/api/bof/personas';
export const PREFS_KEY = 'bof_prompt_writer_prefs';
export const CLIENT_TIMEOUT_MS = 180000;
// The Auto mode's button label lives here only: the name may change.
export const AUTO_MODE_LABEL = 'Auto';
export const AUTO_LABELS_KEY = 'bof_prompt_writer_auto_labels';
const MODES = ['write', 'stylist', 'auto'];

export class PromptWriterError extends Error {
  constructor(message, { code = 'error', raw = null, status = 0 } = {}) {
    super(message);
    this.name = 'PromptWriterError';
    this.code = code;
    this.raw = raw;
    this.status = status;
  }
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** GET the writer list: { writers: [...], caps }. */
export async function fetchWriters({ fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(PROMPT_API, { method: 'GET', signal, cache: 'no-store' });
  const json = await readJson(res);
  if (!res.ok || !json?.writers) {
    throw new PromptWriterError(json?.detail || 'Could not load the prompt writers.', { code: json?.code, status: res.status });
  }
  return json;
}

/**
 * POST a write request. body: { mode, target, writer, model, brief, image_urls, model_name }.
 * Throws PromptWriterError with plain-English `message` (the server's `detail`).
 */
export async function requestPrompt(body, { fetchImpl = globalThis.fetch, timeoutMs = CLIENT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(PROMPT_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new PromptWriterError('The prompt writer took too long. Try again, or pick another writer.', { code: 'timeout' });
    }
    throw new PromptWriterError('Could not reach the prompt writer. Check your connection and try again.', { code: 'network' });
  } finally {
    clearTimeout(timer);
  }
  const json = await readJson(res);
  if (!res.ok || !json?.ok) {
    throw new PromptWriterError(json?.detail || 'The prompt writer failed. Try again.', {
      code: json?.code || 'error',
      raw: json?.raw || null,
      status: res.status,
    });
  }
  return json;
}

export const sameList = (a = [], b = []) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * UI-1: after a write finishes, should the result be held behind an "Apply" button instead of
 * overwriting? Yes when the prompt text or the picture list changed while it was writing.
 */
export function shouldHold({ snapshot, current }) {
  return snapshot.prompt !== current.prompt || !sameList(snapshot.urls, current.urls);
}

/** Pressing Write in Stylist on a prompt that is still exactly the last written one. */
export function isAlreadyWritten(prompt, lastWritten) {
  return !!lastWritten && prompt === lastWritten;
}

export const writerKey = (w) => `${w.id}|${w.model}`;

export function loadPrefs(storage) {
  try {
    const raw = storage?.getItem(PREFS_KEY);
    const p = raw ? JSON.parse(raw) : {};
    return {
      mode: MODES.includes(p.mode) ? p.mode : 'write',
      writerKey: typeof p.writerKey === 'string' ? p.writerKey : null,
      persona: typeof p.persona === 'string' && p.persona ? p.persona : null,
    };
  } catch {
    return { mode: 'write', writerKey: null, persona: null };
  }
}

export function savePrefs(storage, prefs) {
  try {
    storage?.setItem(PREFS_KEY, JSON.stringify({ mode: prefs.mode, writerKey: prefs.writerKey, persona: prefs.persona || null }));
  } catch {
    // private mode / quota: preferences just don't persist
  }
}

/** Pick the selected writer: the saved one if still available, else the server default, else the first available. */
export function pickWriter(writers, savedKey) {
  const ok = (w) => w.available;
  return (
    writers.find((w) => writerKey(w) === savedKey && ok(w)) ||
    writers.find((w) => w.default && ok(w)) ||
    writers.find(ok) ||
    null
  );
}

/** "Claude Opus 5.5 · $0.06 · 14s" (cost is left out for Gemini). */
export function formatStatus(result, label) {
  const bits = [label || result.model];
  if (typeof result.cost_usd === 'number') bits.push(`$${result.cost_usd.toFixed(2)}`);
  if (typeof result.ms === 'number') bits.push(`${Math.round(result.ms / 1000)}s`);
  return bits.join(' · ');
}

/** GET the persona list: [{ id, name }]. An empty list is normal (no personas on this server). */
export async function fetchPersonas({ fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(PERSONAS_API, { method: 'GET', signal, cache: 'no-store' });
  const json = await readJson(res);
  if (!res.ok || !Array.isArray(json?.personas)) {
    throw new PromptWriterError(json?.detail || 'Could not load the personas.', { code: json?.code, status: res.status });
  }
  return json.personas.filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string');
}

/** True when the picture list differs (by value) from the one the labels were written for. */
export function labelsStale(labelledUrls, urls) {
  return Array.isArray(labelledUrls) && !sameList(labelledUrls, Array.isArray(urls) ? urls : []);
}

/**
 * Same picture list as when the labels were written? Every slot compares by value, except the
 * persona's face slot: the studio re-uploads her face on every reload (a new link), so a different
 * link there for the SAME persona still counts as unchanged.
 */
export function autoRecordMatches(record, urls, personaFace) {
  const list = Array.isArray(urls) ? urls : [];
  if (!record || !Array.isArray(record.urls) || record.urls.length !== list.length) return false;
  const faceSlot = record.face && personaFace?.id === record.face.id && list[record.face.n - 1] === personaFace.url
    ? record.face.n - 1
    : -1;
  return record.urls.every((u, i) => i === faceSlot || u === list[i]);
}

/**
 * Auto: should the bar show "Pictures changed since this prompt was written"? Only while the box
 * still holds @image_ numbers. With a stored list, compare by value; with none (e.g. a reload
 * before this was stored), an Auto box with @image_ numbers can't be trusted either.
 * Decision (orchestrator, 2 Dec 2026): with no stored list the warning stays limited to Auto mode.
 * It is NOT extended to Write or Stylist prompts, because Haris ruled that Stylist behaves exactly
 * as before; the main path (an Auto write followed by a picture change) is covered by the record.
 */
export function autoPicturesStale({ record, prompt, urls, mode, personaFace = null }) {
  if (typeof prompt !== 'string' || !prompt.includes('@image_')) return false;
  if (record && Array.isArray(record.urls)) return !autoRecordMatches(record, urls, personaFace);
  return mode === 'auto';
}

/** The picture list an Auto prompt was written for ({ urls, face: { id, n } | null }), kept across reloads. */
export function loadAutoLabels(storage) {
  try {
    const raw = storage?.getItem(AUTO_LABELS_KEY);
    const r = raw ? JSON.parse(raw) : null;
    if (!r || !Array.isArray(r.urls) || !r.urls.every((u) => typeof u === 'string')) return null;
    const face = r.face && typeof r.face.id === 'string' && Number.isInteger(r.face.n) && r.face.n >= 1 ? { id: r.face.id, n: r.face.n } : null;
    return { urls: r.urls, face };
  } catch {
    return null;
  }
}

export function saveAutoLabels(storage, record) {
  try {
    if (record) storage?.setItem(AUTO_LABELS_KEY, JSON.stringify({ urls: record.urls, face: record.face || null }));
    else storage?.removeItem(AUTO_LABELS_KEY);
  } catch {
    // private mode / quota
  }
}

/**
 * The Auto record after a written prompt is applied: undefined = leave it alone (a VIDEO write,
 * which must not wipe the image bar's record); null = clear it (any other image write);
 * otherwise the new record for an Auto write.
 */
export function autoRecordAfterApply(result, urls, face) {
  if (result?.target === 'video') return undefined;
  return result?.mode === 'auto' ? { urls: [...(Array.isArray(urls) ? urls : [])], face: face || null } : null;
}

/** Auto: one strip item per picture, with the link it was labelled from (for the thumbnail). */
export function pictureStrip(pictures, urls) {
  if (!Array.isArray(pictures)) return [];
  return pictures.map((p) => ({
    n: p.n,
    label: p.label,
    role: p.role,
    url: Array.isArray(urls) ? urls[p.n - 1] || null : null,
    unknown: p.role === 'unknown',
  }));
}

/** Stylist only: 1 when the attached face is still picture 1, else undefined (the writer decides). */
export function facePictureFor(personaFace, urls) {
  return personaFace?.url && Array.isArray(urls) && urls[0] === personaFace.url ? 1 : undefined;
}

/** 1-based position of the library room's picture in the attached list, or undefined when it isn't there. */
export function roomPictureFor(roomUrl, urls) {
  const i = roomUrl && Array.isArray(urls) ? urls.indexOf(roomUrl) : -1;
  return i >= 0 ? i + 1 : undefined;
}

/**
 * The face always leads: move the face URL to index 0 and drop duplicates of it.
 * Returns { urls, present }; present=false (list unchanged) when the face is no longer in the list.
 */
export function faceFirst(urls, faceUrl) {
  const list = Array.isArray(urls) ? urls : [];
  if (!faceUrl || !list.includes(faceUrl)) return { urls: list, present: false };
  return { urls: [faceUrl, ...list.filter((u) => u !== faceUrl)], present: true };
}

/** Replace the previous persona face (if any) with a new one at index 0, keeping the other pictures in order. */
export function withFace(urls, oldFaceUrl, newFaceUrl) {
  const others = (Array.isArray(urls) ? urls : []).filter((u) => u !== oldFaceUrl && u !== newFaceUrl);
  return newFaceUrl ? [newFaceUrl, ...others] : others;
}

// ---------- "Change it": talk to the writer about a prompt it wrote ----------
export const CONVO_KEY = 'bof_prompt_writer_convo';
const MAX_SAVED_CHANGES = 20;

/**
 * The conversation behind the prompt in the box: what Haris first asked (brief), each change he
 * asked for since, and the prompt it produced (so a stale record is not shown against a new box).
 */
// One record per bar (image / video), so a video write never wipes the image bar's conversation.
const convoKey = (target) => `${CONVO_KEY}:${target === 'video' ? 'video' : 'image'}`;

export function loadConvo(storage, target = 'image') {
  try {
    const raw = storage?.getItem(convoKey(target));
    const c = raw ? JSON.parse(raw) : null;
    if (!c || typeof c.brief !== 'string' || typeof c.written !== 'string') return null;
    const changes = Array.isArray(c.changes) ? c.changes.filter((x) => typeof x === 'string') : [];
    return { brief: c.brief, changes: changes.slice(-MAX_SAVED_CHANGES), written: c.written, target: c.target === 'video' ? 'video' : 'image' };
  } catch {
    return null;
  }
}

export function saveConvo(storage, convo, target = convo?.target || 'image') {
  try {
    if (convo) {
      storage?.setItem(convoKey(target), JSON.stringify({
        brief: convo.brief, changes: convo.changes.slice(-MAX_SAVED_CHANGES), written: convo.written, target: convo.target || 'image',
      }));
    } else storage?.removeItem(convoKey(target));
  } catch {
    // private mode / quota
  }
}

/** The request body for a change: same writer and pictures, plus the prompt as it is now and the ask. */
export function changeRequestBody({ mode, target, writer, brief, urls, modelName, prompt, ask }) {
  return {
    mode,
    target,
    writer: writer.id,
    model: writer.model,
    brief: brief || '',
    image_urls: urls,
    model_name: modelName || '',
    change: { prompt, ask },
  };
}

/** "Now: Hood up, framing her face. (+1 more, 1 line removed)" or null when nothing moved. */
export function describeChanged(changed) {
  if (!changed || !Array.isArray(changed.added)) return null;
  const extra = [];
  if (changed.more > 0) extra.push(`+${changed.more} more`);
  if (changed.removed > 0) extra.push(`${changed.removed} line${changed.removed === 1 ? '' : 's'} removed`);
  if (!changed.added.length && !extra.length) return null;
  const body = changed.added.length ? changed.added.join(' ') : '(only removals)';
  return `Now: ${body}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

const sentencesOf = (text) =>
  String(text || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);

/**
 * Does the box still hold the prompt this conversation produced (word for word, or hand-edited but
 * keeping at least half its sentences AND those kept sentences still making up at least half of the
 * box)? If not, the trail is hidden and its brief is never sent.
 */
export function convoMatches(convo, prompt) {
  if (!convo || typeof prompt !== 'string' || !prompt.trim()) return false;
  if (prompt === convo.written) return true;
  const was = sentencesOf(convo.written);
  if (!was.length) return false;
  // Counted with repeats (a multiset), so repeating a kept sentence cannot pad the match.
  const now = sentencesOf(prompt);
  const left = new Map();
  for (const x of now) left.set(x, (left.get(x) || 0) + 1);
  let kept = 0;
  for (const x of was) {
    if (left.get(x) > 0) { kept++; left.set(x, left.get(x) - 1); }
  }
  return kept * 2 >= was.length && kept * 2 >= now.length;
}
