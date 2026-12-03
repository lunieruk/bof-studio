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
export async function readRegularFile(fs, file, max, root) {
  let handle;
  try {
    if (root) await assertNoSymlinks(fs, root, file);
    const ls = await fs.lstat(file);
    if (!ls.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not_regular' });
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const st = await handle.stat();
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not_regular' });
    if (st.size > max) throw Object.assign(new Error('too big'), { code: 'too_big' });
    const buf = Buffer.alloc(Math.min(st.size, max) + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    // more bytes than fstat promised means the file grew while we read: refuse, never return a partial picture
    if (total > max || total > st.size) throw Object.assign(new Error('too big'), { code: 'too_big' });
    return buf.subarray(0, total);
  } finally {
    try { await handle?.close(); } catch {}
  }
}

/**
 * Throw not_regular when any folder or file between root and target (root itself excluded) is a symlink.
 * A part that does not exist yet ends the walk quietly (a write may be about to create it).
 */
export async function assertNoSymlinks(fs, root, target) {
  const base = path.resolve(root);
  const rel = path.relative(base, path.resolve(target));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Object.assign(new Error('outside the library'), { code: 'not_regular' });
  let cur = base;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    let ls;
    try { ls = await fs.lstat(cur); } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return;
      throw err;
    }
    if (ls.isSymbolicLink()) throw Object.assign(new Error('symlink in path'), { code: 'not_regular' });
  }
}

/** resolveInside, then refuse symlinked ancestors. Null when outside root; throws not_regular on a symlink. */
export async function safeResolve(fs, root, ...parts) {
  const target = resolveInside(root, ...parts);
  if (!target) return null;
  await assertNoSymlinks(fs, root, target);
  return target;
}

/** Open a regular file (no symlinks anywhere under root) and return { handle, size }. Caller closes the handle. */
export async function openRegularFile(fs, root, file, max) {
  await assertNoSymlinks(fs, root, file);
  let handle;
  try {
    const ls = await fs.lstat(file);
    if (!ls.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not_regular' });
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const st = await handle.stat();
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not_regular' });
    if (st.size > max) throw Object.assign(new Error('too big'), { code: 'too_big' });
    return { handle, size: st.size };
  } catch (err) {
    try { await handle?.close(); } catch {}
    throw err;
  }
}

/**
 * A web stream over bytes start..end of an open handle, pulled one chunk at a time (no push, so nothing is enqueued after a
 * cancel). The handle is closed exactly once: at the end, on a read error, or when the browser cancels. Every controller call
 * is guarded, because Readable.toWeb threw "Controller is already closed" when a request was aborted mid-read.
 */
export function handleStream(handle, start, end, chunk = 64 * 1024) {
  let pos = start;
  let closed = false;
  const release = async () => {
    if (closed) return;
    closed = true;
    try { await handle.close(); } catch {}
  };
  return new ReadableStream({
    async pull(controller) {
      if (closed) return;
      try {
        const want = Math.min(chunk, end - pos + 1);
        if (want <= 0) { await release(); try { controller.close(); } catch {} return; }
        const buf = Buffer.alloc(want);
        const { bytesRead } = await handle.read(buf, 0, want, pos);
        if (closed) return; // cancelled while the read was in flight
        if (!bytesRead) { await release(); try { controller.close(); } catch {} return; }
        pos += bytesRead;
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
        if (pos > end) { await release(); try { controller.close(); } catch {} }
      } catch (e) {
        const was = closed;
        await release();
        if (!was) { try { controller.error(e); } catch {} }
      }
    },
    async cancel() { await release(); },
  }, { highWaterMark: 1 });
}

/**
 * { status, headers, body } where body is a web stream over only the requested bytes of the open handle
 * (the handle is closed when the stream ends or is cancelled). 416 closes it straight away.
 */
export async function streamFileResponse(handle, size, contentType, rangeHeader, extraHeaders = {}) {
  const base = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes', ...extraHeaders };
  const r = parseRange(rangeHeader, size);
  if (r.kind === 'bad') {
    try { await handle.close(); } catch {}
    return { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` }, body: null };
  }
  const start = r.kind === 'range' ? r.start : 0;
  const end = r.kind === 'range' ? r.end : size - 1;
  const headers = { ...base, 'Content-Length': String(end - start + 1) };
  if (r.kind === 'range') headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  if (size === 0) {
    try { await handle.close(); } catch {}
    return { status: 200, headers, body: new Uint8Array(0) };
  }
  const body = handleStream(handle, start, end);
  return { status: r.kind === 'range' ? 206 : 200, headers, body };
}

/**
 * Library lock: rooms/.lock made with O_EXCL; a lock older than staleMs is taken over.
 * The sync script uses the same file and the same 60 s rule. Runs fn while held.
 */
/** True unless the lock token's pid is known to be dead on this machine (unparseable tokens count as alive). */
export function holderAlive(token) {
  const pid = Number(String(token).split('-')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return !token ? false : true;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

export async function withLibraryLock(fs, root, fn, { staleMs = 60000, waitMs = 10000, pollMs = 50 } = {}) {
  const dir = path.join(root, 'rooms');
  await assertNoSymlinks(fs, root, dir);
  await fs.mkdir(dir, { recursive: true });
  const lock = path.join(dir, '.lock');
  const deadline = Date.now() + waitMs;
  // An owner token, so a holder only ever removes its own lock (never one a later process took over).
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (;;) {
    try {
      const h = await fs.open(lock, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600);
      try { await h.writeFile(token); } finally { await h.close(); }
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = await fs.lstat(lock);
        // A lock is only taken over when its holder process is gone (crashed): a live holder, however slow,
        // is never displaced, so a holder can never lose its lock mid-write. Both the app and the sync run on
        // this one server, so the pid in the token is checkable here.
        const seen = (await fs.readFile(lock, 'utf8').catch(() => '')).trim();
        if (Date.now() - st.mtimeMs > staleMs && !holderAlive(seen)) {
          const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
          try {
            await fs.rename(lock, aside);
            const moved = (await fs.readFile(aside, 'utf8').catch(() => '')).trim();
            if (moved !== seen) {
              // We moved a fresh lock someone else just took: put it back (link fails if a newer one exists).
              await fs.link(aside, lock).catch(() => {});
            }
            await fs.rm(aside, { force: true });
          } catch (e3) { if (e3?.code !== 'ENOENT') throw e3; }
          continue;
        }
      } catch (e2) {
        if (e2?.code === 'ENOENT') continue;
        throw e2;
      }
      if (Date.now() > deadline) throw new LibraryError('busy', 'The library is busy, try again in a moment.', 503);
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const held = (await fs.readFile(lock, 'utf8')).trim();
      if (held === token) await fs.rm(lock, { force: true });
    } catch {}
  }
}

/** Parsed JSON from a regular file, or null when missing, too big, not a file or not JSON. */
export async function readJsonFile(fs, file, max = MAX_JSON_BYTES, root) {
  try {
    return JSON.parse((await readRegularFile(fs, file, max, root)).toString('utf8'));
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
