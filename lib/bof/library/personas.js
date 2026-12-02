// Library personas: personas/<id>/persona.json plus img/<refId>.jpg and thumb/<refId>.jpg.
// Read-only here; the sync script fills them. File names come from validated ids, never from JSON paths.

import path from 'node:path';
import { sniffType } from '../prompt-writer/images.js';
import { ID_RE, LibraryError, defaultFs, libraryRoot, readJsonFile, readRegularFile, resolveInside, warn } from './safeFile.js';

export const MAX_REF_BYTES = 8 * 1024 * 1024;
const KINDS = new Set(['face', 'body', 'eyes', 'other']);
const SETS = new Set(['render', 'pack']);
const MAX_PERSONAS = 200;
const MAX_REFS = 200;

function cleanRef(r, defaultRef) {
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !ID_RE.test(r.id)) return null;
  return {
    id: r.id,
    kind: KINDS.has(r.kind) ? r.kind : 'other',
    set: SETS.has(r.set) ? r.set : 'pack',
    label: typeof r.label === 'string' ? r.label.slice(0, 80) : r.id,
    isDefault: r.id === defaultRef,
  };
}

/** The cleaned persona.json for one id, or null. */
export async function readPersonaRecord(id, { env = process.env, fs = defaultFs } = {}) {
  const root = libraryRoot(env);
  if (!root || typeof id !== 'string' || !ID_RE.test(id)) return null;
  const file = resolveInside(root, 'personas', id, 'persona.json');
  if (!file) return null;
  const j = await readJsonFile(fs, file, undefined, root);
  if (!j || typeof j !== 'object' || j.id !== id) return null;
  if (typeof j.name !== 'string' || !j.name.trim() || j.name.length > 60) return null;
  const refs = (Array.isArray(j.refs) ? j.refs : []).slice(0, MAX_REFS);
  const seen = new Set();
  const clean = [];
  for (const r of refs) {
    const c = cleanRef(r, typeof j.defaultRef === 'string' ? j.defaultRef : null);
    if (c && !seen.has(c.id)) { seen.add(c.id); clean.push(c); }
  }
  let defaultRef = typeof j.defaultRef === 'string' && seen.has(j.defaultRef) ? j.defaultRef : clean[0]?.id || null;
  for (const c of clean) c.isDefault = c.id === defaultRef;
  return {
    id,
    name: j.name.trim(),
    status: j.status === 'retired' ? 'retired' : 'active',
    defaultRef,
    refs: clean,
  };
}

/** [{id, name, status, refCount}] for every library persona. Empty when the library is off. */
export async function listLibraryPersonas({ env = process.env, fs = defaultFs } = {}) {
  const root = libraryRoot(env);
  if (!root) return [];
  let names;
  try { names = await fs.readdir(path.join(root, 'personas')); } catch { return []; }
  const out = [];
  for (const n of names.slice(0, MAX_PERSONAS)) {
    if (!ID_RE.test(n)) continue;
    const p = await readPersonaRecord(n, { env, fs });
    if (!p) { warn(path.join(root, 'personas', n), 'persona skipped'); continue; }
    out.push({ id: p.id, name: p.name, status: p.status, refCount: p.refs.length });
  }
  out.sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'active' ? -1 : 1));
  return out;
}

/** { persona:{id,name,status}, refs:[...] } or throws LibraryError 404. */
export async function listPersonaRefs(id, deps = {}) {
  const p = await readPersonaRecord(id, deps);
  if (!p) throw new LibraryError('not_found', 'No such persona.', 404);
  return { persona: { id: p.id, name: p.name, status: p.status }, refs: p.refs };
}

/** { buffer, mediaType } for one reference picture (or its thumbnail; falls back to the full image). */
export async function readPersonaRef(id, refId, { thumb = false, env = process.env, fs = defaultFs } = {}) {
  const notFound = () => new LibraryError('not_found', 'No such picture.', 404);
  const p = await readPersonaRecord(id, { env, fs });
  if (!p) throw notFound();
  const target = refId === undefined || refId === null ? p.defaultRef : refId;
  if (typeof target !== 'string' || !ID_RE.test(target) || !p.refs.some((r) => r.id === target)) throw notFound();
  const root = libraryRoot(env);
  const tryRead = async (folder) => {
    const file = resolveInside(root, 'personas', id, folder, `${target}.jpg`);
    if (!file) return null;
    try { return await readRegularFile(fs, file, MAX_REF_BYTES, root); } catch (err) {
      if (err?.code === 'too_big') throw new LibraryError('too_big', 'That picture is too big (max 8 MB).', 422);
      return null;
    }
  };
  let buffer = thumb ? await tryRead('thumb') : null;
  if (!buffer) buffer = await tryRead('img');
  if (!buffer) throw notFound();
  const mediaType = sniffType(buffer);
  if (!mediaType) throw new LibraryError('bad_image', 'That picture is not a JPEG, PNG or WebP.', 422);
  return { buffer, mediaType };
}
