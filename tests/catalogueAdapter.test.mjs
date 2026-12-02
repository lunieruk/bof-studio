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
