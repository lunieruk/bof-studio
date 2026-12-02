// Turns a catalogue row (from /api/bof/catalogue) into the Muapi-shaped model objects the studio's
// existing controls already understand (inputs.aspect_ratio.enum, inputs.resolution.enum,
// inputs.duration min/max, inputs.images_list ...), and registers them next to the static models.
// Pure functions: the structures to register into are passed in, so this runs under `node --test`.

const MODE_OF = { t2i: 't2i', i2i: 'i2i', t2v: 't2v', i2v: 'i2v', ref: 'i2v', avatar: 'i2v', motion: 'v2v', v2v: 'v2v' };
const SUFFIX = { i2i: '#edit', i2v: '#i2v', v2v: '#v2v' };

function inputsFor(entry) {
  const p = entry.params || {};
  const inputs = { prompt: { type: 'string', title: 'Prompt', name: 'prompt', description: 'Describe what you want.' } };
  if (p.aspect_ratio?.values?.length) {
    inputs.aspect_ratio = { type: 'string', title: 'Aspect Ratio', name: 'aspect_ratio', enum: p.aspect_ratio.values, default: p.aspect_ratio.values[0] };
  }
  if (p.resolution?.values?.length) {
    const v = p.resolution.values.filter((x) => !String(x).includes('+'));
    const list = v.length ? v : p.resolution.values;
    inputs.resolution = { type: 'string', title: 'Resolution', name: 'resolution', enum: list, default: list.find((x) => /^(720p|1k)$/i.test(x)) || list[0] };
  }
  if (p.duration && (p.duration.min !== undefined || p.duration.max !== undefined)) {
    const min = p.duration.min ?? 1;
    const max = p.duration.max ?? Math.max(min, 10);
    inputs.duration = { type: 'int', title: 'Duration', name: 'duration', minValue: min, maxValue: Math.min(max, min + 30), step: 1, default: Math.min(Math.max(5, min), max) };
  }
  if (p.generate_audio) inputs.generate_audio = { type: 'boolean', title: 'Generate Audio', name: 'generate_audio', default: true };
  if (p.images) inputs.images_list = { type: 'array', title: 'Reference images', name: 'images_list', field: 'image', maxItems: Number(p.images.max) || 1, items: { type: 'string' } };
  if (p.videos || p.video) inputs.videos_list = { type: 'array', title: 'Video', name: 'videos_list', field: 'video', maxItems: Number(p.videos?.max || p.video?.max) || 1, items: { type: 'string' } };
  return inputs;
}

/** One model object per studio mode this row can serve. Same endpoint (the catalogue key) for all. */
export function entryToModels(entry) {
  const modes = [];
  for (const m of entry.modes || []) {
    const mode = MODE_OF[m];
    if (mode && !modes.includes(mode)) modes.push(mode);
  }
  if (!modes.length) modes.push(entry.kind === 'image' ? 't2i' : 't2v');
  const inputs = inputsFor(entry);
  return modes.map((mode, i) => {
    const id = i === 0 ? entry.key : `${entry.key}${SUFFIX[mode] || `#${mode}`}`;
    return {
      mode,
      model: {
        id,
        name: entry.label,
        endpoint: entry.key,
        hasPrompt: true,
        promptRequired: !!entry.params?.prompt?.required,
        inputs: { ...inputs },
        provider: 'catalogue',
        provider_name: entry.maker,
      },
    };
  });
}

/**
 * Register a row with the studio's structures. `s` = { lists: {t2i:[], i2i:[]...}, catalog, entryByVariantId }.
 * Returns the picker entry the studio's own handleModelSelect expects. Registering twice is a no-op.
 */
export function registerCatalogueEntry(s, entry) {
  const familyId = `cat-${entry.key}`;
  const existing = s.catalog.familyById.get(familyId);
  if (existing) return s.entryByVariantId.get(existing.variants[Object.keys(existing.variants).find((m) => existing.variants[m].length)][0].model.id);
  const family = {
    id: familyId, name: entry.label, provider: 'catalogue', provider_name: entry.maker,
    variants: {}, supports: {}, freshness: 0, sortFreshness: 0,
    searchText: `${entry.label} ${entry.maker} ${entry.key}`.toLowerCase(),
  };
  const pickerEntry = {
    id: `${familyId}:${entry.key}`, family, name: entry.label, variantIds: new Set(), variantsByMode: {}, defaultVariant: null,
    searchText: family.searchText,
  };
  for (const { mode, model } of entryToModels(entry)) {
    (s.lists[mode] ||= []).push(model);
    const variant = { model, mode, freshness: 0, familyId };
    (family.variants[mode] ||= []).push(variant);
    family.supports[mode] = true;
    s.catalog.familyByVariantId.set(model.id, family);
    s.catalog.variantById.set(model.id, variant);
    pickerEntry.variantIds.add(model.id);
    pickerEntry.variantsByMode[mode] ||= variant;
    pickerEntry.defaultVariant ||= variant;
    s.entryByVariantId.set(model.id, pickerEntry);
  }
  s.catalog.families.push(family);
  s.catalog.familyById.set(familyId, family);
  return pickerEntry;
}

/** Group rows for the picker: favourites, featured, and all models by maker. */
export function groupForPicker({ entries, favourites = [], stars = [], search = '', route = 'all', mode = 'all' }) {
  // Loose match: case, spaces, dots, dashes and slashes are ignored, and every word must appear,
  // so "z-image", "z image" and "seedream 5.5" all find what Haris means.
  const norm = (t) => String(t).toLowerCase().replace(/[\s._\-/·]+/g, '');
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean).map(norm).filter(Boolean);
  const q = words.length > 0;
  const modeMatch = (e) => mode === 'all' || (e.modes || []).some((m) => (mode === 'text' ? /^t2/.test(m) : mode === 'image' ? /^i2/.test(m) : mode === 'reference' ? m === 'ref' : mode === 'motion' ? m === 'motion' : false));
  const ok = (e) => (route === 'all' || e.route === route) && modeMatch(e) && (!q || ((hay) => words.every((w) => hay.includes(w)) || hay.includes(words.join('')))(norm(`${e.label} ${e.maker} ${e.key}`)));
  const visible = entries.filter(ok);
  const byKey = new Map(visible.map((e) => [e.key, e]));
  const fav = favourites.map((k) => byKey.get(k)).filter(Boolean);
  const featured = visible.filter((e) => e.featured && !favourites.includes(e.key));
  const makers = new Map();
  for (const e of visible) (makers.get(e.maker) || makers.set(e.maker, []).get(e.maker)).push(e);
  const groups = [...makers.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([maker, rows]) => ({ maker, rows: rows.sort((a, b) => a.label.localeCompare(b.label)) }));
  return { favourites: fav, featured, groups, starred: new Set(stars) };
}
