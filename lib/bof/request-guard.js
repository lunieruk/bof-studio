// Guards for the studio's POST routes. Pure (no next/* imports) so they are unit-tested.
//
// Cross-site: a browser tab on another site can send a POST to this server (with the user's
// network position). A same-origin fetch from the studio sends `Sec-Fetch-Site: same-origin`, a
// typed address `none`; anything else (`cross-site`, `same-site`) is refused. Non-browser callers
// (curl, scripts) send no such header and pass, as the existing star and catalogue routes do.
// A JSON content-type is also required on generation POSTs: a cross-site <form> cannot send it
// without a CORS preflight, which this server never answers.

import { isCrossSite } from './prompt-writer/index.js';

export const CROSS_SITE_MESSAGE = 'This request came from another site.';

/** Returns null when the request may go on, else { status, detail }. */
export function guardPost(headers, { json = false } = {}) {
  if (isCrossSite(headers)) return { status: 403, detail: CROSS_SITE_MESSAGE };
  if (json) {
    const get = (k) => (typeof headers?.get === 'function' ? headers.get(k) : headers?.[k]);
    const type = String(get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') return { status: 415, detail: 'Send the request as application/json.' };
  }
  return null;
}

/**
 * Stricter than guardPost, for routes that accept a big raw body from a page (the clip upload). A same-origin fetch from the studio
 * sends `Sec-Fetch-Site: same-origin`; failing that the Origin header must name exactly this request's Host. A request carrying neither
 * (curl, a script, an old browser) is refused: a body this size has no business arriving unlabelled.
 * Returns null when it may go on, else { status: 403, detail }.
 */
export function requireSameOrigin(headers) {
  const get = (k) => (typeof headers?.get === 'function' ? headers.get(k) : headers?.[k]);
  const refuse = { status: 403, detail: 'This upload must come from the studio page itself.' };
  if (String(get('sec-fetch-site') || '').toLowerCase() === 'same-origin') return null;
  const origin = String(get('origin') || '');
  const host = String(get('host') || '').toLowerCase();
  if (!origin || !host) return refuse;
  try {
    const u = new URL(origin);
    if (u.host.toLowerCase() === host && (u.protocol === 'http:' || u.protocol === 'https:')) return null;
  } catch {}
  return refuse;
}
