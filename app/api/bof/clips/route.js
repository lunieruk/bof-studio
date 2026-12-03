import { jsonResponse } from '../../../../lib/bof/library/http.js';
import { guardPost, requireSameOrigin } from '../../../../lib/bof/request-guard.js';
import { saveClip } from '../../../../lib/bof/clips.js';
import { MEDIA_DIR, ProviderError } from '../../../../lib/bof/providers.js';

// POST raw video bytes (Content-Type video/mp4 or video/quicktime); the body is streamed to disk and capped at 60 MB
// while it arrives. This route is left out of middleware.js's matcher on purpose: Next buffers (and cuts at 10 MiB)
// the body of any request that passes through middleware, so a phone clip would be truncated. Without middleware this
// route sets its own headers (nosniff via jsonResponse) and does its own same-site check.
export const dynamic = 'force-dynamic';

function fail(err) {
    if (err instanceof ProviderError) {
        const code = err.status === 413 ? 'too_big' : err.status === 415 ? 'unsupported_type' : err.status === 507 ? 'no_space' : err.status === 429 ? 'busy' : 'bad_request';
        return jsonResponse({ error: { code, message: err.message }, detail: err.message }, err.status);
    }
    console.warn(`[clips] unexpected error (${err?.code || err?.name || 'error'})`);
    return jsonResponse({ error: { code: 'internal', message: 'Something went wrong on the server.' }, detail: 'Something went wrong on the server.' }, 500);
}

export async function POST(request) {
    const blocked = guardPost(request.headers);
    if (blocked) return jsonResponse({ error: { code: 'cross_site', message: blocked.detail }, detail: blocked.detail }, blocked.status);
    const origin = requireSameOrigin(request.headers);
    if (origin) return jsonResponse({ error: { code: 'cross_site', message: origin.detail }, detail: origin.detail }, origin.status);
    try {
        const len = Number(request.headers.get('content-length'));
        const out = await saveClip(request.body, { contentType: request.headers.get('content-type'), contentLength: Number.isFinite(len) && request.headers.has('content-length') ? len : undefined }, { mediaDir: MEDIA_DIR });
        return jsonResponse(out);
    } catch (err) {
        return fail(err);
    }
}
