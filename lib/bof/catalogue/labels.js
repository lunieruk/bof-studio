// Names and labels for the model catalogue. Pure functions, no imports.
// The label Haris sees is always "<real model name> · <route>", for example "Seedream 5.5 · VidLab".
// Upstream labels (KIE_AI, a bare "5.5") must never reach the picker.

export const ROUTE_LABELS = {
  vidlab: 'VidLab',
  wavespeed: 'WaveSpeed',
  fal: 'fal.ai',
  codex: 'Codex (free)',
};

// WaveSpeed model ids start with the maker's slug. Readable names for the ones seen in the live list.
export const MAKER_NAMES = {
  'wavespeed-ai': 'WaveSpeed AI',
  bytedance: 'ByteDance',
  kwaivgi: 'Kuaishou',
  alibaba: 'Alibaba',
  google: 'Google',
  minimax: 'MiniMax',
  vidu: 'Vidu',
  pixverse: 'PixVerse',
  'pruna-ai': 'Pruna AI',
  openai: 'OpenAI',
  'ideogram-ai': 'Ideogram',
  luma: 'Luma',
  'x-ai': 'xAI',
  'recraft-ai': 'Recraft',
  bria: 'Bria',
  heygen: 'HeyGen',
  'black-forest-labs': 'Black Forest Labs',
  pika: 'Pika',
  sync: 'Sync',
  lightricks: 'Lightricks',
  veed: 'VEED',
  runwayml: 'Runway',
  microsoft: 'Microsoft',
  'skywork-ai': 'Skywork',
  'sand-ai': 'Sand AI',
  krea: 'Krea',
  nvidia: 'NVIDIA',
  meta: 'Meta',
  sourceful: 'Sourceful',
  'z-ai': 'Z.ai',
  'character-ai': 'Character.AI',
  midjourney: 'Midjourney',
  leonardoai: 'Leonardo.Ai',
};

const UPPER = new Set(['ai', 'hd', 'ugc', 'vfx', 'lora', 'sdxl', 'ltx', 'r2v', 'i2v', 't2v', 'v2v', 'i2i', 't2i', 'gpt', 'sam', 'tts', 'asr', '3d', 'scail', 'ocr']);
const SMALL = new Set(['to', 'and', 'of', 'for', 'with']);

export function makerName(prefix) {
  const slug = String(prefix || '').toLowerCase();
  if (MAKER_NAMES[slug]) return MAKER_NAMES[slug];
  return slug
    .split('-')
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ') || 'Other';
}

/** "seedance-2.5" -> "Seedance 2.5", "text-to-video" -> "Text to Video", "seedream-v5.5" -> "Seedream 5.5". */
export function prettySlug(slug) {
  return String(slug || '')
    .split(/[-_\s/]+/)
    .filter(Boolean)
    .map((tok, i) => {
      const t = tok.replace(/^v(?=\d)/i, '');
      const lower = t.toLowerCase();
      if (UPPER.has(lower)) return lower.toUpperCase();
      if (i > 0 && SMALL.has(lower)) return lower;
      if (/^\d/.test(t)) return t;
      return t[0].toUpperCase() + t.slice(1);
    })
    .join(' ');
}

const NUMBER_ONLY = /^[\d.\s]+$/;

/**
 * A model name that is safe to show. Upstream tags are removed; a name that is only a number
 * ("5.5") gets its maker in front so it still says what it is.
 */
export function cleanName(name, maker) {
  let n = String(name || '')
    .replace(/\bKIE[_\s-]?AI\b/gi, '')
    .replace(/[·|]\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!n) n = 'Untitled model';
  if (NUMBER_ONLY.test(n)) n = `${maker || 'Model'} ${n}`.trim();
  return n;
}

export function routeLabel(route) {
  return ROUTE_LABELS[route] || route;
}

/** "<name> · <route>". */
export function displayLabel(name, route) {
  return `${name} · ${routeLabel(route)}`;
}
