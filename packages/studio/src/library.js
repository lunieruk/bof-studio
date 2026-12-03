// Client helpers for the Studio library (personas' reference pictures, rooms, templates).
// Pure helpers are unit-tested in tests/libraryClient.test.mjs; fetchers use the same-origin API.

import { OMNI_MODEL_ID, clipContentType } from './libraryAttach.js';

const API = '/api/bof';

export const LIBRARY_ATTACH_EVENT = 'bof:library-attach';
export const SWITCH_TAB_EVENT = 'bof:switch-tab';
// Matches the server: a base64 JSON body must stay under 9 MB, so the picture itself is at most 6.5 MB.
export const MAX_UPLOAD_BYTES = Math.floor(6.5 * 1024 * 1024);
export const MAX_ROOM_NAME = 60;
export const ROOMS_CHANGED_EVENT = 'bof:library-rooms-changed';

const enc = encodeURIComponent;

// ---------- URL builders ----------
export const personaRefsUrl = (id) => `${API}/personas/${enc(id)}/refs`;
export const personaRefImageUrl = (id, ref, thumb = false) =>
  `${API}/personas/${enc(id)}/refs/${enc(ref)}${thumb ? '?thumb=1' : ''}`;
export const roomImageUrl = (id, thumb = false) =>
  `${API}/library/rooms/${enc(id)}/image${thumb ? '?thumb=1' : ''}`;
export const roomsUrl = (status = 'saved') => `${API}/library/rooms?status=${enc(status)}`;
export const roomUrl = (id) => `${API}/library/rooms/${enc(id)}`;
export function templatesUrl({ date, persona } = {}) {
  const q = [];
  if (date) q.push(`date=${enc(date)}`);
  if (persona) q.push(`persona=${enc(persona)}`);
  return `${API}/library/templates${q.length ? `?${q.join('&')}` : ''}`;
}
export const templateUrl = (id) => `${API}/library/templates/${enc(id)}`;
export const templateFileUrl = (id, name) =>
  `${API}/library/templates/${enc(id)}/file/${enc(name)}`;

// ---------- pure helpers ----------
const rank = (p) => (p && p.status === 'retired' ? 1 : 0);

/** Split personas into active (name order) and retired (name order). Missing status = active. */
export function groupPersonas(list) {
  const sorted = (Array.isArray(list) ? list : [])
    .filter((p) => p && p.id)
    .slice()
    .sort((a, b) => rank(a) - rank(b) || String(a.name || a.id).localeCompare(String(b.name || b.id)));
  return {
    active: sorted.filter((p) => rank(p) === 0),
    retired: sorted.filter((p) => rank(p) === 1),
  };
}

const KIND_ORDER = { face: 0, body: 1, eyes: 2, other: 3 };

/** Order refs: default first, then face/body/eyes/other, then label. */
export function sortRefs(refs) {
  return (Array.isArray(refs) ? refs : []).slice().sort((a, b) =>
    (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0)
    || (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9)
    || String(a.label || a.id).localeCompare(String(b.label || b.id), undefined, { numeric: true }));
}

/** Newest rooms first (by addedAt), name as tie-break. */
export function sortRooms(rooms) {
  return (Array.isArray(rooms) ? rooms : []).slice().sort((a, b) =>
    String(b.addedAt || '').localeCompare(String(a.addedAt || ''))
    || String(a.name || '').localeCompare(String(b.name || '')));
}

/** Templates newest date first, then persona, then slot. */
export function sortTemplates(templates) {
  return (Array.isArray(templates) ? templates : []).slice().sort((a, b) =>
    String(b.date || '').localeCompare(String(a.date || ''))
    || String(a.persona || '').localeCompare(String(b.persona || ''))
    || String(a.slot || '').localeCompare(String(b.slot || ''), undefined, { numeric: true }));
}

/** Group sorted templates under their date: [{date, items}]. */
export function groupTemplatesByDate(templates) {
  const out = [];
  for (const t of sortTemplates(templates)) {
    const last = out[out.length - 1];
    if (last && last.date === t.date) last.items.push(t);
    else out.push({ date: t.date, items: [t] });
  }
  return out;
}

/** Distinct persona ids present in a templates list, sorted. */
export function templatePersonas(templates) {
  return [...new Set((Array.isArray(templates) ? templates : []).map((t) => t.persona).filter(Boolean))].sort();
}

/** Approximate decoded byte size of a base64 string (data-URL prefix allowed). */
export function base64Bytes(b64) {
  if (typeof b64 !== 'string') return 0;
  const s = b64.includes(',') && b64.startsWith('data:') ? b64.slice(b64.indexOf(',') + 1) : b64;
  const clean = s.replace(/\s+/g, '');
  if (!clean) return 0;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - pad;
}

/** Strip the data-URL prefix, leaving raw base64. */
export function stripDataUrl(s) {
  return typeof s === 'string' && s.startsWith('data:') ? s.slice(s.indexOf(',') + 1) : s;
}

/** Default room name from a file name: drop extension, tidy separators. */
export function defaultRoomName(fileName) {
  const base = String(fileName || '').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[_-]+/g, ' ').trim();
  return base || 'New room';
}

/** Build the bof:library-attach detail. `pictures` entries need role, src, name. */
export function buildAttachDetail(target, pictures, prompt) {
  const detail = {
    target: target === 'video' ? 'video' : 'image',
    pictures: (pictures || [])
      .filter((p) => p && p.src && p.role)
      .map((p) => {
        const out = { role: p.role, src: p.src, name: p.name || '' };
        if (p.personaId) out.personaId = p.personaId;
        if (p.refId) out.refId = p.refId;
        if (p.roomId) out.roomId = p.roomId;
        return out;
      }),
  };
  if (typeof prompt === 'string' && prompt) detail.prompt = prompt;
  return detail;
}

export function attachPersonaRef(persona, ref, role) {
  return buildAttachDetail('image', [{
    role: role === 'face' ? 'face' : 'ref',
    src: personaRefImageUrl(persona.id, ref.id),
    name: `${persona.name || persona.id} - ${ref.label || ref.id}`,
    personaId: persona.id,
    refId: ref.id,
  }]);
}

export function attachRoom(room) {
  return buildAttachDetail('image', [{
    role: 'room', src: roomImageUrl(room.id), name: room.name || 'Room', roomId: room.id,
  }]);
}

/** Dispatch attach, then switch the shell to the target tab. No-op outside a browser. */
export function sendAttach(detail) {
  if (typeof window === 'undefined') return false;
  window.dispatchEvent(new CustomEvent(LIBRARY_ATTACH_EVENT, { detail }));
  window.dispatchEvent(new CustomEvent(SWITCH_TAB_EVENT, { detail: { tab: detail.target } }));
  return true;
}

/** True when the template can be reopened in Video Studio (Omni model, a source clip, and its pictures all saved in order). */
export function canUseInStudio(template) {
  const st = template && template.studio;
  return Boolean(st && st.model === OMNI_MODEL_ID && typeof st.source === 'string' && st.source && !st.unusable);
}

/** The plain reason a night-shift template cannot be reopened in Studio (sync marked it), or ''. */
export function studioUnusableReason(template) {
  const u = template && template.studio && template.studio.unusable;
  return typeof u === 'string' ? u : '';
}

/** Detail for the bof:library-attach event of a template ("Use in Studio"). */
export function buildTemplateAttachDetail(template) {
  return { target: 'video', template: { id: template.id, studio: template.studio } };
}

/** Dispatch the template attach, then switch to the Video tab. No-op outside a browser. */
export function sendTemplateAttach(template) {
  if (typeof window === 'undefined' || !canUseInStudio(template)) return false;
  window.dispatchEvent(new CustomEvent(LIBRARY_ATTACH_EVENT, { detail: buildTemplateAttachDetail(template) }));
  window.dispatchEvent(new CustomEvent(SWITCH_TAB_EVENT, { detail: { tab: 'video' } }));
  return true;
}

/** Pull { clip, seconds, width, height } out of the POST /api/bof/clips answer; throws a plain message when it is off. */
export function parseClipResponse(body) {
  const clip = body && typeof body.clip === 'string' ? body.clip : '';
  if (!/^\/api\/bof\/clips\/[A-Za-z0-9._-]+$/.test(clip)) throw new Error('The server did not accept the clip.');
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { clip, seconds: num(body.seconds), width: num(body.width), height: num(body.height) };
}

/** Upload a clip as a raw body with progress (0..1). Resolves to parseClipResponse's result. Browser only. */
export function uploadClip(file, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const type = clipContentType(file);
    if (!type) { reject(new Error('The source clip must be an mp4 or mov file.')); return; }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API}/clips`);
    xhr.setRequestHeader('Content-Type', type);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onerror = () => reject(new Error('Network error while uploading the clip.'));
    xhr.onabort = () => reject(new Error('Upload cancelled.'));
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(body?.error?.message || `Clip upload failed (${xhr.status}).`));
        return;
      }
      try { resolve(parseClipResponse(body)); } catch (e) { reject(e); }
    };
    if (signal) signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

export function verdictTone(klass) {
  const k = String(klass || '').toLowerCase();
  if (/^(pass|ok|good|usable|approved|a$)/.test(k)) return 'good';
  if (/^(fail|bad|reject|d$|e$)/.test(k)) return 'bad';
  return k ? 'warn' : 'none';
}

// ---------- fetchers ----------
export class LibraryError extends Error {
  constructor(message, status, code) { super(message); this.status = status; this.code = code; }
}

async function request(url, opts) {
  let res;
  try { res = await fetch(url, opts); } catch (e) { throw new LibraryError('Network error', 0, 'network'); }
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    throw new LibraryError(body?.error?.message || `Request failed (${res.status})`, res.status, body?.error?.code);
  }
  return body || {};
}

const jsonOpts = (method, body) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export const fetchPersonas = async () => (await request(`${API}/personas?all=1`)).personas || [];
export const fetchPersonaRefs = (id) => request(personaRefsUrl(id));
export const fetchRooms = async (status = 'saved') => (await request(roomsUrl(status))).rooms || [];
/** Tell other parts of the page (the room chip) that the room list changed. No-op outside a browser. */
export function notifyRoomsChanged() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(ROOMS_CHANGED_EVENT));
  }
}
const changed = (v) => { notifyRoomsChanged(); return v; };
export const uploadRoom = async ({ name, imageBase64, note }) =>
  changed((await request(`${API}/library/rooms`, jsonOpts('POST', { name, imageBase64: stripDataUrl(imageBase64), note }))).room);
export const patchRoom = async (id, patch) => changed((await request(roomUrl(id), jsonOpts('PATCH', patch))).room);
export const deleteRoom = async (id) => changed(await request(roomUrl(id), jsonOpts('DELETE', {})));
export const fetchTemplates = (filters) => request(templatesUrl(filters));
export const fetchTemplate = async (id) => (await request(templateUrl(id))).template;

/** Read a File as raw base64 (browser only). */
export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(stripDataUrl(String(r.result)));
    r.onerror = () => reject(new Error('Could not read file'));
    r.readAsDataURL(file);
  });
}
