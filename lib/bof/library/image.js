// Re-encode an uploaded picture: sniff the bytes, then sharp -> JPEG (2048 px) + thumbnail (360 px),
// metadata dropped, pixel count capped. sharp is loaded lazily and is injectable for tests.

import { sniffType } from '../prompt-writer/images.js';
import { LibraryError } from './safeFile.js';

// A base64 JSON body must stay under 9 MB (Next middleware caps bodies near 10 MB): 6.5 MB of picture is about 9.09e6 chars.
export const MAX_UPLOAD_BYTES = Math.floor(6.5 * 1024 * 1024);
// Server-side sources (a Studio result file, an allowed URL) never cross the request body.
export const MAX_SOURCE_BYTES = 12 * 1024 * 1024;
export const MAX_INPUT_PIXELS = 40e6;
export const FULL_SIDE = 2048;
export const THUMB_SIDE = 360;

export async function defaultLoadSharp() {
  try {
    return (await import('sharp')).default;
  } catch {
    return null;
  }
}

/** Buffer -> { full, thumb } (JPEG buffers). Throws LibraryError 415 (not an image) or 503 (no sharp). */
export async function processImage(buf, { loadSharp = defaultLoadSharp, fullSide = FULL_SIDE, thumbSide = THUMB_SIDE } = {}) {
  if (!Buffer.isBuffer(buf) || !sniffType(buf)) {
    throw new LibraryError('unsupported_type', 'Send a JPEG, PNG or WebP picture.', 415);
  }
  const sharp = await loadSharp();
  if (!sharp) throw new LibraryError('no_image_tools', 'The server cannot process pictures right now.', 503);
  try {
    const make = (side, quality) =>
      sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
        .rotate()
        .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: false })
        .toBuffer();
    const [full, thumb] = [await make(fullSide, 88), await make(thumbSide, 80)];
    return { full, thumb };
  } catch {
    throw new LibraryError('bad_image', 'That picture could not be read (damaged or too large).', 415);
  }
}
