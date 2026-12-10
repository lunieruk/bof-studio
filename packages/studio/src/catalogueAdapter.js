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
  if (p.generate_audio) inputs.generate_audio = { type: 'boolean', title: 'Generate Audio', name: 'generate_audio', default: typeof p.generate_audio.default === 'boolean' ? p.generate_audio.default : true };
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

/** "Free", "from $0.04" (per image) or "from $0.36/s" (per second rows), or "" when unknown. */
export function priceLabel(e) {
  if (e.priceFrom === 0) return 'Free';
  if (e.priceFrom === null || e.priceFrom === undefined) return '';
  const n = e.priceFrom < 0.1 ? e.priceFrom.toFixed(3).replace(/0$/, '') : e.priceFrom.toFixed(2);
  return `from $${n}${e.priceUnit === 'per second' ? '/s' : ''}`;
}

/** The "also on" line for a row, e.g. "WaveSpeed from $0.04". Video prices carry "/s". */
export function alsoOnText(e) {
  return [...new Set((e.alsoOn || []).map((a) => `${a.route === 'wavespeed' ? 'WaveSpeed' : 'VidLab'}${a.priceFrom ? ` from $${a.priceFrom}${e.kind === 'video' ? '/s' : ''}` : ''}`))].join(', ');
}

// ---------------- Codex in the browser, retry timing, and restoring a saved pick ----------------

export const CATALOGUE_KEY_RE = /^(vidlab|wavespeed|fal|codex):/;
export const CODEX_KEY = 'codex:gpt-image';
export const POLL_INTERVAL_MS = 2000;
export const DEFAULT_POLL_ATTEMPTS = 60; // about 2 minutes
export const CODEX_POLL_ATTEMPTS = 390; // about 13 minutes: one queued Codex job (up to 6 min) plus this one (up to 6 min)
export const RETRY_FAILED_MS = 30 * 1000;

export const isCatalogueId = (id) => typeof id === 'string' && CATALOGUE_KEY_RE.test(id);
/** The catalogue key behind a studio model id ("vidlab:x#i2v" -> "vidlab:x"). */
export const catalogueKeyOf = (id) => String(id).split('#')[0];
export const isCodexModel = (id) => typeof id === 'string' && catalogueKeyOf(id) === CODEX_KEY;

/** How many 2-second polls the browser makes before giving up on a job for this endpoint. */
export function pollAttemptsFor(endpoint, base = DEFAULT_POLL_ATTEMPTS) {
  return isCodexModel(endpoint) ? Math.max(base, CODEX_POLL_ATTEMPTS) : base;
}

/** Codex does one picture at a time: whatever the stepper says, it is 1 for a Codex model. */
export function effectiveBatchSize(modelId, batchSize) {
  return isCodexModel(modelId) ? 1 : batchSize;
}

/** A ready answer is kept for the page's life; a failed or degraded one only about 30 seconds. */
export function catalogueCacheUsable(entry, now = Date.now()) {
  if (!entry) return false;
  return entry.status === 'ready' || now - (entry.at || 0) < RETRY_FAILED_MS;
}

/** What the studio does with a catalogue answer: 'ready' (new picker) or 'legacy' (old static picker, maybe with a note). */
export function classifyCatalogue(data) {
  if (!data || !Array.isArray(data.entries) || data.entries.length === 0) return { status: 'failed' };
  if (data.degraded) return { status: 'degraded', data };
  return { status: 'ready', data };
}

export const LEGACY_NOTE = 'Showing the built-in model list: the live model list could not be loaded just now. It will retry in a moment.';

/**
 * A saved model id that is a catalogue key is only a model again once its row has been registered.
 * Finds the row in the loaded catalogue, registers it, and returns { pickerEntry, variant } for the
 * saved id (or its default variant), or null if the row is gone (the studio then keeps its default).
 */
export function restoreCatalogueSelection(structs, entries, savedId) {
  if (!isCatalogueId(savedId)) return null;
  const key = catalogueKeyOf(savedId);
  const entry = (entries || []).find((e) => e.key === key);
  if (!entry) return null;
  // A row the studio already knew under its old ids keeps its old controls, as a manual pick would.
  for (const id of entry.legacyEndpoints || []) {
    const known = structs.entryByVariantId.get(id);
    if (known) return { pickerEntry: known, variant: known.defaultVariant };
  }
  const pickerEntry = registerCatalogueEntry(structs, entry);
  const variant = pickerEntry && [...Object.values(pickerEntry.variantsByMode)].find((v) => v.model.id === savedId) || pickerEntry?.defaultVariant;
  return pickerEntry && variant ? { pickerEntry, variant } : null;
}

/**
 * Reload safety. A saved model id that is a catalogue key cannot be restored until the catalogue
 * has loaded and its row is registered, so the studio notes it as pending, keeps the saved
 * selection in what it writes back (rather than overwriting it with the default), and applies it
 * once the catalogue is ready. `saved` is the parsed localStorage state; `fields` names the keys
 * that belong to the selection (model id first); `isKnown(id)` says whether the studio already has it.
 */
export function pendingCatalogueRestore(saved, fields, isKnown) {
  const id = saved?.[fields[0]];
  if (!isCatalogueId(id) || isKnown(id)) return null;
  const snapshot = {};
  for (const f of fields) if (saved[f] !== undefined) snapshot[f] = saved[f];
  return { id, snapshot };
}

/** What to persist: the studio's current selection, unless a catalogue restore is still pending. */
export function withPendingSelection(pending, current) {
  return pending ? { ...current, ...pending.snapshot } : current;
}
