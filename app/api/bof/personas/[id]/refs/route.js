import { guardGet, jsonResponse, errorResponse } from '../../../../../../lib/bof/library/http.js';
import { listPersonaRefs } from '../../../../../../lib/bof/library/personas.js';

// GET one persona's whole reference set: { persona:{id,name,status}, refs:[{id,kind,set,label,isDefault}] }.
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
    const blocked = guardGet(request);
    if (blocked) return blocked;
    try {
        const { id } = await params;
        return jsonResponse(await listPersonaRefs(id));
    } catch (err) {
        return errorResponse(err);
    }
}
