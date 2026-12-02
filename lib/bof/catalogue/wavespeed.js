// WaveSpeed's model list -> normalised rows, and the one small function that decides whether a
// WaveSpeed model is the same thing as a VidLab model.

import { makerName, prettySlug } from './labels.js';
import { makeEntry, buildTags } from './shape.js';
import { schemaToParams, GENERATION_TYPES } from '../wavespeed.js';

// WaveSpeed's own `type` -> the studio's mode names.
export const TYPE_TO_MODE = {
  'text-to-image': 't2i',
  'image-to-image': 'i2i',
  'text-to-video': 't2v',
  'image-to-video': 'i2v',
  'reference-to-video': 'ref',
  'motion-control': 'motion',
  'video-to-video': 'v2v',
  'video-extend': 'v2v',
  'digital-human': 'avatar',
};
const IMAGE_TYPES = new Set(['text-to-image', 'image-to-image']);

// The last path segment of a model id, when it only names the mode. Anything else (turbo, spicy,
// black-friday ...) is a different product and stays part of the model's own name.
const MODE_SEGMENTS = new Set([
  'text-to-image', 'edit', 'image-to-image', 'text-to-video', 'image-to-video', 'reference-to-video',
  'video-edit', 'video-extend', 'motion-control', 'talking-avatar',
]);
const MODE_SEGMENT_WORDS = { edit: 'Edit', 'video-edit': 'Video Edit', 'talking-avatar': 'Talking Avatar' };

// Names that the generic prettifier would get wrong.
export const NAME_OVERRIDES = {
  'wavespeed-ai/scail': 'SCAIL',
  'wavespeed-ai/scail-2': 'SCAIL-2',
};

// The two Haris asked for by name. If WaveSpeed's list ever drops them they are still shown.
export const ALWAYS_INCLUDE = [
  {
    model_id: 'wavespeed-ai/scail',
    base_price: 0.04,
    type: 'motion-control',
    description: 'SCAIL animates a reference image with the movement from a driving video.',
    api_schema: { api_schemas: [{ request_schema: {
      type: 'object', required: ['image', 'video'], 'x-order-properties': ['image', 'video', 'prompt', 'resolution', 'seed'],
      properties: {
        image: { type: 'string', 'x-accept': 'image/*' },
        video: { type: 'string', 'x-accept': 'video/*' },
        prompt: { type: 'string' },
        resolution: { type: 'string', enum: ['480p', '720p'], default: '480p' },
        seed: { type: 'integer' },
      },
    } }] },
  },
  {
    model_id: 'wavespeed-ai/scail-2',
    base_price: 0.04,
    type: 'motion-control',
    description: 'SCAIL-2 keeps identity and motion from one reference image and a driving video. Animate it, or swap the subject.',
    api_schema: { api_schemas: [{ request_schema: {
      type: 'object', required: ['image', 'video'], 'x-order-properties': ['image', 'video', 'prompt', 'mode', 'resolution', 'seed'],
      properties: {
        image: { type: 'string', 'x-accept': 'image/*' },
        video: { type: 'string', 'x-accept': 'video/*' },
        prompt: { type: 'string' },
        mode: { type: 'string', enum: ['animate', 'replace'], default: 'animate' },
        resolution: { type: 'string', enum: ['480p', '720p'], default: '480p' },
        seed: { type: 'integer' },
      },
    } }] },
  },
];

/** Split "bytedance/seedance-2.0/text-to-video" into maker prefix, family slug and mode segment. */
export function splitModelId(modelId) {
  const parts = String(modelId).split('/');
  const prefix = parts[0];
  let rest = parts.slice(1);
  let modeSegment = null;
  if (rest.length > 1 && MODE_SEGMENTS.has(rest[rest.length - 1])) modeSegment = rest.pop();
  return { prefix, family: rest.join('/'), modeSegment };
}

export function wavespeedName(modelId) {
  if (NAME_OVERRIDES[modelId]) return NAME_OVERRIDES[modelId];
  const { family, modeSegment } = splitModelId(modelId);
  const base = prettySlug(family);
  return modeSegment ? `${base} ${MODE_SEGMENT_WORDS[modeSegment] || prettySlug(modeSegment)}` : base;
}

// Which WaveSpeed models the picker lists. Haris, 2 Dec 2026, asked to keep only "SCAIL, Seedream models"
// rather than all ~730. Override with BOF_WAVESPEED_INCLUDE (comma-separated model_id prefixes, or * for all).
export const DEFAULT_WAVESPEED_INCLUDE = ['wavespeed-ai/scail', 'bytedance/seedream'];

export function parseWavespeedInclude(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_WAVESPEED_INCLUDE;
  const list = String(value).split(',').map((s) => s.trim()).filter(Boolean);
  return list.includes('*') ? null : list;
}

export function normaliseWavespeed(models, { vidlab = [], include = null } = {}) {
  const byId = new Map();
  const wanted = (id) => !include || include.some((p) => id.startsWith(p));
  for (const m of models || []) if (m && m.model_id && GENERATION_TYPES.includes(m.type) && wanted(m.model_id)) byId.set(m.model_id, m);
  for (const m of ALWAYS_INCLUDE) if (!byId.has(m.model_id)) byId.set(m.model_id, m);

  const rows = [];
  for (const m of byId.values()) {
    const { prefix } = splitModelId(m.model_id);
    const mode = TYPE_TO_MODE[m.type];
    const params = schemaToParams(m);
    const kind = IMAGE_TYPES.has(m.type) ? 'image' : 'video';
    const price = Number(m.base_price);
    const hasMatch = findVidlabMatch(m, vidlab);
    rows.push({
      hasMatch,
      entry: makeEntry({
        key: `wavespeed:${m.model_id}`,
        name: wavespeedName(m.model_id),
        maker: makerName(prefix),
        route: 'wavespeed',
        kind,
        modes: [mode],
        priceFrom: Number.isFinite(price) ? price : null,
        // base_price is per SECOND at the base resolution for video models, per image for image models.
        priceUnit: kind === 'video' ? 'per second' : 'per image',
        description: m.description || '',
        tags: buildTags({ modes: [mode], params }),
        example: null,
        params,
      }),
    });
  }
  return rows;
}

const slugKey = (s) => String(s).toLowerCase().replace(/-v(?=\d)/g, '-').replace(/^v(?=\d)/, '');

// Can this VidLab model do what the WaveSpeed model's type does?
function vidlabCovers(vl, type) {
  const modes = new Set(vl.modes);
  switch (type) {
    case 'text-to-image': return modes.has('t2i');
    case 'image-to-image': return modes.has('i2i');
    case 'text-to-video': return modes.has('t2v');
    case 'image-to-video': return modes.has('i2v');
    case 'reference-to-video': return modes.has('i2v') || modes.has('ref');
    case 'motion-control': return modes.has('motion');
    case 'video-to-video':
    case 'video-extend': return modes.has('v2v');
    default: return false;
  }
}

/**
 * Is this WaveSpeed model the same model as one VidLab already lists? Conservative on purpose:
 * all of these must hold, otherwise there is no match and both rows are shown.
 *  - the maker is the same (after WaveSpeed's slug is turned into a readable name)
 *  - the model's own name, with only a plain mode word removed from the end, equals the VidLab id
 *    (a leading "v" before a version number is ignored: seedream-v5.5 = seedream-5.5)
 *  - the kind (image or video) is the same and VidLab can do what this WaveSpeed type does
 * "turbo", "spicy", "black-friday" and the like are never a plain mode word, so they never match.
 * Returns the matching VidLab row or null.
 */
export function findVidlabMatch(wsModel, vidlabEntries) {
  const { prefix, family } = splitModelId(wsModel.model_id);
  const maker = makerName(prefix).toLowerCase();
  const kind = IMAGE_TYPES.has(wsModel.type) ? 'image' : 'video';
  const wanted = slugKey(family);
  for (const vl of vidlabEntries || []) {
    if (vl.route !== 'vidlab' || vl.kind !== kind) continue;
    if (vl.maker.toLowerCase() !== maker) continue;
    if (slugKey(vl.key.replace(/^vidlab:/, '')) !== wanted) continue;
    if (!vidlabCovers(vl, wsModel.type)) continue;
    return vl;
  }
  return null;
}
