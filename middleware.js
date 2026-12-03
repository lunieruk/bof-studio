import { NextResponse } from 'next/server';
import { getLocaleFromPathname } from './lib/locales';

function addSecurityHeaders(response) {
    // Prevent MIME type sniffing (CWE-693)
    response.headers.set('X-Content-Type-Options', 'nosniff');
    // Prevent clickjacking (CWE-1021)
    response.headers.set('X-Frame-Options', 'DENY');
    // Enable XSS filter in legacy browsers
    response.headers.set('X-XSS-Protection', '1; mode=block');
    // Referrer policy
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Content Security Policy - restricts script sources to prevent XSS (CWE-79).
    // connect-src covers *.muapi.ai (not just api.muapi.ai) because generated
    // media, model thumbnails, and other assets are served from cdn.muapi.ai
    // and other muapi subdomains that the renderer fetches directly.
    response.headers.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; connect-src 'self'; font-src 'self' data:;"
    );
    return response;
}

export function middleware(request) {
    const url = request.nextUrl;

    // BOF Studio: never forward anything to Muapi. Model calls go through
    // app/api/api/v1 (VidLab + kie) and finished files through /api/media;
    // every Muapi-only service (agents, workflows, apps, creative agent,
    // Muapi uploads) is switched off here.
    const MUAPI_ONLY = ['/api/workflow', '/api/app', '/api/v1', '/api/agents', '/api/upload-binary'];
    if (MUAPI_ONLY.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix + '/'))) {
        return addSecurityHeaders(NextResponse.json(
            { detail: 'Not available in BOF Studio (this was a Muapi-only service).' },
            { status: 404 }
        ));
    }

    // Plain response header carrying the locale derived from the URL path
    // (same "set in middleware, read via headers() in the root layout"
    // trick the main muapi client uses — see docs/localization.md).
    const response = NextResponse.next();
    response.headers.set('x-locale', getLocaleFromPathname(url.pathname));
    return addSecurityHeaders(response);
}

// Match all paths for security headers. Exclude Next.js internal paths.
// /api/bof/clips (the source-clip upload and its GET) is excluded on purpose: Next buffers the body of every request
// that goes through middleware and cuts it at middlewareClientMaxBodySize (10 MiB), which would truncate a phone clip.
// A path no matcher covers never touches the body, so that route streams it itself (60 MB cap, counted as it arrives)
// and sets its own response headers. Nothing else is excluded.
export const config = {
    matcher: [
        '/api/((?!bof/clips(?:/|$)).*)',
        '/((?!_next/static|_next/image|favicon.ico|__nextjs_original-stack-frame|api/bof/clips(?:/|$)).*)',
    ],
};
