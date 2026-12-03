import { jsonResponse } from '../../../../../lib/bof/library/http.js';
import { isCrossSite } from '../../../../../lib/bof/prompt-writer/index.js';
import { openClip } from '../../../../../lib/bof/clips.js';
import { streamFileResponse } from '../../../../../lib/bof/library/safeFile.js';
import { MEDIA_DIR } from '../../../../../lib/bof/providers.js';

// GET one uploaded clip (Range supported so the page can play it). Left out of middleware.js's matcher with the upload route.
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
    if (isCrossSite(request.headers)) return jsonResponse({ error: { code: 'cross_site', message: 'This request came from another site.' } }, 403);
    try {
        const { name } = await params;
        const { handle, size } = await openClip(MEDIA_DIR, name);
        const r = await streamFileResponse(handle, size, 'video/mp4', request.headers.get('range'), {
            'Cache-Control': 'private, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
        });
        return new Response(r.body, { status: r.status, headers: r.headers });
    } catch (err) {
        return jsonResponse({ error: { code: 'not_found', message: 'No such clip.' } }, err?.status === 404 ? 404 : 500);
    }
}
