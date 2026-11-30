import { promises as fs } from 'fs';
import path from 'path';
import { MEDIA_DIR } from '../../../../lib/bof/providers.js';

// Serves finished BOF Studio generations saved on this server's disk.
export const dynamic = 'force-dynamic';

const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };

export async function GET(request, { params }) {
    const { name } = await params;
    if (!/^bof-[0-9a-f-]{36}-\d+\.[a-z0-9]{2,4}$/.test(name)) {
        return new Response('Not found', { status: 404 });
    }
    try {
        const buf = await fs.readFile(path.join(MEDIA_DIR, name));
        const ext = name.split('.').pop();
        const headers = {
            'Content-Type': TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'private, max-age=31536000, immutable',
            'Accept-Ranges': 'bytes',
        };
        // Range support so Safari/iOS can play videos.
        const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
        if (range) {
            const size = buf.length;
            let start = range[1] === '' ? size - Number(range[2]) : Number(range[1]);
            let end = range[1] !== '' && range[2] !== '' ? Number(range[2]) : size - 1;
            start = Math.max(0, start);
            end = Math.min(end, size - 1);
            if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
            return new Response(buf.subarray(start, end + 1), {
                status: 206,
                headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
            });
        }
        return new Response(buf, { headers });
    } catch {
        return new Response('Not found', { status: 404 });
    }
}
