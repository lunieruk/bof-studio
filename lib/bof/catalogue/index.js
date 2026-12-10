// The model catalogue: VidLab (live) + WaveSpeed (live, needs the key) + Codex, merged into one
// normalised list with favourites. Everything external is injected through `deps` with real
// defaults, so the unit tests run with no network, no key and no node_modules. No next/* imports.
//
// Cached about 10 minutes, but only about 30 seconds after any source failed, so a blip heals fast.
// If a source is down the last good copy of that source is served and the answer says so in
// `errors`; the route never fails just because one source did. If the VidLab list has NEVER
// loaded, the answer is marked `degraded: true` and the studio shows its old built-in picker.

import { fetchVidlab } from './vidlab.js';
import { normaliseWavespeed, parseWavespeedInclude } from './wavespeed.js';
import { mergeCatalogue, codexEntry } from './merge.js';
import { normaliseFal } from './fal.js';
import { rankFavourites } from './favourites.js';

export const CATALOGUE_TTL_MS = 10 * 60 * 1000;
export const FAILED_RETRY_MS = 30 * 1000;

const realFetchJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
};

/**
 * deps: fetchJson, wavespeed ({ listModels }), hasWavespeedKey (bool), fal ({ listModels }), hasFalKey (bool),
 *       store (favourite store),
 *       legacyByVidlab, kieBackups (Set of VidLab ids), now.
 */
export function createCatalogue(deps) {
  const now = deps.now || Date.now;
  const fetchJson = deps.fetchJson || realFetchJson;
  let cache = null; // { at, entries, errors }
  let lastGood = { vidlab: null, wavespeed: null, fal: null };
  let inflight = null;

  async function build() {
    const errors = [];
    let degraded = false;
    let vidlab;
    try {
      const [image, video] = await Promise.all([
        fetchVidlab(fetchJson, 'image', { legacyByVidlab: deps.legacyByVidlab }),
        fetchVidlab(fetchJson, 'video', { legacyByVidlab: deps.legacyByVidlab }),
      ]);
      vidlab = [...image, ...video];
      lastGood.vidlab = vidlab;
    } catch (err) {
      vidlab = lastGood.vidlab || [];
      if (!lastGood.vidlab) degraded = true;
      errors.push(`VidLab list unavailable${lastGood.vidlab ? ', showing the last copy' : ''}: ${err.message}`);
    }

    let wsModels = [];
    if (deps.wavespeed && deps.hasWavespeedKey) {
      try {
        wsModels = await deps.wavespeed.listModels({ fresh: true });
        lastGood.wavespeed = wsModels;
      } catch (err) {
        wsModels = lastGood.wavespeed || [];
        errors.push(`WaveSpeed list unavailable${lastGood.wavespeed ? ', showing the last copy' : ''}: ${err.message}`);
      }
    } else if (deps.wavespeed) {
      errors.push('WaveSpeed key is not set on this server, so only SCAIL and SCAIL-2 are listed');
    }
    // SCAIL and SCAIL-2 are always listed, even with no key or no list.
    const include = parseWavespeedInclude((deps.env || process.env).BOF_WAVESPEED_INCLUDE);
    const wavespeedRows = normaliseWavespeed(wsModels, { vidlab, include });
    // fal.ai: listed only when the key is on the server (fal needs it even to price a run).
    let falModels = [];
    if (deps.fal && deps.hasFalKey) {
      try {
        // fal keeps its own 10-minute copy: asking fresh each time would spend the rate limit the per-run price check needs.
        falModels = await deps.fal.listModels();
        lastGood.fal = falModels;
      } catch (err) {
        falModels = lastGood.fal || [];
        errors.push(`fal.ai list unavailable${lastGood.fal ? ', showing the last copy' : ''}: ${err.message}`);
      }
    }
    const falRows = normaliseFal(falModels);
    const entries = mergeCatalogue({ vidlab, wavespeedRows, falRows, codex: codexEntry(), kieBackups: deps.kieBackups });
    return { at: now(), entries, errors, degraded, ttl: errors.some((e) => /unavailable/.test(e)) ? FAILED_RETRY_MS : CATALOGUE_TTL_MS };
  }

  async function snapshot() {
    if (cache && now() - cache.at < cache.ttl) return cache;
    if (!inflight) {
      inflight = build().then((c) => { cache = c; return c; }).finally(() => { inflight = null; });
    }
    return inflight;
  }

  /** { entries, favourites: {image, video}, stars, updatedAt, errors, degraded } (entries filtered by kind when given). */
  async function getCatalogue({ kind } = {}) {
    const snap = await snapshot();
    const [usage, stars] = deps.store ? await Promise.all([deps.store.readUsage(), deps.store.readStars()]) : [[], []];
    const favourites = {};
    for (const k of ['image', 'video']) {
      favourites[k] = rankFavourites({
        kind: k,
        entries: snap.entries.filter((e) => e.kind === k),
        usage,
        stars,
        now: now(),
      });
    }
    return {
      kind: kind || null,
      entries: kind ? snap.entries.filter((e) => e.kind === kind) : snap.entries,
      favourites,
      stars,
      updatedAt: new Date(snap.at).toISOString(),
      errors: snap.errors,
      degraded: snap.degraded,
    };
  }

  return { getCatalogue, resetCache: () => { cache = null; } };
}
