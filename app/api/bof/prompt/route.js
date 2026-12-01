import { NextResponse } from 'next/server';
import { listWriters, writePrompt, isCrossSite, WriterError } from '../../../../lib/bof/prompt-writer/index.js';

// BOF Studio prompt writer: GET lists the writers, POST writes a prompt.
// All the logic lives in lib/bof/prompt-writer/ (no next/* imports there).

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function fail(err) {
    if (err instanceof WriterError) {
        const body = { detail: err.message, error: err.message, code: err.code };
        // On bad_format the UI logs the raw text and tells Haris to press Redo.
        if (err.code === 'bad_format' && err.extra?.raw) body.raw = err.extra.raw;
        return NextResponse.json(body, { status: err.status });
    }
    return NextResponse.json(
        { detail: 'The prompt writer hit an unexpected error. Try again.', error: 'internal', code: 'internal' },
        { status: 500 }
    );
}

export async function GET(request) {
    if (isCrossSite(request.headers)) {
        return fail(new WriterError('cross_site', 'This request came from another site.', 403));
    }
    try {
        return NextResponse.json(await listWriters());
    } catch (err) {
        return fail(err);
    }
}

export async function POST(request) {
    if (isCrossSite(request.headers)) {
        return fail(new WriterError('cross_site', 'This request came from another site.', 403));
    }
    let body;
    try {
        body = await request.json();
    } catch {
        return fail(new WriterError('bad_request', 'The request was not understood.', 400));
    }
    try {
        // request.signal lets a queued Gemini job be cancelled if the browser goes away.
        return NextResponse.json(await writePrompt({ ...body, signal: request.signal }));
    } catch (err) {
        return fail(err);
    }
}
