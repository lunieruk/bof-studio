// Library rooms: rooms/<id>/room.json + img.jpg + thumb.jpg. Rooms start "waiting" (imported) or "saved"
// (made or uploaded by Haris). Delete is a soft delete into rooms/.trash and a line in rooms/.removed.json,
// so the sync script never brings a removed room back.

import crypto from 'node:crypto';
import path from 'node:path';
import { sniffType, isAllowedUrl } from '../prompt-writer/images.js';
import { processImage, MAX_UPLOAD_BYTES, MAX_SOURCE_BYTES } from './image.js';
import {
  ID_RE, LibraryError, assertNoSymlinks, atomicWriteJson, defaultFs, dirBytes, libraryRoot, readJsonFile, readRegularFile, resolveInside, warn, withLibraryLock,
} from './safeFile.js';

export const MAX_ROOMS = 500;
export const MAX_NAME = 60;
export const MAX_NOTE = 280;
export const DEFAULT_MAX_BYTES = 600 * 1024 * 1024;
export const MIN_FREE_BYTES = 300 * 1024 * 1024;
const MEDIA_FILE_RE = /^bof-[0-9a-f-]{36}-\d{1,3}\.(png|jpg|jpeg|webp)$/;
const STATUSES = new Set(['saved', 'waiting']);
const FETCH_TIMEOUT_MS = 10000;

function need(env) {
  const root = libraryRoot(env);
  if (!root) throw new LibraryError('library_off', 'The library is not set up on this server.', 404);
  return root;
}

function cleanName(v) {
  if (typeof v !== 'string' || !v.trim()) throw new LibraryError('bad_request', 'Give the room a name.', 400);
  const name = v.replace(/\s+/g, ' ').trim();
  if (name.length > MAX_NAME) throw new LibraryError('bad_request', `A room name is at most ${MAX_NAME} characters.`, 400);
  return name;
}

function cleanNote(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' || v.length > MAX_NOTE) throw new LibraryError('bad_request', `A note is at most ${MAX_NOTE} characters.`, 400);
  return v.trim();
}

/** The public shape of room.json (no userEdited flag, no import source path). */
function publicRoom(j) {
  return {
    id: j.id,
    name: j.name,
    status: STATUSES.has(j.status) ? j.status : 'waiting',
    kind: j.kind === 'mirror' ? 'mirror' : 'room',
    account: typeof j.account === 'string' ? j.account : '',
    persona: typeof j.persona === 'string' ? j.persona : '',
    source: { type: ['import', 'upload', 'studio'].includes(j.source?.type) ? j.source.type : 'import', date: typeof j.source?.date === 'string' ? j.source.date : '' },
    note: typeof j.note === 'string' ? j.note : '',
    addedAt: typeof j.addedAt === 'string' ? j.addedAt : '',
  };
}

async function readRoomJson(id, { env, fs }) {
  const root = need(env);
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  const file = resolveInside(root, 'rooms', id, 'room.json');
  if (!file) return null;
  const j = await readJsonFile(fs, file, undefined, root);
  if (!j || typeof j !== 'object' || j.id !== id || typeof j.name !== 'string') return null;
  return j;
}

/** [{room}] filtered by status ('saved' default, 'waiting', 'all'), newest first. */
export async function listRooms({ status = 'saved', env = process.env, fs = defaultFs } = {}) {
  const root = libraryRoot(env);
  if (!root) return [];
  const want = status === 'all' || STATUSES.has(status) ? status : 'saved';
  let names;
  try { names = await fs.readdir(path.join(root, 'rooms')); } catch { return []; }
  const out = [];
  for (const n of names.slice(0, MAX_ROOMS * 2)) {
    if (!ID_RE.test(n)) continue;
    const j = await readRoomJson(n, { env, fs });
    if (!j) { warn(path.join(root, 'rooms', n), 'room skipped'); continue; }
    const r = publicRoom(j);
    if (want === 'all' || r.status === want) out.push(r);
  }
  out.sort((a, b) => (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : a.name.localeCompare(b.name)));
  return out;
}

/** Bytes of one room's picture (or thumbnail; falls back to the full image). */
export async function readRoomImage(id, { thumb = false, env = process.env, fs = defaultFs } = {}) {
  const root = need(env);
  const notFound = () => new LibraryError('not_found', 'No such room.', 404);
  if (!(await readRoomJson(id, { env, fs }))) throw notFound();
  const tryRead = async (name) => {
    const file = resolveInside(root, 'rooms', id, name);
    if (!file) return null;
    try { return await readRegularFile(fs, file, 8 * 1024 * 1024, root); } catch { return null; }
  };
  let buffer = thumb ? await tryRead('thumb.jpg') : null;
  if (!buffer) buffer = await tryRead('img.jpg');
  if (!buffer) throw notFound();
  const mediaType = sniffType(buffer);
  if (!mediaType) throw new LibraryError('bad_image', 'That picture is not a JPEG, PNG or WebP.', 422);
  return { buffer, mediaType };
}

async function checkRoomForWrite(root, { fs, statfs, maxBytes }) {
  let count = 0;
  try { count = (await fs.readdir(path.join(root, 'rooms'))).filter((n) => ID_RE.test(n)).length; } catch {}
  if (count >= MAX_ROOMS) throw new LibraryError('room_limit', `The library holds at most ${MAX_ROOMS} rooms.`, 507);
  if ((await dirBytes(fs, root)) >= maxBytes) throw new LibraryError('library_full', 'The library is full.', 507);
  try {
    const s = await (statfs || fs.statfs)(root);
    if (Number(s.bavail) * Number(s.bsize) < MIN_FREE_BYTES) {
      throw new LibraryError('disk_low', 'The server disk is nearly full, so nothing can be added right now.', 507);
    }
  } catch (err) {
    if (err instanceof LibraryError) throw err;
    // statfs unavailable: do not block on a missing measurement
  }
}

async function readLimitedBody(res, limit) {
  const len = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(len) && len > limit) return null;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) { try { await reader.cancel(); } catch {} return null; }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > limit ? null : buf;
}

async function sourceBytes(body, { env, fs, fetch }) {
  const given = ['imageBase64', 'mediaFile', 'url'].filter((k) => body[k] !== undefined && body[k] !== null && body[k] !== '');
  if (given.length !== 1) throw new LibraryError('bad_request', 'Send exactly one of imageBase64, mediaFile or url.', 400);
  const key = given[0];
  const v = body[key];
  if (typeof v !== 'string') throw new LibraryError('bad_request', `${key} must be text.`, 400);
  if (key === 'imageBase64') {
    const b64 = v.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
    if (b64.length > Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4) throw new LibraryError('too_big', 'That picture is too big (max 6.5 MB).', 413);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new LibraryError('bad_request', 'The picture was not valid base64.', 400);
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > MAX_UPLOAD_BYTES) throw new LibraryError('too_big', 'That picture is too big (max 6.5 MB).', 413);
    return { buf, type: 'upload' };
  }
  if (key === 'mediaFile') {
    if (!MEDIA_FILE_RE.test(v)) throw new LibraryError('bad_request', 'That is not a Studio result file.', 400);
    const dir = env.BOF_STUDIO_MEDIA_DIR || path.join(process.cwd(), '.bof-media');
    const file = resolveInside(dir, v);
    if (!file) throw new LibraryError('bad_request', 'That is not a Studio result file.', 400);
    try {
      return { buf: await readRegularFile(fs, file, MAX_SOURCE_BYTES, dir), type: 'studio' };
    } catch (err) {
      if (err?.code === 'too_big') throw new LibraryError('too_big', 'That picture is too big (max 12 MB).', 413);
      throw new LibraryError('bad_request', 'That Studio result could not be found.', 400);
    }
  }
  if (!isAllowedUrl(v, env)) throw new LibraryError('bad_request', 'That address is not an allowed picture source.', 400);
  let res;
  try {
    res = await fetch(v, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw new LibraryError('bad_request', 'That picture could not be fetched.', 400);
  }
  if (!res || !res.ok) throw new LibraryError('bad_request', 'That picture could not be fetched.', 400);
  const buf = await readLimitedBody(res, MAX_SOURCE_BYTES);
  if (!buf) throw new LibraryError('too_big', 'That picture is too big (max 12 MB).', 413);
  return { buf, type: 'upload' };
}

/**
 * Create a saved room from { name, note?, imageBase64 | mediaFile | url }. Returns the public room.
 * deps: { env, fs, fetch, loadSharp, statfs, now, maxBytes }
 */
export async function createRoom(body, deps = {}) {
  const env = deps.env || process.env;
  const fs = deps.fs || defaultFs;
  const root = need(env);
  if (!body || typeof body !== 'object') throw new LibraryError('bad_request', 'Send a JSON object.', 400);
  const name = cleanName(body.name);
  const note = cleanNote(body.note);
  const maxBytes = deps.maxBytes || Number(env.BOF_LIBRARY_MAX_BYTES) || DEFAULT_MAX_BYTES;
  await checkRoomForWrite(root, { fs, statfs: deps.statfs, maxBytes });
  const { buf, type } = await sourceBytes(body, { env, fs, fetch: deps.fetch || globalThis.fetch });
  const { full, thumb } = await processImage(buf, { loadSharp: deps.loadSharp });
  const id = `${type === 'studio' ? 'st' : 'up'}-${crypto.randomBytes(6).toString('hex')}`;
  const now = (deps.now ? deps.now() : new Date()).toISOString();
  const room = {
    id, name, status: 'saved', kind: 'room', account: '', persona: '',
    source: { type, from: '', date: now.slice(0, 10) }, note, addedAt: now, userEdited: true,
  };
  const roomsDir = path.join(root, 'rooms');
  const tmp = path.join(roomsDir, `.tmp-${id}`);
  await withLibraryLock(fs, root, async () => {
    await assertNoSymlinks(fs, root, path.join(roomsDir, id));
    try {
      await fs.mkdir(tmp, { recursive: true });
      await fs.writeFile(path.join(tmp, 'img.jpg'), full);
      await fs.writeFile(path.join(tmp, 'thumb.jpg'), thumb);
      await fs.writeFile(path.join(tmp, 'room.json'), JSON.stringify(room, null, 2));
      await fs.rename(tmp, path.join(roomsDir, id));
    } catch (err) {
      try { await fs.rm(tmp, { recursive: true, force: true }); } catch {}
      throw err;
    }
  }, deps.lock);
  return publicRoom(room);
}

/** Change status, name or note; marks the room userEdited so the sync never overwrites it. */
export async function patchRoom(id, patch, { env = process.env, fs = defaultFs, now, lock } = {}) {
  const root = need(env);
  if (!patch || typeof patch !== 'object') throw new LibraryError('bad_request', 'Send a JSON object.', 400);
  return withLibraryLock(fs, root, async () => {
    const j = await readRoomJson(id, { env, fs });
    if (!j) throw new LibraryError('not_found', 'No such room.', 404);
    if (patch.status !== undefined) {
      if (!STATUSES.has(patch.status)) throw new LibraryError('bad_request', 'Status must be saved or waiting.', 400);
      j.status = patch.status;
    }
    if (patch.name !== undefined) j.name = cleanName(patch.name);
    if (patch.note !== undefined) j.note = cleanNote(patch.note);
    j.userEdited = true;
    j.editedAt = (now ? now() : new Date()).toISOString();
    await atomicWriteJson(fs, resolveInside(root, 'rooms', id, 'room.json'), j);
    return publicRoom(j);
  }, lock);
}

/**
 * Soft delete. The id goes into rooms/.removed.json FIRST (so a crash or a racing sync can never bring the room
 * back), then the folder moves to rooms/.trash. If the move fails the tombstone is taken back out again.
 */
export async function deleteRoom(id, { env = process.env, fs = defaultFs, now, lock } = {}) {
  const root = need(env);
  return withLibraryLock(fs, root, async () => {
    const j = await readRoomJson(id, { env, fs });
    if (!j) throw new LibraryError('not_found', 'No such room.', 404);
    const roomsDir = path.join(root, 'rooms');
    const trash = path.join(roomsDir, '.trash');
    await assertNoSymlinks(fs, root, trash);
    const file = path.join(roomsDir, '.removed.json');
    const list = await readJsonFile(fs, file, undefined, root);
    const ids = Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
    const added = !ids.includes(id);
    if (added) {
      ids.push(id);
      await atomicWriteJson(fs, file, ids);
    }
    try {
      await fs.mkdir(trash, { recursive: true });
      const stamp = (now ? now() : new Date()).getTime();
      await fs.rename(resolveInside(root, 'rooms', id), path.join(trash, `${id}-${stamp}`));
    } catch (err) {
      if (added) {
        try { await atomicWriteJson(fs, file, ids.filter((x) => x !== id)); } catch {}
      }
      throw err;
    }
    return { ok: true };
  }, lock);
}
