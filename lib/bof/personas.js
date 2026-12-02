// Personas (a name and a face photo) kept on the server's disk, never in the repo (the repo is public).
// BOF_PERSONAS_DIR holds personas.json, e.g. [{"id":"<id>","name":"<Name>","face":"<file>.jpg"}], plus the images.
// When BOF_LIBRARY_DIR is set, library personas (lib/bof/library) are merged in by id; a persona that is in
// BOF_PERSONAS_DIR keeps its folder face exactly as before.
// No next/* imports; fs is injectable so tests need no real files.

import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { sniffType } from './prompt-writer/images.js';
import { readRegularFile, libraryRoot, LibraryError } from './library/safeFile.js';
import { listLibraryPersonas, readPersonaRecord, readPersonaRef } from './library/personas.js';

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

/**
 * [{id, name, status, refCount}] for the picker: the union of BOF_PERSONAS_DIR entries and library personas, by id.
 * Neither list hides the other; an id in both keeps the folder's name and counts as active (its face is the folder's).
 * Retired library personas are left out unless all is true. Never throws.
 */
export async function listPersonas({ env = process.env, fs = fsPromises, all = false } = {}) {
  const { entries } = await readEntries({ env, fs });
  const out = new Map(entries.map(({ id, name }) => [id, { id, name, status: 'active', refCount: 1 }]));
  if (libraryRoot(env)) {
    try {
      for (const p of await listLibraryPersonas({ env, fs })) {
        const have = out.get(p.id);
        if (have) have.refCount = p.refCount;
        else out.set(p.id, p);
      }
    } catch {
      // the folder's list still answers
    }
  }
  return [...out.values()].filter((p) => all || p.status !== 'retired');
}

/**
 * { buffer, mediaType } for one persona's face. A persona in BOF_PERSONAS_DIR is served from its folder file exactly
 * as before; only a library-only persona gets the library's default reference. Throws PersonaError (404 unknown, 422 not a usable image).
 */
export async function readPersonaFace(id, { env = process.env, fs = fsPromises } = {}) {
  const inFolder = typeof id === 'string' && ID_RE.test(id) && (await readEntries({ env, fs })).entries.some((e) => e.id === id);
  if (!inFolder && libraryRoot(env) && (await readPersonaRecord(id, { env, fs }))) {
    try {
      return await readPersonaRef(id, undefined, { env, fs });
    } catch (err) {
      if (err instanceof LibraryError) throw new PersonaError(err.code, err.message, err.status);
      throw err;
    }
  }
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
