// VidLab's live model list -> normalised rows. `fetchJson` is injected (tests pass a fake).

import { makeEntry, minPrice, buildTags } from './shape.js';

export const VIDLAB_BASE = 'https://vidlab.ai';

/** VidLab media paths are relative ("/open/models/x.webp"); make them absolute. */
function absolute(u) {
  if (!u || typeof u !== 'string') return null;
  return /^https?:\/\//i.test(u) ? u : `${VIDLAB_BASE}${u.startsWith('/') ? '' : '/'}${u}`;
}

export function vidlabModes(item) {
  const p = item.params || {};
  const hasImages = !!p.images;
  const hasVideo = !!(p.videos || p.video);
  if (item.kind === 'image') return hasImages ? ['t2i', 'i2i'] : ['t2i'];
  if (/motion/.test(item.id) && hasVideo) return ['motion'];
  const modes = ['t2v'];
  if (hasImages) modes.push('i2v');
  if (hasImages && /omni|r2v|reference/.test(item.id)) modes.push('ref');
  if (hasVideo) modes.push('v2v');
  return modes;
}

/**
 * `legacyByVidlab` maps a VidLab model id to the studio's old static ids that already run on it
 * (the ROUTES table in providers.js), so the picker can keep using the old controls for them.
 */
export function normaliseVidlab(items, { legacyByVidlab = {} } = {}) {
  const out = [];
  for (const item of items || []) {
    if (!item || !item.id || (item.kind !== 'image' && item.kind !== 'video')) continue;
    // Only a model VidLab marks removed is dropped, and never one a legacy endpoint still runs on.
    // Anything else that is not "operational" (degraded, maintenance ...) stays, marked by `status`.
    const legacy = legacyByVidlab[item.id] || [];
    if (item.status === 'removed' && legacy.length === 0) continue;
    const modes = vidlabModes(item);
    const media = item.media || {};
    const example = media.video
      ? { kind: 'video', url: absolute(media.video), poster: absolute(media.still) }
      : media.still ? { kind: 'image', url: absolute(media.still) } : null;
    out.push(makeEntry({
      key: `vidlab:${item.id}`,
      name: item.name,
      maker: item.maker,
      route: 'vidlab',
      kind: item.kind,
      modes,
      priceFrom: minPrice(item.prices),
      priceUnit: item.unit === 'per_second' ? 'per second' : 'per image',
      description: item.description,
      tags: buildTags({ modes, params: item.params }),
      example,
      params: item.params || {},
      featured: !!item.featured,
      status: item.status,
      legacyEndpoints: legacy,
    }));
  }
  return out;
}

export async function fetchVidlab(fetchJson, kind, opts) {
  const body = await fetchJson(`${VIDLAB_BASE}/v1/models?kind=${kind}`);
  const list = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(list)) throw new Error('VidLab model list was not a list');
  return normaliseVidlab(list, opts);
}
