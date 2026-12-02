// The one normalised shape every catalogue row takes, whatever route it came from, and the small
// helpers that fill it in (tags, inputs summary, prices). Pure functions.

import { cleanName, displayLabel, routeLabel } from './labels.js';

export const MODE_LABELS = {
  t2i: 'Text to image',
  i2i: 'Image to image',
  t2v: 'Text to video',
  i2v: 'Image to video',
  ref: 'Reference to video',
  motion: 'Motion control',
  v2v: 'Video to video',
  avatar: 'Talking avatar',
};

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function minPrice(prices) {
  const vals = Object.values(prices || {}).map(num).filter((v) => v !== null);
  return vals.length ? Math.min(...vals) : null;
}

/** "from $0.04", "from $0.36/s" (per second rows), or "free", or "" when the price is unknown. */
export function priceText(priceFrom, priceUnit) {
  if (priceFrom === 0) return 'free';
  if (priceFrom === null || priceFrom === undefined) return '';
  let s = priceFrom < 0.1 ? priceFrom.toFixed(3) : priceFrom.toFixed(2);
  s = s.replace(/0+$/, '');
  if (s.endsWith('.')) s += '00';
  else if (s.split('.')[1].length < 2) s += '0';
  return `from $${s}${priceUnit === 'per second' ? '/s' : ''}`;
}

/** What the model takes in, in a form the picker can show without knowing any route's schema. */
export function summariseInputs(params) {
  const p = params || {};
  const out = { prompt: !!p.prompt, images: 0, video: false, audio: false, endImage: false };
  if (p.images) out.images = Number(p.images.max) || 1;
  if (p.videos || p.video) out.video = true;
  if (p.audios || p.audio) out.audio = true;
  if (p.end_image) out.endImage = true;
  return out;
}

export function buildTags({ modes, params, extra = [] }) {
  const tags = [];
  const p = params || {};
  const res = p.resolution?.values;
  if (Array.isArray(res) && res.length > 1) tags.push(`${res[0]} – ${res[res.length - 1]}`.toUpperCase());
  const maxImages = p.images?.max;
  if (maxImages) tags.push(`Up to ${maxImages} references`);
  if (p.duration && (p.duration.min || p.duration.max)) tags.push(`${p.duration.min ?? '?'}–${p.duration.max ?? '?'} s`);
  if (p.generate_audio || p.audio || p.audios) tags.push('Audio');
  for (const m of modes || []) tags.push(MODE_LABELS[m] || m);
  for (const t of extra) tags.push(t);
  return [...new Set(tags)].slice(0, 8);
}

/** Build a normalised row. `key` is what the studio sends back as the model id. */
export function makeEntry(f) {
  const maker = f.maker || 'Other';
  const name = cleanName(f.name, maker);
  return {
    key: f.key,
    name,
    maker,
    route: f.route,
    routeLabel: routeLabel(f.route),
    label: displayLabel(name, f.route),
    kind: f.kind,
    modes: f.modes || [],
    priceFrom: f.priceFrom === undefined ? null : f.priceFrom,
    priceUnit: f.priceUnit || null,
    description: f.description || '',
    tags: f.tags || [],
    example: f.example || null,
    inputs: f.inputs || summariseInputs(f.params),
    params: f.params || {},
    featured: !!f.featured,
    status: f.status || 'operational',
    legacyEndpoints: f.legacyEndpoints || [],
    alsoOn: f.alsoOn || [],
  };
}
