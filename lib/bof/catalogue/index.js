// The model catalogue: VidLab (live) + WaveSpeed (live, needs the key) + Codex, merged into one
// normalised list with favourites. Everything external is injected through `deps` with real
// defaults, so the unit tests run with no network, no key and no node_modules. No next/* imports.
//
// Cached about 10 minutes. If a source is down the last good copy of that source is served and the
// answer says so in `errors`; the route never fails just because one source did.

import { fetchVidlab } from './vidlab.js';
import { normaliseWavespeed } from './wavespeed.js';
import { mergeCatalogue, codexEntry } from './merge.js';
import { rankFavourites } from './favourites.js';

export const CATALOGUE_TTL_MS = 10 * 60 * 1000;

const realFetchJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
};

/**
 * deps: fetchJson, wavespeed ({ listModels }), hasWavespeedKey (bool), store (favourite store),
 *       legacyByVidlab, kieBackups (Set of VidLab ids), now.
 */
export function createCatalogue(deps) {
  const now = deps.now || Date.now;
  const fetchJson = deps.fetchJson || realFetchJson;
  let cache = null; // { at, entries, errors }
  let lastGood = { vidlab: null, wavespeed: null };
  let inflight = null;

  async function build() {
    const errors = [];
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
    const wavespeedRows = normaliseWavespeed(wsModels, { vidlab });
    const entries = mergeCatalogue({ vidlab, wavespeedRows, codex: codexEntry(), kieBackups: deps.kieBackups });
    return { at: now(), entries, errors };
  }

  async function snapshot() {
    if (cache && now() - cache.at < CATALOGUE_TTL_MS) return cache;
    if (!inflight) {
      inflight = build().then((c) => { cache = c; return c; }).finally(() => { inflight = null; });
    }
    return inflight;
  }

  /** { entries, favourites: {image, video}, stars, updatedAt, errors } (entries filtered by kind when given). */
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
    };
  }

  return { getCatalogue, resetCache: () => { cache = null; } };
}
