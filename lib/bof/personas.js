// Personas (a name and a face photo) kept on the server's disk, never in the repo (the repo is public).
// BOF_PERSONAS_DIR holds personas.json, e.g. [{"id":"<id>","name":"<Name>","face":"<file>.jpg"}], plus the images.
// No next/* imports; fs is injectable so tests need no real files.

import { promises as fsPromises, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { sniffType } from './prompt-writer/images.js';

export const MAX_FACE_BYTES = 8 * 1024 * 1024;
export const MAX_JSON_BYTES = 64 * 1024;
export const ID_RE = /^[a-z0-9-]{1,32}$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export class PersonaError extends Error {
  constructor(code, message, status = 404) {
    super(message);
    this.name = 'PersonaError';
    this.code = code;
    this.status = status;
  }
}

// Never logs file contents or full paths: only the directory's base name.
function warn(dir, msg) {
  console.warn(`[personas] ${path.basename(String(dir))}: ${msg}`);
}

/**
 * Read a regular file safely: lstat (no symlinks), open once with O_NOFOLLOW, fstat the handle,
 * read at most max+1 bytes through it. Throws Error with code 'too_big' or 'not_regular' (or the fs error).
 */
async function readRegularFile(fs, file, max) {
  let handle;
  try {
    const ls = await fs.lstat(file);
    if (!ls.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not_regular' });
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const st = await handle.stat();
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not_regular' });
    if (st.size > max) throw Object.assign(new Error('too big'), { code: 'too_big' });
    const buf = Buffer.alloc(max + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > max) throw Object.assign(new Error('too big'), { code: 'too_big' });
    return buf.subarray(0, total);
  } finally {
    try { await handle?.close(); } catch {}
  }
}

/** The valid entries of personas.json, [{id, name, face}]. Empty when unset, missing or broken. */
async function readEntries({ env, fs }) {
  const dir = env.BOF_PERSONAS_DIR;
  if (!dir) return { dir: null, entries: [] };
  let parsed;
  try {
    parsed = JSON.parse((await readRegularFile(fs, path.join(dir, 'personas.json'), MAX_JSON_BYTES)).toString('utf8'));
  } catch (err) {
    warn(dir, `personas.json could not be read or parsed (${err?.code || err?.name || 'error'})`);
    return { dir, entries: [] };
  }
  if (!Array.isArray(parsed)) {
    warn(dir, 'personas.json is not a list');
    return { dir, entries: [] };
  }
  const seen = new Set();
  const entries = [];
  for (const [i, p] of parsed.entries()) {
    const skip = (why) => warn(dir, `entry ${i} skipped: ${why}`);
    if (!p || typeof p !== 'object') { skip('not an object'); continue; }
    const { id, name, face } = p;
    if (typeof id !== 'string' || !ID_RE.test(id)) { skip('invalid id'); continue; }
    if (seen.has(id)) { skip('duplicate id'); continue; }
    if (typeof name !== 'string' || !name.trim() || name.length > 60) { skip('invalid name'); continue; }
    if (typeof face !== 'string' || !FILE_RE.test(face) || face.includes('..')) { skip('invalid face file name'); continue; }
    seen.add(id);
    entries.push({ id, name: name.trim(), face });
  }
  return { dir, entries };
}

/** [{id, name}] for the picker. Never throws; no env or no file means an empty list. */
export async function listPersonas({ env = process.env, fs = fsPromises } = {}) {
  const { entries } = await readEntries({ env, fs });
  return entries.map(({ id, name }) => ({ id, name }));
}

/** { buffer, mediaType } for one persona's face. Throws PersonaError (404 unknown, 422 not a usable image). */
export async function readPersonaFace(id, { env = process.env, fs = fsPromises } = {}) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new PersonaError('not_found', 'No such persona.', 404);
  const { dir, entries } = await readEntries({ env, fs });
  const entry = entries.find((e) => e.id === id);
  if (!entry || !dir) throw new PersonaError('not_found', 'No such persona.', 404);
  const root = path.resolve(dir);
  const file = path.resolve(root, entry.face);
  if (path.dirname(file) !== root) throw new PersonaError('not_found', 'No such persona.', 404);
  const tooBig = () => new PersonaError('too_big', 'That persona picture is too big (max 8 MB).', 422);
  let buffer;
  try {
    buffer = await readRegularFile(fs, file, MAX_FACE_BYTES);
  } catch (err) {
    if (err?.code === 'too_big') throw tooBig();
    throw new PersonaError('not_found', 'No such persona.', 404);
  }
  const mediaType = sniffType(buffer);
  if (!mediaType) throw new PersonaError('bad_image', 'That persona picture is not a JPEG, PNG or WebP.', 422);
  return { buffer, mediaType };
}
