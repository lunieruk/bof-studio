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
  try {
    const s = await (deps.statfs || fs.statfs)(dir);
    if (Number(s.bavail) * Number(s.bsize) < MIN_FREE_BYTES) throw err('The server is low on disk space.', 507);
  } catch (e) {
    if (e instanceof ProviderError) throw e;
  }
  if ((await dirSize(dir, fs)) + (Number.isFinite(contentLength) ? contentLength : 0) > MAX_CLIPS_DIR_BYTES) throw err('Too many clips are waiting; try again later.', 507);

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
    try { out.destroy(); } catch {}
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
