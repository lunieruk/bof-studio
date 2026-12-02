import { guardGet, guardWrite, jsonResponse, errorResponse, readJsonBody } from '../../../../../lib/bof/library/http.js';
import { listRooms, createRoom } from '../../../../../lib/bof/library/rooms.js';

// GET ?status=saved|waiting|all -> { rooms }. POST { name, imageBase64 | mediaFile | url, note? } -> { room } 201.
export const dynamic = 'force-dynamic';

export async function GET(request) {
    const blocked = guardGet(request);
    if (blocked) return blocked;
    try {
        const status = new URL(request.url).searchParams.get('status') || 'saved';
        return jsonResponse({ rooms: await listRooms({ status }) });
    } catch (err) {
        return errorResponse(err);
    }
}

export async function POST(request) {
    const blocked = guardWrite(request);
    if (blocked) return blocked;
    try {
        const room = await createRoom(await readJsonBody(request));
        return jsonResponse({ room }, 201);
    } catch (err) {
        return errorResponse(err);
    }
}
