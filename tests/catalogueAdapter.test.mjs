import test from 'node:test';
import assert from 'node:assert/strict';
import { entryToModels, registerCatalogueEntry, groupForPicker } from '../packages/studio/src/catalogueAdapter.js';

const entry = (over = {}) => ({
  key: 'wavespeed:bytedance/seedance-2.0/image-to-video', label: 'Seedance 2.0 Image to Video · WaveSpeed', name: 'Seedance 2.0 Image to Video', maker: 'ByteDance', route: 'wavespeed', routeLabel: 'WaveSpeed',
  kind: 'video', modes: ['i2v'], priceFrom: 0.36, featured: false, legacyEndpoints: [],
  params: { prompt: { required: true }, aspect_ratio: { values: ['16:9', '9:16'] }, resolution: { values: ['480p', '720p', '1080p'] }, duration: { min: 4, max: 15 }, images: { max: 1 }, end_image: {}, generate_audio: { values: [true, false] } },
  ...over,
});
const fakeStructs = () => ({ lists: { t2v: [], i2v: [], v2v: [] }, catalog: { families: [], familyById: new Map(), familyByVariantId: new Map(), variantById: new Map() }, entryByVariantId: new Map() });

test('a catalogue row becomes Muapi-shaped inputs the existing controls read', () => {
  const [{ mode, model }] = entryToModels(entry());
  assert.equal(mode, 'i2v');
  assert.equal(model.endpoint, 'wavespeed:bytedance/seedance-2.0/image-to-video');
  assert.deepEqual(model.inputs.aspect_ratio.enum, ['16:9', '9:16']);
  assert.deepEqual(model.inputs.resolution.enum, ['480p', '720p', '1080p']);
  assert.equal(model.inputs.resolution.default, '720p');
  assert.deepEqual([model.inputs.duration.minValue, model.inputs.duration.maxValue, model.inputs.duration.step], [4, 15, 1]);
  assert.equal(model.inputs.images_list.maxItems, 1);
  assert.equal(model.inputs.images_list.field, 'image');
  assert.equal(model.promptRequired, true);
  assert.ok(!/KIE/.test(model.name));
});

test('a row with several modes gets one model per studio mode, same endpoint, different ids', () => {
  const ms = entryToModels(entry({ key: 'vidlab:kling-3.0-omni', modes: ['t2v', 'i2v', 'ref', 'v2v'], params: { prompt: {}, images: { max: 4 }, videos: { max: 1 } } }));
  assert.deepEqual(ms.map((m) => m.mode), ['t2v', 'i2v', 'v2v']);
  assert.equal(new Set(ms.map((m) => m.model.id)).size, 3);
  assert.equal(new Set(ms.map((m) => m.model.endpoint)).size, 1);
  assert.equal(ms[0].model.id, 'vidlab:kling-3.0-omni');
});

test('registering puts the model in the studio lists and lookups once, and returns a picker entry', () => {
  const s = fakeStructs();
  const e = registerCatalogueEntry(s, entry());
  assert.equal(s.lists.i2v.length, 1);
  assert.equal(e.name, 'Seedance 2.0 Image to Video · WaveSpeed');
  assert.equal(e.family.provider_name, 'ByteDance');
  assert.equal(e.defaultVariant.mode, 'i2v');
  assert.equal(s.catalog.variantById.get(entry().key).model.endpoint, entry().key);
  assert.equal(s.entryByVariantId.get(entry().key), e);
  assert.equal(registerCatalogueEntry(s, entry()), e);
  assert.equal(s.lists.i2v.length, 1, 'second pick must not register again');
});

const rows = [
  entry({ key: 'vidlab:a', label: 'Alpha · VidLab', route: 'vidlab', maker: 'Acme', featured: true, modes: ['t2v'] }),
  entry({ key: 'vidlab:b', label: 'Beta · VidLab', route: 'vidlab', maker: 'Acme', modes: ['t2v', 'i2v'] }),
  entry({ key: 'wavespeed:scail', label: 'SCAIL · WaveSpeed', route: 'wavespeed', maker: 'WaveSpeed AI', modes: ['motion'] }),
];

test('picker groups: favourites first, featured, then makers with counts; chips and search filter', () => {
  const g = groupForPicker({ entries: rows, favourites: ['wavespeed:scail'], stars: ['wavespeed:scail'] });
  assert.deepEqual(g.favourites.map((e) => e.key), ['wavespeed:scail']);
  assert.deepEqual(g.featured.map((e) => e.key), ['vidlab:a']);
  assert.deepEqual(g.groups.map((x) => [x.maker, x.rows.length]), [['Acme', 2], ['WaveSpeed AI', 1]]);
  assert.deepEqual(groupForPicker({ entries: rows, route: 'wavespeed' }).groups.map((x) => x.maker), ['WaveSpeed AI']);
  assert.deepEqual(groupForPicker({ entries: rows, mode: 'motion' }).groups.flatMap((x) => x.rows.map((r) => r.key)), ['wavespeed:scail']);
  assert.deepEqual(groupForPicker({ entries: rows, mode: 'image' }).groups.flatMap((x) => x.rows.map((r) => r.key)), ['vidlab:b']);
  assert.deepEqual(groupForPicker({ entries: rows, search: 'scail' }).groups.length, 1);
  assert.equal(g.starred.has('wavespeed:scail'), true);
});

test('prices are honest about their unit: video rows say /s, image rows are per image, WaveSpeed rows say the price is checked', async () => {
  const { priceLabel, alsoOnText } = await import('../packages/studio/src/catalogueAdapter.js');
  assert.equal(priceLabel(entry({ priceFrom: 0.36, priceUnit: 'per second' })), 'from $0.36/s');
  assert.equal(priceLabel(entry({ priceFrom: 0.04, priceUnit: 'per image', kind: 'image' })), 'from $0.04');
  assert.equal(priceLabel(entry({ priceFrom: 0, priceUnit: 'free on the ChatGPT plan' })), 'Free');
  assert.equal(priceLabel(entry({ priceFrom: null })), '');
  assert.equal(alsoOnText({ kind: 'video', alsoOn: [{ route: 'wavespeed', priceFrom: 0.36 }] }), 'WaveSpeed from $0.36/s');
  assert.equal(alsoOnText({ kind: 'image', alsoOn: [{ route: 'vidlab', priceFrom: 0.1 }] }), 'VidLab from $0.1');
});

// ---------------- round 2 (2 Dec): Codex in the browser, degraded list, reload ----------------
import {
  pollAttemptsFor, effectiveBatchSize, isCodexModel, catalogueCacheUsable, classifyCatalogue, RETRY_FAILED_MS,
  restoreCatalogueSelection, pendingCatalogueRestore, withPendingSelection, CODEX_POLL_ATTEMPTS, DEFAULT_POLL_ATTEMPTS,
} from '../packages/studio/src/catalogueAdapter.js';

test('Codex jobs get about 8 minutes of polling instead of 2, and only Codex', () => {
  assert.equal(DEFAULT_POLL_ATTEMPTS * 2, 120);
  assert.equal(CODEX_POLL_ATTEMPTS * 2, 780);
  assert.equal(pollAttemptsFor('codex:gpt-image', 60), 390);
  assert.equal(pollAttemptsFor('codex:gpt-image#edit', 60), 390);
  assert.equal(pollAttemptsFor('vidlab:seedream-5.5', 60), 60);
  assert.equal(pollAttemptsFor('nano-banana-pro', 60), 60);
  assert.equal(pollAttemptsFor('codex:gpt-image', 500), 500, 'never shortens a longer limit');
});

test('batch size is forced to 1 for a Codex model and untouched for the rest', () => {
  assert.equal(effectiveBatchSize('codex:gpt-image', 4), 1);
  assert.equal(effectiveBatchSize('codex:gpt-image#edit', 3), 1);
  assert.equal(effectiveBatchSize('vidlab:seedream-5.5', 4), 4);
  assert.equal(isCodexModel('wavespeed:codex:gpt-image'), false);
});

test('the client keeps a good catalogue for the page, a failed or degraded one only ~30 s', () => {
  assert.equal(catalogueCacheUsable(undefined, 0), false);
  assert.equal(catalogueCacheUsable({ status: 'ready', at: 0 }, 99 * 60 * 1000), true);
  assert.equal(catalogueCacheUsable({ status: 'failed', at: 1000 }, 1000 + RETRY_FAILED_MS - 1), true);
  assert.equal(catalogueCacheUsable({ status: 'failed', at: 1000 }, 1000 + RETRY_FAILED_MS), false);
  assert.equal(catalogueCacheUsable({ status: 'degraded', at: 1000 }, 1000 + RETRY_FAILED_MS + 1), false);
});

test('a degraded or empty answer sends the studio to its old picker; a normal one gets the new picker', () => {
  assert.equal(classifyCatalogue({ entries: [{ key: 'x' }], degraded: true }).status, 'degraded');
  assert.equal(classifyCatalogue({ entries: [{ key: 'x' }], degraded: false }).status, 'ready');
  assert.equal(classifyCatalogue({ entries: [] }).status, 'failed');
  assert.equal(classifyCatalogue(null).status, 'failed');
});

test('reload: a saved catalogue pick is restored from the loaded catalogue, i2v variant included', () => {
  const e = entry({ key: 'wavespeed:bytedance/seedance-2.0/image-to-video', modes: ['i2v', 'ref'] });
  const s = fakeStructs();
  const id = 'wavespeed:bytedance/seedance-2.0/image-to-video';
  const r = restoreCatalogueSelection(s, [entry({ key: 'vidlab:other' }), e], id);
  assert.equal(r.variant.model.id, id);
  assert.equal(r.variant.mode, 'i2v');
  assert.equal(r.pickerEntry.family.id, `cat-${id}`);
  // a variant id with a suffix finds that variant
  const e2 = entry({ key: 'vidlab:x', modes: ['t2v', 'i2v'], route: 'vidlab', label: 'X · VidLab' });
  const r2 = restoreCatalogueSelection(fakeStructs(), [e2], 'vidlab:x#i2v');
  assert.equal(r2.variant.model.id, 'vidlab:x#i2v');
  assert.equal(r2.variant.mode, 'i2v');
  // a row that has gone from the catalogue, or an ordinary id: nothing to restore
  assert.equal(restoreCatalogueSelection(fakeStructs(), [e], 'wavespeed:gone/model'), null);
  assert.equal(restoreCatalogueSelection(fakeStructs(), [e], 'nano-banana-pro'), null);
});

test('reload: a pending pick is written back as it was saved, not overwritten by the default', () => {
  const FIELDS = ['selectedModelId', 'selectedFamilyId', 'imageMode', 'selectedAr'];
  const saved = { selectedModelId: 'vidlab:seedream-5.5', selectedFamilyId: 'cat-vidlab:seedream-5.5', imageMode: false, selectedAr: '9:16', prompt: 'x' };
  const known = new Set(['nano-banana-pro']);
  const pending = pendingCatalogueRestore(saved, FIELDS, (id) => known.has(id));
  assert.equal(pending.id, 'vidlab:seedream-5.5');
  assert.deepEqual(pending.snapshot, { selectedModelId: 'vidlab:seedream-5.5', selectedFamilyId: 'cat-vidlab:seedream-5.5', imageMode: false, selectedAr: '9:16' });
  const defaults = { selectedModelId: 'nano-banana-pro', selectedFamilyId: 'fam', imageMode: false, selectedAr: '1:1' };
  assert.deepEqual(withPendingSelection(pending, defaults), pending.snapshot, 'saved pick persisted while pending');
  assert.deepEqual(withPendingSelection(null, defaults), defaults, 'once applied or replaced by hand, the real selection is saved');
  // an ordinary saved model, or one the studio already knows, is not pending
  assert.equal(pendingCatalogueRestore({ selectedModelId: 'nano-banana-pro' }, FIELDS, (id) => known.has(id)), null);
  assert.equal(pendingCatalogueRestore({ selectedModelId: 'vidlab:x' }, FIELDS, () => true), null);
  assert.equal(pendingCatalogueRestore(null, FIELDS, () => false), null);
});
