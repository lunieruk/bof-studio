// Safe disk helpers for the Studio library: no-symlink size-capped reads, atomic writes, path checks.
// No next/* imports; fs is injectable. Logs show base names only, never full paths.

import { promises as fsPromises, constants as fsConstants } from 'node:fs';
import path from 'node:path';

export const ID_RE = /^[a-z0-9-]{1,48}$/;
export const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const MAX_JSON_BYTES = 256 * 1024;

export class LibraryError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'LibraryError';
    this.code = code;
    this.status = status;
  }
}

export function warn(where, msg) {
  console.warn(`[library] ${path.basename(String(where))}: ${msg}`);
}

/** The library root from the environment, or null when the library is switched off. */
export function libraryRoot(env = process.env) {
  const dir = env.BOF_LIBRARY_DIR;
  return typeof dir === 'string' && dir.trim() ? path.resolve(dir) : null;
}

/** path.resolve(root, ...parts), or null when the result is not directly or deeply inside root. */
export function resolveInside(root, ...parts) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  if (target === base || !target.startsWith(base + path.sep)) return null;
  return target;
}

/**
 * Read a regular file safely: lstat (no symlinks), open once with O_NOFOLLOW, fstat the handle,
 * read at most max+1 bytes through it. Throws Error with code 'too_big' or 'not_regular' (or the fs error).
 */
export async function readRegularFile(fs, file, max) {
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

/** Parsed JSON from a regular file, or null when missing, too big, not a file or not JSON. */
export async function readJsonFile(fs, file, max = MAX_JSON_BYTES) {
  try {
    return JSON.parse((await readRegularFile(fs, file, max)).toString('utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') warn(file, `unreadable json (${err?.code || err?.name || 'error'})`);
    return null;
  }
}

/** Write through a temp file in the same folder, then rename: readers never see half a file. */
export async function atomicWrite(fs, file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
  } catch (err) {
    try { await fs.rm(tmp, { force: true }); } catch {}
    throw err;
  }
}

export async function atomicWriteJson(fs, file, obj) {
  await atomicWrite(fs, file, JSON.stringify(obj, null, 2));
}

/** Total bytes under a folder (regular files only, symlinks ignored). */
export async function dirBytes(fs, dir) {
  let total = 0;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(fs, p);
    else if (e.isFile()) {
      try { total += (await fs.lstat(p)).size; } catch {}
    }
  }
  return total;
}

export const defaultFs = fsPromises;

export const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
export const FILE_TYPES = { ...IMAGE_TYPES, mp4: 'video/mp4' };

export function typeForName(name, table = FILE_TYPES) {
  const ext = String(name).split('.').pop().toLowerCase();
  return table[ext] || null;
}

/**
 * Turn a Range header into an answer for a body of `size` bytes.
 * { kind:'full' } | { kind:'range', start, end } | { kind:'bad' } (416).
 * Only a single "bytes=a-b", "bytes=a-" or "bytes=-n" range is understood.
 */
export function parseRange(header, size) {
  if (header === null || header === undefined || header === '') return { kind: 'full' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return { kind: 'bad' };
  if (size <= 0) return { kind: 'bad' };
  let start;
  let end;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return { kind: 'bad' };
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { kind: 'bad' };
    if (start >= size || start > end) return { kind: 'bad' };
    end = Math.min(end, size - 1);
  }
  return { kind: 'range', start, end };
}

/** { status, headers, body } for a file's bytes, honouring an optional Range header. */
export function rangeResponse(buffer, contentType, rangeHeader, extraHeaders = {}) {
  const size = buffer.length;
  const base = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes', ...extraHeaders };
  const r = parseRange(rangeHeader, size);
  if (r.kind === 'bad') return { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` }, body: null };
  if (r.kind === 'full') return { status: 200, headers: { ...base, 'Content-Length': String(size) }, body: buffer };
  return {
    status: 206,
    headers: { ...base, 'Content-Range': `bytes ${r.start}-${r.end}/${size}`, 'Content-Length': String(r.end - r.start + 1) },
    body: buffer.subarray(r.start, r.end + 1),
  };
}
