// The real wiring for the catalogue routes: real fetch, the server's env, the shared WaveSpeed
// client and favourites store from providers.js. Kept apart from index.js so the tests never need it.

import { ROUTES, wavespeedClient, falClient, favouriteStore } from '../providers.js';
import { createCatalogue } from './index.js';

/** VidLab id -> the studio's old static ids that already run on it. */
export function legacyMap(routes = ROUTES) {
  const out = {};
  for (const [endpoint, r] of Object.entries(routes)) {
    if (!r.vidlab) continue;
    (out[r.vidlab] ||= []).push(endpoint);
  }
  return out;
}

export function kieBackupIds(routes = ROUTES) {
  return new Set(Object.values(routes).filter((r) => r.kie).map((r) => r.vidlab));
}

const shared = globalThis.__bofStudioShared || (globalThis.__bofStudioShared = {});

export function defaultCatalogue() {
  if (!shared.catalogue) {
    shared.catalogue = createCatalogue({
      wavespeed: wavespeedClient(),
      hasWavespeedKey: !!process.env.WAVESPEED_API_KEY,
      fal: falClient(),
      hasFalKey: !!process.env.FAL_KEY,
      store: favouriteStore(),
      legacyByVidlab: legacyMap(),
      kieBackups: kieBackupIds(),
    });
  }
  return shared.catalogue;
}

export { favouriteStore };
