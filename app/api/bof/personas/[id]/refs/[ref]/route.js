import { guardGet, bytesResponse, errorResponse } from '../../../../../../../lib/bof/library/http.js';
import { readPersonaRef } from '../../../../../../../lib/bof/library/personas.js';

// GET one reference picture's bytes; ?thumb=1 for the small version.
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
    const blocked = guardGet(request);
    if (blocked) return blocked;
    try {
        const { id, ref } = await params;
        const thumb = new URL(request.url).searchParams.get('thumb') === '1';
        const { buffer, mediaType } = await readPersonaRef(id, ref, { thumb });
        return bytesResponse(buffer, mediaType);
    } catch (err) {
        return errorResponse(err);
    }
}
