import { guardGet, errorResponse } from '../../../../../../../../lib/bof/library/http.js';
import { readTemplateFile } from '../../../../../../../../lib/bof/library/templates.js';

// GET one listed file of a template. mp4 supports HTTP Range (206, or 416 on a bad range).
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
    const blocked = guardGet(request);
    if (blocked) return blocked;
    try {
        const { id, name } = await params;
        const r = await readTemplateFile(id, name, { range: request.headers.get('range') });
        return new Response(r.body, { status: r.status, headers: r.headers });
    } catch (err) {
        return errorResponse(err);
    }
}
