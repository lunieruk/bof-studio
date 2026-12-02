// Browser-side helpers for the "Write prompt" strip. Plain JS, no React, so it can be unit tested.
// The server side lives in lib/bof/prompt-writer/ and is served at /api/bof/prompt.

export const PROMPT_API = '/api/bof/prompt';
export const PERSONAS_API = '/api/bof/personas';
export const PREFS_KEY = 'bof_prompt_writer_prefs';
export const CLIENT_TIMEOUT_MS = 180000;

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
      mode: p.mode === 'stylist' ? 'stylist' : 'write',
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

/** Stylist only: 1 when the attached face is still picture 1, else undefined (the writer decides). */
export function facePictureFor(personaFace, urls) {
  return personaFace?.url && Array.isArray(urls) && urls[0] === personaFace.url ? 1 : undefined;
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
