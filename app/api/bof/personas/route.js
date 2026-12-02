import { NextResponse } from 'next/server';
import { isCrossSite } from '../../../../lib/bof/prompt-writer/index.js';
import { listPersonas } from '../../../../lib/bof/personas.js';

// BOF Studio personas: GET lists { personas: [{ id, name }] }. The faces live on the server's
// disk (BOF_PERSONAS_DIR), never in the repo. Logic is in lib/bof/personas.js.

export const dynamic = 'force-dynamic';

export async function GET(request) {
    if (isCrossSite(request.headers)) {
        return NextResponse.json({ detail: 'This request came from another site.', code: 'cross_site' }, { status: 403 });
    }
    try {
        return NextResponse.json({ personas: await listPersonas({ all: new URL(request.url).searchParams.get('all') === '1' }) }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch {
        return NextResponse.json({ personas: [] }, { headers: { 'Cache-Control': 'private, no-store' } });
    }
}
