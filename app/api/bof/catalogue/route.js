import { NextResponse } from 'next/server';
import { defaultCatalogue } from '../../../../lib/bof/catalogue/default.js';
import { isCrossSite } from '../../../../lib/bof/prompt-writer/index.js';

// BOF Studio model catalogue: GET ?kind=image|video returns every model (VidLab, WaveSpeed, Codex),
// the favourites and the stars. All logic lives in lib/bof/catalogue/ (no next/* imports there).

export const dynamic = 'force-dynamic';

export async function GET(request) {
    if (isCrossSite(request.headers)) {
        return NextResponse.json({ detail: 'This request came from another site.' }, { status: 403 });
    }
    const kind = new URL(request.url).searchParams.get('kind');
    if (kind && kind !== 'image' && kind !== 'video') {
        return NextResponse.json({ detail: 'kind must be image or video' }, { status: 400 });
    }
    try {
        return NextResponse.json(await defaultCatalogue().getCatalogue({ kind: kind || undefined }));
    } catch (err) {
        return NextResponse.json({ detail: 'The model list could not be loaded.', error: 'internal' }, { status: 500 });
    }
}
