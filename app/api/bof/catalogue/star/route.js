import { NextResponse } from 'next/server';
import { favouriteStore } from '../../../../../lib/bof/catalogue/default.js';
import { isCrossSite } from '../../../../../lib/bof/prompt-writer/index.js';

// POST { key, starred } stars or un-stars a model. Stored on the server so every browser agrees.

export const dynamic = 'force-dynamic';

export async function POST(request) {
    if (isCrossSite(request.headers)) {
        return NextResponse.json({ detail: 'This request came from another site.' }, { status: 403 });
    }
    let body;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ detail: 'The request was not understood.' }, { status: 400 });
    }
    const key = body?.key;
    if (typeof key !== 'string' || !/^(vidlab|wavespeed|codex):[A-Za-z0-9._/-]{1,200}$/.test(key) || typeof body.starred !== 'boolean') {
        return NextResponse.json({ detail: 'Send { key, starred } with a model key from the list.' }, { status: 400 });
    }
    try {
        return NextResponse.json({ stars: await favouriteStore().setStar(key, body.starred) });
    } catch {
        return NextResponse.json({ detail: 'Could not save the star.' }, { status: 500 });
    }
}
