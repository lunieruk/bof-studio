import { guardGet, bytesResponse, errorResponse } from '../../../../../../../lib/bof/library/http.js';
import { readRoomImage } from '../../../../../../../lib/bof/library/rooms.js';

// GET a room's picture bytes; ?thumb=1 for the small version.
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
    const blocked = guardGet(request);
    if (blocked) return blocked;
    try {
        const { id } = await params;
        const thumb = new URL(request.url).searchParams.get('thumb') === '1';
        const { buffer, mediaType } = await readRoomImage(id, { thumb });
        return bytesResponse(buffer, mediaType);
    } catch (err) {
        return errorResponse(err);
    }
}
