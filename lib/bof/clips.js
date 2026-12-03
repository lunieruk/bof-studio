// Uploaded source clips: a phone clip is too big for the studio's JSON upload, so it is streamed here as the raw body.
// POST /api/bof/clips (Content-Type video/mp4 or video/quicktime) writes <mediaDir>/clips/<id>.mp4 while counting bytes
// (60 MB cap enforced as the bytes arrive, not from the header), checks it is a real video, and returns its link.
// Clips older than 24 hours are deleted on the next upload.

import { promises as fsp, createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProviderError } from './errors.js';
import { MAX_CLIP_DOWNLOAD_BYTES, clipsDir, probeClip } from './omni.js';
import { openRegularFile } from './library/safeFile.js';

export const MAX_CLIP_BYTES = MAX_CLIP_DOWNLOAD_BYTES; // 60 MB
export const CLIP_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_FREE_BYTES = 300 * 1024 * 1024;
export const MAX_CLIPS_DIR_BYTES = 600 * 1024 * 1024;
export const MAX_CONCURRENT_UPLOADS = 2;

// Capacity promised to uploads that are still arriving: bytes and count. Only ever changed synchronously, so the
// check-and-reserve below cannot be raced by two requests; released in a finally on every way out.
const uploads = globalThis.__bofClipUploads || (globalThis.__bofClipUploads = { active: 0, reserved: 0 });
export const clipUploadState = () => ({ ...uploads });
// One in-process lock around "measure capacity, then reserve" and every release, so two uploads can never both read the same
// stale snapshot (each seeing room that the other is about to take). Shared across module reloads like the counters.
const capGate = globalThis.__bofClipGate || (globalThis.__bofClipGate = { tail: Promise.resolve() });
function underCapacityLock(fn) {
  const run = capGate.tail.then(fn, fn);
  capGate.tail = run.then(() => {}, () => {});
  return run;
}
const mb = (n) => `${Math.round(n / (1024 * 1024))} MB`;
export const CLIP_TYPES = new Set(['video/mp4', 'video/quicktime']);
export const CLIP_NAME_RE = /^[0-9a-f]{32}\.mp4$/;

const err = (msg, status) => new ProviderError(msg, status);

/** Delete clips (and half-written .part files) older than ttlMs. Returns how many were removed. */
export async function cleanOldClips(mediaDir, { now = Date.now(), ttlMs = CLIP_TTL_MS, fs = fsp } = {}) {
  const dir = clipsDir(mediaDir);
  let names;
  try { names = await fs.readdir(dir); } catch { return 0; }
  let removed = 0;
  for (const n of names) {
    if (!/^[0-9a-f]{32}\.(mp4|part)$/.test(n)) continue;
    const p = path.join(dir, n);
    try {
      const st = await fs.lstat(p);
      if (st.isFile() && now - st.mtimeMs > ttlMs) { await fs.rm(p, { force: true }); removed++; }
    } catch {}
  }
  return removed;
}

async function dirSize(dir, fs) {
  let total = 0;
  try {
    for (const n of await fs.readdir(dir)) {
      try { const st = await fs.lstat(path.join(dir, n)); if (st.isFile()) total += st.size; } catch {}
    }
  } catch {}
  return total;
}

/**
 * Save a request body stream as a clip. deps: { mediaDir, run (ffprobe runner), now, fs, statfs, maxBytes }.
 * Returns { clip: "/api/bof/clips/<id>.mp4", seconds, width, height }.
 */
export async function saveClip(stream, { contentType, contentLength }, deps = {}) {
  const mediaDir = deps.mediaDir;
  const fs = deps.fs || fsp;
  const max = deps.maxBytes || MAX_CLIP_BYTES;
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!CLIP_TYPES.has(type)) throw err('Send the clip as video/mp4 or video/quicktime.', 415);
  if (Number.isFinite(contentLength) && contentLength > max) throw err('That clip is over 60 MB.', 413);
  if (!stream) throw err('The clip was empty.', 400);

  const dir = clipsDir(mediaDir);
  await fs.mkdir(dir, { recursive: true });
  await cleanOldClips(mediaDir, { now: deps.now, fs });
  const ask = Number.isFinite(contentLength) ? Math.min(contentLength, max) : max;
  const limit = deps.maxClipsDirBytes || MAX_CLIPS_DIR_BYTES;
  const minFree = deps.minFreeBytes ?? MIN_FREE_BYTES;
  // Snapshot (disk free, folder size) and reservation happen inside one lock: the snapshot is taken while no other upload can
  // reserve, and the reservation is made before the lock opens again. The stream is then held to what it reserved.
  await underCapacityLock(async () => {
    let freeBytes = Infinity;
    try {
      const s = await (deps.statfs || fs.statfs)(dir);
      freeBytes = Number(s.bavail) * Number(s.bsize);
    } catch {}
    const used = await dirSize(dir, fs);
    if (uploads.active >= MAX_CONCURRENT_UPLOADS) throw err('Two clips are already uploading. Try again in a moment.', 429);
    if (used + uploads.reserved + ask > limit) {
      throw err(`No room for this clip: ${mb(used)} of ${mb(limit)} is used by saved clips and ${mb(uploads.reserved)} is reserved by uploads in progress. Try again later.`, 507);
    }
    if (freeBytes - uploads.reserved - ask < minFree) {
      throw err(`The server is low on disk space (${mb(freeBytes)} free, ${mb(uploads.reserved)} reserved by uploads in progress, ${mb(minFree)} must stay free).`, 507);
    }
    uploads.active += 1;
    uploads.reserved += ask;
  });
  try {
    return await streamClip(stream, { dir, mediaDir, fs, max: Math.min(max, ask), deps });
  } finally {
    await underCapacityLock(async () => {
      uploads.active -= 1;
      uploads.reserved -= ask;
    });
  }
}

async function streamClip(stream, { dir, fs, max, deps }) {
  const id = crypto.randomBytes(16).toString('hex');
  const part = path.join(dir, `${id}.part`);
  const final = path.join(dir, `${id}.mp4`);
  const out = (deps.createWriteStream || createWriteStream)(part, { flags: 'wx', mode: 0o600 });
  let bytes = 0;
  try {
    const reader = typeof stream.getReader === 'function' ? stream.getReader() : null;
    const failed = new Promise((_, rej) => out.once('error', rej));
    failed.catch(() => {});
    const write = (chunk) => new Promise((res, rej) => { out.write(chunk, (e) => (e ? rej(e) : res())); });
    if (reader) {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), failed]);
        if (done) break;
        bytes += value.length;
        if (bytes > max) { try { await reader.cancel(); } catch {} throw err('That clip is over 60 MB.', 413); }
        await write(value);
      }
    } else {
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > max) throw err('That clip is over 60 MB.', 413);
        await write(chunk);
      }
    }
    await new Promise((res, rej) => { out.end((e) => (e ? rej(e) : res())); });
    if (bytes === 0) throw err('The clip was empty.', 400);
    const info = await probeClip(part, { run: deps.run });
    await fs.rename(part, final);
    return { clip: `/api/bof/clips/${id}.mp4`, seconds: Math.round(info.seconds * 10) / 10, width: info.width, height: info.height };
  } catch (e) {
    // Wait for the file to be closed first: destroying a stream whose open has not finished would let the file appear after the rm.
    await new Promise((res) => { if (out.closed) { res(); return; } out.once('close', res); try { out.destroy(); } catch { res(); } });
    await fs.rm(part, { force: true }).catch(() => {});
    throw e;
  }
}

/** { handle, size } for GET /api/bof/clips/<name>; 404-style throw for anything that is not one of our clip names. */
export async function openClip(mediaDir, name, fs = fsp) {
  if (typeof name !== 'string' || !CLIP_NAME_RE.test(name)) throw err('No such clip.', 404);
  try {
    return await openRegularFile(fs, path.resolve(mediaDir), path.join(clipsDir(mediaDir), name), MAX_CLIP_BYTES);
  } catch {
    throw err('No such clip.', 404);
  }
}
