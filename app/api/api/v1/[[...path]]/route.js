import { NextResponse } from 'next/server';
import { submit, result, upload, balance, ProviderError } from '../../../../../lib/bof/providers.js';
import { guardPost } from '../../../../../lib/bof/request-guard.js';

// BOF Studio: this route used to proxy everything to api.muapi.ai.
// It now answers the studio's Muapi-shaped calls with VidLab (first) and kie.ai (fallback).
// See lib/bof/providers.js.

export const dynamic = 'force-dynamic';

function fail(err) {
    const status = err instanceof ProviderError ? err.status : 500;
    // `detail` is what the studio UI shows the user.
    // `code` is passed on only for the two Omni answers the page acts on ("kie may have started it", "same video just sent").
    const code = err instanceof ProviderError && (err.code === 'uncertain' || err.code === 'recent_duplicate') ? { code: err.code } : {};
    return NextResponse.json({ detail: err.message, error: err.message, ...code }, { status });
}

async function pathOf(params) {
    const slug = await params;
    return (slug.path || []).join('/');
}

export async function GET(request, { params }) {
    const path = await pathOf(params);
    try {
        let m = /^predictions\/([^/]+)\/result$/.exec(path);
        if (m) return NextResponse.json(await result(m[1]));
        if (path === 'account/balance') return NextResponse.json(await balance());
        return NextResponse.json({ detail: `Not available in BOF Studio: ${path}` }, { status: 404 });
    } catch (err) {
        return fail(err);
    }
}

export async function POST(request, { params }) {
    // Every POST here can spend money or write files, so a request from another site is refused first.
    const blocked = guardPost(request.headers);
    if (blocked) return NextResponse.json({ detail: blocked.detail, error: blocked.detail }, { status: blocked.status });
    const path = await pathOf(params);
    try {
        let m = /^predictions\/([^/]+)\/result$/.exec(path);
        if (m) return NextResponse.json(await result(m[1]));
        if (path === 'upload_file') {
            const form = await request.formData();
            const file = form.get('file');
            if (!file || typeof file === 'string') {
                return NextResponse.json({ detail: 'No file in upload' }, { status: 400 });
            }
            return NextResponse.json({ url: await upload(file) });
        }
        // Catalogue keys (wavespeed:vendor/model, fal:owner/app/path) legitimately contain a slash.
        if (path.includes('/') && !/^(vidlab|wavespeed|fal|codex):/.test(path)) {
            return NextResponse.json({ detail: `Not available in BOF Studio: ${path}` }, { status: 404 });
        }
        // A generation: it must be sent as JSON (the studio always does).
        const notJson = guardPost(request.headers, { json: true });
        if (notJson) return NextResponse.json({ detail: notJson.detail, error: notJson.detail }, { status: notJson.status });
        const payload = await request.json().catch(() => ({}));
        return NextResponse.json(await submit(path, payload));
    } catch (err) {
        return fail(err);
    }
}
