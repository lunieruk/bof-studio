// Personas (a name and a face photo) kept on the server's disk, never in the repo (the repo is public).
// BOF_PERSONAS_DIR holds personas.json, e.g. [{"id":"<id>","name":"<Name>","face":"<file>.jpg"}], plus the images.
// No next/* imports; fs is injectable so tests need no real files.

import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { sniffType } from './prompt-writer/images.js';

export const MAX_FACE_BYTES = 8 * 1024 * 1024;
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

/** The valid entries of personas.json, [{id, name, face}]. Empty when unset, missing or broken. */
async function readEntries({ env, fs }) {
  const dir = env.BOF_PERSONAS_DIR;
  if (!dir) return { dir: null, entries: [] };
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(dir, 'personas.json'), 'utf8'));
  } catch {
    return { dir, entries: [] };
  }
  if (!Array.isArray(parsed)) return { dir, entries: [] };
  const seen = new Set();
  const entries = [];
  for (const p of parsed) {
    if (!p || typeof p !== 'object') continue;
    const { id, name, face } = p;
    if (typeof id !== 'string' || !ID_RE.test(id) || seen.has(id)) continue;
    if (typeof name !== 'string' || !name.trim() || name.length > 60) continue;
    if (typeof face !== 'string' || !FILE_RE.test(face) || face.includes('..')) continue;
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
  let buffer;
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > MAX_FACE_BYTES) throw new PersonaError('too_big', 'That persona picture is too big (max 8 MB).', 422);
    buffer = await fs.readFile(file);
  } catch (err) {
    if (err instanceof PersonaError) throw err;
    throw new PersonaError('not_found', 'No such persona.', 404);
  }
  if (buffer.length > MAX_FACE_BYTES) throw new PersonaError('too_big', 'That persona picture is too big (max 8 MB).', 422);
  const mediaType = sniffType(buffer);
  if (!mediaType) throw new PersonaError('bad_image', 'That persona picture is not a JPEG, PNG or WebP.', 422);
  return { buffer, mediaType };
}
