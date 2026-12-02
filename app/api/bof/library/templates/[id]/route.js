import { guardGet, jsonResponse, errorResponse } from '../../../../../../lib/bof/library/http.js';
import { getTemplate } from '../../../../../../lib/bof/library/templates.js';

// GET one template: { template } (whitelisted fields, prompt as blocks, files list).
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
    const blocked = guardGet(request);
    if (blocked) return blocked;
    try {
        const { id } = await params;
        return jsonResponse({ template: await getTemplate(id) });
    } catch (err) {
        return errorResponse(err);
    }
}
