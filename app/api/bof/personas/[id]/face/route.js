import { NextResponse } from 'next/server';
import { isCrossSite } from '../../../../../../lib/bof/prompt-writer/index.js';
import { readPersonaFace, PersonaError } from '../../../../../../lib/bof/personas.js';

// GET the persona's face picture bytes (type sniffed from the bytes). The studio fetches this and
// uploads it to VidLab as picture 1. The file lives in BOF_PERSONAS_DIR, never in the repo.

export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
    if (isCrossSite(request.headers)) {
        return NextResponse.json({ detail: 'This request came from another site.', code: 'cross_site' }, { status: 403 });
    }
    const { id } = await params;
    try {
        const { buffer, mediaType } = await readPersonaFace(id);
        return new Response(buffer, {
            status: 200,
            headers: {
                'Content-Type': mediaType,
                'Content-Length': String(buffer.length),
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch (err) {
        if (err instanceof PersonaError) {
            return NextResponse.json({ detail: err.message, code: err.code }, { status: err.status });
        }
        return NextResponse.json({ detail: 'Could not read that persona.', code: 'internal' }, { status: 500 });
    }
}
