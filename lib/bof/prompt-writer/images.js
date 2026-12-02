// Reads the pictures Haris attached, from the https links the studio keeps for uploads.
// Uploaded pictures live at VidLab, so v1 reads remote https links only (R11: no /api/media branch).
// Only vidlab.ai, its subdomains, or hosts in BOF_PROMPT_IMAGE_HOSTS are fetched, so the route
// cannot be used to make the server fetch arbitrary addresses.

import { WriterError } from './errors.js';

export const MAX_PICTURES = 4;
export const MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;
export const MAX_PASSTHROUGH_BYTES = 3.5 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 10000;
const LONG_SIDE = 1568;

const unreadable = (n) =>
  new WriterError('image_unreadable', `Could not read picture ${n}. Remove it and attach it again.`, 400);

export function allowedHosts(env = process.env) {
  const extra = String(env.BOF_PROMPT_IMAGE_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return ['vidlab.ai', ...extra];
}

/** True only for https URLs with no credentials/port, on an allowed host or a subdomain of one. */
export function isAllowedUrl(raw, env = process.env) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  return allowedHosts(env).some((h) => host === h || host.endsWith(`.${h}`));
}

/** Media type from the file's first bytes (never trust the header alone). */
export function sniffType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

async function readLimited(res, limit) {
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
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {}
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > limit ? null : buf;
}

async function defaultLoadSharp() {
  try {
    // webpackIgnore: sharp is optional; a missing package must not break `next build`.
    return (await import(/* webpackIgnore: true */ 'sharp')).default;
  } catch {
    return null;
  }
}

/**
 * urls -> [{ index (1-based), mediaType, base64, bytes }]
 * deps: { fetch, loadSharp, env, max } (max = most pictures allowed, default MAX_PICTURES; Auto passes 8)
 */
export async function loadImages(urls, deps = {}) {
  const env = deps.env || process.env;
  const doFetch = deps.fetch || globalThis.fetch;
  const loadSharp = deps.loadSharp || defaultLoadSharp;
  const max = Number.isInteger(deps.max) && deps.max > 0 ? deps.max : MAX_PICTURES;
  if (!Array.isArray(urls)) urls = [];
  if (urls.length > max) {
    throw new WriterError('bad_request', `At most ${max} pictures can be sent to the prompt writer.`, 400);
  }
  const out = [];
  let sharp; // undefined = not tried yet, null = not installed
  for (let i = 0; i < urls.length; i++) {
    const n = i + 1;
    const url = urls[i];
    if (typeof url !== 'string' || !isAllowedUrl(url, env)) throw unreadable(n);
    let res;
    try {
      res = await doFetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch {
      throw unreadable(n); // includes refused redirects and timeouts
    }
    if (!res || !res.ok) throw unreadable(n);
    const ctype = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (!ctype.startsWith('image/')) throw unreadable(n);
    let buf;
    try {
      buf = await readLimited(res, MAX_DOWNLOAD_BYTES);
    } catch {
      throw unreadable(n);
    }
    if (!buf) throw unreadable(n);
    const type = sniffType(buf);
    if (!type) throw unreadable(n);

    if (sharp === undefined) sharp = await loadSharp();
    if (sharp) {
      try {
        buf = await sharp(buf)
          .rotate()
          .resize({ width: LONG_SIDE, height: LONG_SIDE, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
        out.push({ index: n, mediaType: 'image/jpeg', base64: buf.toString('base64'), bytes: buf.length });
        continue;
      } catch {
        throw unreadable(n);
      }
    }
    if (buf.length > MAX_PASSTHROUGH_BYTES) {
      throw new WriterError('image_unreadable', `Picture ${n} is too big for the prompt writer (max 3.5 MB).`, 400);
    }
    out.push({ index: n, mediaType: type, base64: buf.toString('base64'), bytes: buf.length });
  }
  return out;
}
