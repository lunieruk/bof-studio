// Small response helpers shared by the library routes (plain Response objects, no next/* imports).

import { isCrossSite } from '../prompt-writer/index.js';
import { guardPost } from '../request-guard.js';
import { LibraryError } from './safeFile.js';

export const MAX_BODY_CHARS = 9.5 * 1024 * 1024;

const BASE = { 'X-Content-Type-Options': 'nosniff' };

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...BASE, 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
  });
}

export function errorResponse(err) {
  if (err instanceof LibraryError) return jsonResponse({ error: { code: err.code, message: err.message } }, err.status);
  console.warn(`[library] unexpected error (${err?.code || err?.name || 'error'})`);
  return jsonResponse({ error: { code: 'internal', message: 'Something went wrong on the server.' } }, 500);
}

/** A Response to send instead of going on, or null for a same-site GET. */
export function guardGet(request) {
  if (isCrossSite(request.headers)) return jsonResponse({ error: { code: 'cross_site', message: 'This request came from another site.' } }, 403);
  return null;
}

/** A Response to send instead of going on, or null for an allowed JSON write. */
export function guardWrite(request) {
  const g = guardPost(request.headers, { json: true });
  if (!g) return null;
  return jsonResponse({ error: { code: g.status === 403 ? 'cross_site' : 'unsupported_type', message: g.detail } }, g.status);
}

/** The parsed JSON body (size-capped), or throws LibraryError 400/413. */
export async function readJsonBody(request) {
  const len = Number(request.headers.get('content-length'));
  if (Number.isFinite(len) && len > MAX_BODY_CHARS) throw new LibraryError('too_big', 'That request is too big.', 413);
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) throw new LibraryError('too_big', 'That request is too big.', 413);
  try {
    return JSON.parse(text);
  } catch {
    throw new LibraryError('bad_request', 'The request was not valid JSON.', 400);
  }
}

/** Image/file bytes as a Response. maxAge 0 means no-store. */
export function bytesResponse(buffer, mediaType, maxAge = 3600) {
  return new Response(buffer, {
    status: 200,
    headers: {
      ...BASE,
      'Content-Type': mediaType,
      'Content-Length': String(buffer.length),
      'Cache-Control': maxAge ? `private, max-age=${maxAge}` : 'private, no-store',
    },
  });
}
