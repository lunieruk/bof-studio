// fal.ai's chosen models -> normalised catalogue rows. fal rows are always their own rows: they are
// never folded into a VidLab row, because fal prices and model versions differ from VidLab's.

import { makerName } from './labels.js';
import { makeEntry, buildTags } from './shape.js';
import { schemaToParams } from '../wavespeed.js';

const MODE_OF_SUFFIX = {
  'text-to-video': 't2v',
  'image-to-video': 'i2v',
  'reference-to-video': 'ref',
  'text-to-image': 't2i',
  'image-to-image': 'i2i',
};
const MODE_WORDS = {
  'text-to-video': 'Text to Video',
  'image-to-video': 'Image to Video',
  'reference-to-video': 'Reference to Video',
  'text-to-image': 'Text to Image',
  'image-to-image': 'Image to Image',
};

// Readable family names. fal's own display names are uneven ("Kling Video", "[Pro]" on a standard model).
const FAMILY_NAMES = {
  'bytedance/seedance-2.0/fast': 'Seedance 2.0 Fast',
  'bytedance/seedance-2.0': 'Seedance 2.0',
  'bytedance/seedance-2.5/flash': 'Seedance 2.5 Flash',
  'bytedance/seedance-2.5': 'Seedance 2.5',
  'kling/v4/flash': 'Kling 4.0 Flash',
  'kling/v4': 'Kling 4.0',
  'fal-ai/kling-video/v3/standard': 'Kling 3.0 Standard',
  'fal-ai/kling-video/v3/pro': 'Kling 3.0 Pro',
  'fal-ai/kling-video/o3/standard': 'Kling O3 Standard',
  'fal-ai/kling-video/o3/pro': 'Kling O3 Pro',
};

/** "kling/v4/flash/image-to-video" -> { family: "kling/v4/flash", suffix: "image-to-video" }. */
export function splitFalId(id) {
  const parts = String(id).split('/');
  const last = parts[parts.length - 1];
  if (MODE_OF_SUFFIX[last] && parts.length > 1) return { family: parts.slice(0, -1).join('/'), suffix: last };
  return { family: parts.join('/'), suffix: null };
}

export function falMaker(id) {
  const owner = String(id).split('/')[0];
  if (/kling/i.test(id)) return 'Kuaishou';
  if (owner === 'bytedance') return 'ByteDance';
  if (owner === 'fal-ai') return 'fal';
  return makerName(owner);
}

export function falName(model) {
  const { family, suffix } = splitFalId(model.model_id);
  const base = FAMILY_NAMES[family];
  if (base) return suffix ? `${base} ${MODE_WORDS[suffix]}` : base;
  return model.name || model.model_id;
}

export function falModes(model) {
  const { suffix } = splitFalId(model.model_id);
  if (suffix) return [MODE_OF_SUFFIX[suffix]];
  return [String(model.category || '').includes('image-to') ? 'i2v' : 't2v'];
}

/** Picker price: USD per second for the model's cheapest ordinary run, from fal's own estimate; null if unknown. */
export function falPrice(model) {
  return Number.isFinite(model.priceFrom) && model.priceFrom > 0 ? { priceFrom: model.priceFrom, priceUnit: 'per second' } : { priceFrom: null, priceUnit: null };
}

export function normaliseFal(models) {
  return (models || []).filter((m) => m && m.model_id).map((m) => {
    const modes = falModes(m);
    const params = schemaToParams(m);
    const kind = modes.some((x) => x === 't2i' || x === 'i2i') ? 'image' : 'video';
    return makeEntry({
      key: `fal:${m.model_id}`,
      name: falName(m),
      maker: falMaker(m.model_id),
      route: 'fal',
      kind,
      modes,
      ...falPrice(m),
      description: m.description || '',
      tags: buildTags({ modes, params }),
      example: null,
      params,
    });
  });
}
