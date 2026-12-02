import { guardGet, jsonResponse, errorResponse } from '../../../../../lib/bof/library/http.js';
import { listTemplates } from '../../../../../lib/bof/library/templates.js';

// GET ?date=YYYY-MM-DD&persona=<id> -> { dates, templates }.
export const dynamic = 'force-dynamic';

export async function GET(request) {
    const blocked = guardGet(request);
    if (blocked) return blocked;
    try {
        const q = new URL(request.url).searchParams;
        return jsonResponse(await listTemplates({ date: q.get('date') || undefined, persona: q.get('persona') || undefined }));
    } catch (err) {
        return errorResponse(err);
    }
}
