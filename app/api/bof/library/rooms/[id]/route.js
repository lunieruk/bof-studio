import { guardWrite, jsonResponse, errorResponse, readJsonBody } from '../../../../../../lib/bof/library/http.js';
import { patchRoom, deleteRoom } from '../../../../../../lib/bof/library/rooms.js';

// PATCH { status?, name?, note? } -> { room }. DELETE -> { ok:true } (soft delete into rooms/.trash).
export const dynamic = 'force-dynamic';

export async function PATCH(request, { params }) {
    const blocked = guardWrite(request);
    if (blocked) return blocked;
    try {
        const { id } = await params;
        return jsonResponse({ room: await patchRoom(id, await readJsonBody(request)) });
    } catch (err) {
        return errorResponse(err);
    }
}

export async function DELETE(request, { params }) {
    const blocked = guardWrite(request);
    if (blocked) return blocked;
    try {
        const { id } = await params;
        return jsonResponse(await deleteRoom(id));
    } catch (err) {
        return errorResponse(err);
    }
}
