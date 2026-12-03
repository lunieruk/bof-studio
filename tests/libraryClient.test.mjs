import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../packages/studio/src/library.js';

test('URL builders encode and add thumb/filters', () => {
  assert.equal(L.personaRefImageUrl('a b', 'r/1', true), '/api/bof/personas/a%20b/refs/r%2F1?thumb=1');
  assert.equal(L.personaRefImageUrl('p', 'r'), '/api/bof/personas/p/refs/r');
  assert.equal(L.roomImageUrl('x', true), '/api/bof/library/rooms/x/image?thumb=1');
  assert.equal(L.roomsUrl('waiting'), '/api/bof/library/rooms?status=waiting');
  assert.equal(L.templatesUrl(), '/api/bof/library/templates');
  assert.equal(L.templatesUrl({ date: '2026-01-02', persona: 'p1' }), '/api/bof/library/templates?date=2026-01-02&persona=p1');
  assert.equal(L.templatesUrl({ persona: 'p1' }), '/api/bof/library/templates?persona=p1');
  assert.equal(L.templateFileUrl('d--p-1', 'preview.mp4'), '/api/bof/library/templates/d--p-1/file/preview.mp4');
});

test('groupPersonas puts retired last, active by name, missing status = active', () => {
  const g = L.groupPersonas([
    { id: 'b', name: 'Bea' }, { id: 'z', name: 'Zed', status: 'retired' },
    { id: 'a', name: 'Amy', status: 'active' }, null, { name: 'noid' },
  ]);
  assert.deepEqual(g.active.map((p) => p.id), ['a', 'b']);
  assert.deepEqual(g.retired.map((p) => p.id), ['z']);
  assert.deepEqual(L.groupPersonas(undefined), { active: [], retired: [] });
});

test('sortRefs: default first, then kind, then numeric label', () => {
  const s = L.sortRefs([
    { id: '1', kind: 'body', label: 'b' }, { id: '2', kind: 'face', label: 'f10' },
    { id: '3', kind: 'face', label: 'f2' }, { id: '4', kind: 'eyes', label: 'e', isDefault: true },
  ]);
  assert.deepEqual(s.map((r) => r.id), ['4', '3', '2', '1']);
});

test('sortRooms newest first; sortTemplates and groupTemplatesByDate', () => {
  assert.deepEqual(L.sortRooms([{ id: 'o', addedAt: '2026-01-01' }, { id: 'n', addedAt: '2026-02-01' }]).map((r) => r.id), ['n', 'o']);
  const ts = [
    { id: 'a', date: '2026-01-01', persona: 'p', slot: '02' },
    { id: 'b', date: '2026-01-02', persona: 'q', slot: '01' },
    { id: 'c', date: '2026-01-01', persona: 'p', slot: '01' },
  ];
  assert.deepEqual(L.sortTemplates(ts).map((t) => t.id), ['b', 'c', 'a']);
  const g = L.groupTemplatesByDate(ts);
  assert.deepEqual(g.map((x) => [x.date, x.items.length]), [['2026-01-02', 1], ['2026-01-01', 2]]);
  assert.deepEqual(L.templatePersonas(ts), ['p', 'q']);
});

test('base64Bytes and stripDataUrl', () => {
  assert.equal(L.base64Bytes('aGVsbG8='), 5);
  assert.equal(L.base64Bytes('aGk='), 2);
  assert.equal(L.base64Bytes('YWJj'), 3);
  assert.equal(L.base64Bytes('data:image/png;base64,aGVsbG8='), 5);
  assert.equal(L.base64Bytes(''), 0);
  assert.equal(L.base64Bytes(null), 0);
  assert.equal(L.stripDataUrl('data:image/png;base64,QUJD'), 'QUJD');
  assert.equal(L.stripDataUrl('QUJD'), 'QUJD');
});

test('defaultRoomName tidies file names', () => {
  assert.equal(L.defaultRoomName('cosy_bedroom-2.JPG'), 'cosy bedroom 2');
  assert.equal(L.defaultRoomName(''), 'New room');
});

test('buildAttachDetail follows the contract', () => {
  const d = L.buildAttachDetail('image', [
    { role: 'face', src: '/x', name: 'N', personaId: 'p', refId: 'r', junk: 1 },
    { role: 'room', src: '/y', name: 'R', roomId: 'rm' },
    { role: 'ref' },
  ]);
  assert.deepEqual(d, { target: 'image', pictures: [
    { role: 'face', src: '/x', name: 'N', personaId: 'p', refId: 'r' },
    { role: 'room', src: '/y', name: 'R', roomId: 'rm' },
  ] });
  assert.equal(L.buildAttachDetail('weird', []).target, 'image');
  assert.equal(L.buildAttachDetail('video', [], 'hi').prompt, 'hi');
});

test('attachPersonaRef and attachRoom build same-origin sources', () => {
  const d = L.attachPersonaRef({ id: 'p', name: 'Pat' }, { id: 'r1', label: 'front' }, 'face');
  assert.equal(d.pictures[0].role, 'face');
  assert.equal(d.pictures[0].src, '/api/bof/personas/p/refs/r1');
  assert.equal(d.pictures[0].personaId, 'p');
  assert.equal(L.attachPersonaRef({ id: 'p' }, { id: 'r' }, 'x').pictures[0].role, 'ref');
  const r = L.attachRoom({ id: 'rm', name: 'Loft' });
  assert.deepEqual(r.pictures[0], { role: 'room', src: '/api/bof/library/rooms/rm/image', name: 'Loft', roomId: 'rm' });
});

test('sendAttach dispatches attach then switch-tab', () => {
  const seen = [];
  globalThis.window = { dispatchEvent: (e) => seen.push([e.type, e.detail]) };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init.detail; } };
  const detail = L.attachRoom({ id: 'rm', name: 'Loft' });
  assert.equal(L.sendAttach(detail), true);
  assert.deepEqual(seen.map((s) => s[0]), ['bof:library-attach', 'bof:switch-tab']);
  assert.deepEqual(seen[1][1], { tab: 'image' });
  delete globalThis.window;
  assert.equal(L.sendAttach(detail), false);
});

test('verdictTone', () => {
  assert.equal(L.verdictTone('pass'), 'good');
  assert.equal(L.verdictTone('FAIL'), 'bad');
  assert.equal(L.verdictTone('maybe'), 'warn');
  assert.equal(L.verdictTone(''), 'none');
});

import { canUseInStudio, buildTemplateAttachDetail, parseClipResponse } from '../packages/studio/src/library.js';

test('canUseInStudio: only Omni templates that carry a source clip', () => {
  assert.equal(canUseInStudio({ studio: { model: 'kling-3-omni-transformation', source: 'source.mp4' } }), true);
  assert.equal(canUseInStudio({ studio: { model: 'kling-3-omni-transformation', source: null } }), false);
  assert.equal(canUseInStudio({ studio: { model: 'seedance', source: 'source.mp4' } }), false);
  assert.equal(canUseInStudio({}), false);
  assert.equal(canUseInStudio(null), false);
});

test('buildTemplateAttachDetail and parseClipResponse', () => {
  const studio = { model: 'kling-3-omni-transformation', source: 'source.mp4' };
  assert.deepEqual(buildTemplateAttachDetail({ id: 't1', studio }), { target: 'video', template: { id: 't1', studio } });
  assert.deepEqual(parseClipResponse({ clip: '/api/bof/clips/abc.mp4', seconds: 5.2, width: 720, height: 1280 }),
    { clip: '/api/bof/clips/abc.mp4', seconds: 5.2, width: 720, height: 1280 });
  assert.throws(() => parseClipResponse({ clip: 'https://x.test/a.mp4' }), /did not accept/);
  assert.throws(() => parseClipResponse(null), /did not accept/);
});
