// Loads the styling rulebook (a versioned copy, byte-identical to the research file)
// plus the house rulings. The copy is pinned by a hard-coded sha256: if the file changes
// on disk without the hash being bumped on purpose, the writer refuses to run.
//
// To update: re-copy CATALOGUE-MERGED.md from the research folder with `cp`, run
// `shasum -a 256` on it, then bump RULEBOOK_SHA256 and RULEBOOK_VERSION here.

import { promises as fsPromises } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { WriterError } from './errors.js';

export const RULEBOOK_VERSION = '2026-12-01';
export const RULEBOOK_SHA256 = '088f6a022ddf266c4db366a8713799b66448f57655ed94ca95dac76b1f95e23a';
export const RULEBOOK_SOURCE =
  'research/styling-study-2026-12-01/joint/CATALOGUE-MERGED.md (copied 1 Dec 2026)';

const DIR = ['lib', 'bof', 'prompt-writer', 'rulebook'];
let cache = null;

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** deps: { readFile(path) -> Buffer|string, cwd } for tests. Result is cached unless deps are passed. */
export async function loadRulebook(deps = {}) {
  if (!deps.readFile && cache) return cache;
  const readFile = deps.readFile || ((p) => fsPromises.readFile(p));
  const base = path.join(deps.cwd || process.cwd(), ...DIR);
  let catalogueBuf;
  let rulings;
  try {
    catalogueBuf = await readFile(path.join(base, 'CATALOGUE-MERGED.md'));
    rulings = String(await readFile(path.join(base, 'house-rulings.md')));
  } catch {
    throw new WriterError('provider_error', 'The styling rulebook files are missing on this server.', 502);
  }
  const buf = Buffer.isBuffer(catalogueBuf) ? catalogueBuf : Buffer.from(String(catalogueBuf));
  if (sha256(buf) !== RULEBOOK_SHA256) {
    throw new WriterError(
      'provider_error',
      'The styling rulebook does not match its recorded checksum, so the Stylist is switched off until it is re-checked.',
      502
    );
  }
  const result = {
    version: RULEBOOK_VERSION,
    sha256: RULEBOOK_SHA256,
    catalogue: buf.toString('utf8'),
    houseRulings: rulings,
    text: `${buf.toString('utf8')}\n\n---\n\n${rulings}`,
  };
  if (!deps.readFile) cache = result;
  return result;
}
