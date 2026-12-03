import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMNI_MODEL_ID, clipLengthProblem, clipContentType, clipFileProblem, elementNameFor, defaultElementDescription,
  pickElementRefs, numberPictures, placeOmniPicture, removeOmniPicture, emptyOmniState, templateFileSrc,
  omniStateFromTemplateAttach, omniProblem, buildOmniParams, omniWirePayload,
} from '../packages/studio/src/libraryAttach.js';
import { videoModelCatalog, videoModelMenuEntryByVariantId } from '../packages/studio/src/modelFamilies.js';

const studio = (over = {}) => ({
  target: 'video', model: OMNI_MODEL_ID, prompt: 'Ava dances with @image_1 in @image_2.',
  element: { name: 'ava', description: 'Ava, the woman in these pictures', files: ['ref-1.jpg', 'ref-2.jpg', 'ref-3.jpg', 'ref-4.jpg'] },
  pictures: [{ role: 'product', file: 'in-product.jpg' }, { role: 'room', file: 'in-room.jpg' }],
  source: 'source.mp4', resolution: '720p', aspect_ratio: '9:16', ...over,
});
const attach = (st) => ({ target: 'video', template: { id: 'tpl-1', studio: st } });

test('clip length: 2-10 s allowed, message matches the server wording', () => {
  assert.equal(clipLengthProblem(2), null);
  assert.equal(clipLengthProblem(10), null);
  assert.equal(clipLengthProblem(null), null);
  assert.equal(clipLengthProblem(1.5), 'Clip must be 2–10 seconds; this one is 1.5 s');
  assert.equal(clipLengthProblem(12.04), 'Clip must be 2–10 seconds; this one is 12 s');
});

test('clip file checks: mp4/mov only, 60 MB cap', () => {
  assert.equal(clipContentType({ type: 'video/mp4' }), 'video/mp4');
  assert.equal(clipContentType({ type: '', name: 'A.MOV' }), 'video/quicktime');
  assert.equal(clipContentType({ type: 'video/webm', name: 'a.webm' }), null);
  assert.match(clipFileProblem({ type: 'video/webm', name: 'a.webm', size: 1 }), /mp4 or mov/);
  assert.match(clipFileProblem({ type: 'video/mp4', size: 61 * 1024 * 1024 }), /60 MB/);
  assert.equal(clipFileProblem({ type: 'video/mp4', size: 5 * 1024 * 1024 }), null);
});

test('element name: persona id lowered to kie rule', () => {
  assert.equal(elementNameFor('Ava'), 'ava');
  assert.equal(elementNameFor('ava-b'), 'ava_b');
  assert.equal(elementNameFor('9lives'), 'p_9lives');
  assert.equal(elementNameFor('x'.repeat(40)).length, 24);
  assert.equal(elementNameFor('***'), '');
  assert.equal(defaultElementDescription('Ava'), 'Ava, the woman in these reference pictures');
});

test('pickElementRefs: default face first, max four', () => {
  const refs = [{ id: 'a' }, { id: 'b' }, { id: 'c', isDefault: true }, { id: 'd' }, { id: 'e' }];
  assert.deepEqual(pickElementRefs(refs).map((r) => r.id), ['c', 'a', 'b', 'd']);
  assert.deepEqual(pickElementRefs(null), []);
});

test('numbering: labels follow list order; product/room replace in place so numbers hold', () => {
  let l = placeOmniPicture([], { role: 'product', src: 'p1' }).pictures;
  l = placeOmniPicture(l, { role: 'room', src: 'r1', roomId: 'x' }).pictures;
  l = placeOmniPicture(l, { role: 'image', src: 'e1' }).pictures;
  assert.deepEqual(numberPictures(l).map((p) => `${p.label}:${p.src}`), ['@image_1:p1', '@image_2:r1', '@image_3:e1']);
  const swapped = placeOmniPicture(l, { role: 'product', src: 'p2' }).pictures;
  assert.deepEqual(numberPictures(swapped).map((p) => `${p.label}:${p.src}`), ['@image_1:p2', '@image_2:r1', '@image_3:e1']);
  const room2 = placeOmniPicture(swapped, { role: 'room', src: 'r2' }).pictures;
  assert.equal(room2[1].src, 'r2');
  assert.equal(l.length, 3, 'input not mutated');
});

test('extras do not duplicate; overflow leaves the list unchanged; removal reports a shift', () => {
  const full = Array.from({ length: 6 }, (_, i) => ({ role: 'image', src: `e${i}` }));
  const o = placeOmniPicture(full, { role: 'image', src: 'new' });
  assert.equal(o.overflow, true);
  assert.equal(o.pictures.length, 6);
  assert.equal(placeOmniPicture(full, { role: 'image', src: 'e0' }).pictures.length, 6);
  assert.equal(placeOmniPicture([], { role: 'bogus', src: 'x' }).pictures.length, 0);
  assert.equal(removeOmniPicture(full, 5).shifted, false);
  const r = removeOmniPicture(full, 1);
  assert.equal(r.shifted, true);
  assert.equal(r.pictures[1].src, 'e2');
});

test('templateFileSrc: safe names only', () => {
  assert.equal(templateFileSrc('tpl-1', 'source.mp4'), '/api/bof/library/templates/tpl-1/file/source.mp4');
  assert.equal(templateFileSrc('tpl-1', '../x'), null);
  assert.equal(templateFileSrc('tpl/1', 'a.jpg'), null);
  assert.equal(templateFileSrc('tpl-1', 'a b.jpg'), null);
});

test('template attach maps to a complete Omni state, pictures in studio.pictures order', () => {
  const r = omniStateFromTemplateAttach(attach(studio()));
  assert.equal(r.ok, true);
  assert.equal(r.prompt, 'Ava dances with @image_1 in @image_2.');
  assert.equal(r.state.clip.src, '/api/bof/library/templates/tpl-1/file/source.mp4');
  assert.equal(r.state.clip.seconds, null);
  assert.equal(r.state.element.name, 'ava');
  assert.equal(r.state.element.images.length, 4);
  assert.equal(r.state.element.images[0].src, '/api/bof/library/templates/tpl-1/file/ref-1.jpg');
  assert.deepEqual(numberPictures(r.state.pictures).map((p) => [p.label, p.role]), [['@image_1', 'product'], ['@image_2', 'room']]);
  assert.equal(r.state.resolution, '720p');
  assert.equal(r.state.aspect_ratio, '9:16');
  assert.equal(r.notice, '');
});

test('template attach with no element pictures: notice, empty persona slot, rest kept', () => {
  const r = omniStateFromTemplateAttach(attach(studio({ element: { name: 'ava', description: 'd', files: [], missing_element: true } })));
  assert.equal(r.ok, true);
  assert.equal(r.state.element, null);
  assert.match(r.notice, /Pick a persona/);
  assert.equal(r.state.pictures.length, 2);
  assert.ok(r.state.clip);
  assert.equal(omniProblem(r.state, 'x'), 'Pick a persona (the woman who appears in the video).');
});

test('template attach: wrong model, no clip, bad picture, wrong target are refused', () => {
  assert.equal(omniStateFromTemplateAttach(attach(studio({ model: 'other' }))).ok, false);
  assert.equal(omniStateFromTemplateAttach(attach(studio({ source: null }))).ok, false);
  assert.equal(omniStateFromTemplateAttach(attach(studio({ pictures: [{ role: 'product', file: '../x' }] }))).ok, false);
  assert.equal(omniStateFromTemplateAttach(attach(studio({ pictures: [{ role: 'weird', file: 'a.jpg' }] }))).ok, false);
  assert.equal(omniStateFromTemplateAttach({ target: 'image', template: { id: 't', studio: studio() } }).ok, false);
  assert.equal(omniStateFromTemplateAttach(null).ok, false);
});

test('template attach: resolution/aspect fall back to 720p / 9:16; 1080p kept; image extras kept', () => {
  const a = omniStateFromTemplateAttach(attach(studio({ resolution: '4k', aspect_ratio: 'auto' }))).state;
  assert.equal(a.resolution, '720p');
  assert.equal(a.aspect_ratio, '9:16');
  const b = omniStateFromTemplateAttach(attach(studio({ resolution: '1080p', pictures: [{ role: 'image', file: 'x.jpg' }] }))).state;
  assert.equal(b.resolution, '1080p');
  assert.equal(b.pictures[0].role, 'image');
});

test('omniProblem and buildOmniParams: payload carries clip, element, images_list in order', () => {
  const s = omniStateFromTemplateAttach(attach(studio())).state;
  assert.equal(omniProblem(s, 'go'), null);
  assert.match(omniProblem(s, '  '), /prompt/);
  assert.match(omniProblem({ ...s, clip: null }, 'go'), /source clip/);
  assert.match(omniProblem({ ...s, clip: { ...s.clip, seconds: 14 } }, 'go'), /2–10 seconds/);
  const p = buildOmniParams(s, ' go ');
  assert.deepEqual(p, {
    model: OMNI_MODEL_ID, prompt: 'go',
    video_url: '/api/bof/library/templates/tpl-1/file/source.mp4',
    element: { name: 'ava', description: 'Ava, the woman in these pictures', images: [1, 2, 3, 4].map((n) => `/api/bof/library/templates/tpl-1/file/ref-${n}.jpg`) },
    images_list: ['/api/bof/library/templates/tpl-1/file/in-product.jpg', '/api/bof/library/templates/tpl-1/file/in-room.jpg'],
    resolution: '720p', aspect_ratio: '9:16',
  });
  assert.equal(omniProblem({ ...emptyOmniState() }, 'x'), 'Add the source clip first (the video to copy).');
});

test('wire payload forwards only the contract fields', () => {
  const params = { ...buildOmniParams(omniStateFromTemplateAttach(attach(studio())).state, 'go'), junk: 1, onRequestId() {}, request_id: 'r1' };
  const w = omniWirePayload(params);
  assert.deepEqual(Object.keys(w).sort(), ['aspect_ratio', 'element', 'images_list', 'prompt', 'request_id', 'resolution', 'video_url']);
});

test('Omni model is registered as its own selectable family', () => {
  const family = videoModelCatalog.familyByVariantId.get(OMNI_MODEL_ID);
  assert.ok(family);
  assert.equal(family.variants.v2v.length, 1);
  assert.match(family.name, /Kling 3\.0 Omni .* copy a clip \(night-shift model\)/);
  assert.ok(videoModelMenuEntryByVariantId.get(OMNI_MODEL_ID));
});
