import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAttachDetail, isAllowedAttachSrc, placeFace, placeRoom, removeRoom, appendPicture,
  personaPicturePath, mediaFileFromUrl, roomBodyFromResult, roomRemovalShifts, MAX_ROOM_NAME,
} from '../packages/studio/src/libraryAttach.js';

const UUID = '123e4567-e89b-12d3-a456-426614174000';

test('isAllowedAttachSrc: same-server api paths only', () => {
  assert.ok(isAllowedAttachSrc('/api/bof/personas/p1/refs/r1?thumb=1'));
  assert.ok(isAllowedAttachSrc('/api/bof/library/rooms/room-1/image'));
  assert.ok(!isAllowedAttachSrc('https://evil.example/x.jpg'));
  assert.ok(!isAllowedAttachSrc('//evil.example/api/bof/x'));
  assert.ok(!isAllowedAttachSrc('/api/bof/../secret'));
  assert.ok(!isAllowedAttachSrc('/api/other/x'));
  assert.ok(!isAllowedAttachSrc(null));
});

test('validateAttachDetail: target mismatch and junk', () => {
  assert.equal(validateAttachDetail(null, 'image').ok, false);
  assert.equal(validateAttachDetail({ target: 'video', pictures: [] }, 'image').reason, 'other target');
  assert.equal(validateAttachDetail({ target: 'image', pictures: [{ role: 'x', src: '/api/bof/a' }] }, 'image').ok, false);
  assert.equal(validateAttachDetail({ target: 'image' }, 'image').ok, false);
});

test('validateAttachDetail: keeps good pictures, drops bad, one room only, names trimmed', () => {
  const r = validateAttachDetail({
    target: 'image',
    prompt: 'hello',
    pictures: [
      { role: 'face', src: '/api/bof/personas/p1/refs/r2', name: '  Pat  ', personaId: 'p1', refId: 'r2' },
      { role: 'ref', src: 'https://x.test/a.jpg' },
      { role: 'room', src: '/api/bof/library/rooms/a/image', roomId: 'a' },
      { role: 'room', src: '/api/bof/library/rooms/b/image', roomId: 'b' },
      { role: 'product', src: '/api/bof/library/templates/t/file/p.jpg' },
    ],
  }, 'image');
  assert.equal(r.ok, true);
  assert.deepEqual(r.pictures.map((p) => p.role), ['face', 'room', 'product']);
  assert.equal(r.pictures[0].name, 'Pat');
  assert.equal(r.pictures[1].roomId, 'a');
  assert.equal(r.prompt, 'hello');
});

test('placeFace puts the face first and replaces the old face', () => {
  assert.deepEqual(placeFace(['a', 'b'], undefined, 'f'), ['f', 'a', 'b']);
  assert.deepEqual(placeFace(['f1', 'a', 'b'], 'f1', 'f2'), ['f2', 'a', 'b']);
  assert.deepEqual(placeFace(['a', 'f2'], 'f1', 'f2'), ['f2', 'a']);
});

test('placeRoom: first room appends last', () => {
  const r = placeRoom(['f', 'a'], null, 'r1', 5);
  assert.deepEqual(r.urls, ['f', 'a', 'r1']);
  assert.equal(r.index, 2);
  assert.equal(r.replaced, false);
});

test('placeRoom: new room replaces the old one at the same index; other numbers do not shift', () => {
  const before = ['f', 'r1', 'a', 'b'];
  const r = placeRoom(before, 'r1', 'r2', 4);
  assert.deepEqual(r.urls, ['f', 'r2', 'a', 'b']);
  assert.equal(r.index, 1);
  assert.equal(r.replaced, true);
  assert.equal(r.overflow, false);
  assert.deepEqual(before, ['f', 'r1', 'a', 'b'], 'input not mutated');
});

test('placeRoom: replacing works even when the list is full', () => {
  const r = placeRoom(['f', 'a', 'r1'], 'r1', 'r2', 3);
  assert.deepEqual(r.urls, ['f', 'a', 'r2']);
  assert.equal(r.overflow, false);
});

test('placeRoom: overflow leaves the list unchanged; old room missing is treated as new', () => {
  const full = placeRoom(['f', 'a'], null, 'r', 2);
  assert.equal(full.overflow, true);
  assert.deepEqual(full.urls, ['f', 'a']);
  const gone = placeRoom(['f', 'a'], 'r-removed', 'r2', 5);
  assert.deepEqual(gone.urls, ['f', 'a', 'r2']);
});

test('placeRoom: new room url already in the list is not duplicated', () => {
  const r = placeRoom(['r2', 'x', 'r1'], 'r1', 'r2', 5);
  assert.deepEqual(r.urls, ['r2', 'x'], 'x keeps its number; the old room slot (last) is the one dropped');
  assert.equal(r.index, 0);
  assert.equal(r.shifted, false);
});

test('placeRoom: duplicate branch follows the slot, not the url (reviewer case) and flags real shifts', () => {
  const a = placeRoom(['r2', 'product', 'r1'], 'r1', 'r2', 5);
  assert.deepEqual(a.urls, ['r2', 'product']);
  assert.equal(a.urls.indexOf('product'), 1, 'product was picture 2 and still is');
  const mid = placeRoom(['r1', 'p', 'q', 'r2'], 'r1', 'r2', 5);
  assert.deepEqual(mid.urls, ['p', 'q', 'r2']);
  assert.equal(mid.shifted, true, 'p and q moved up one place, so the caller must warn');
});

test('roomRemovalShifts: only when a later picture exists; room names cap at 60 like the server', () => {
  assert.equal(roomRemovalShifts(['f', 'r', 'a'], 'r'), true);
  assert.equal(roomRemovalShifts(['f', 'a', 'r'], 'r'), false);
  assert.equal(roomRemovalShifts(['f'], 'r'), false);
  assert.equal(MAX_ROOM_NAME, 60);
  assert.equal(roomBodyFromResult('x'.repeat(100), 'https://example.com/a.png').name.length, 60);
});

test('removeRoom and appendPicture', () => {
  assert.deepEqual(removeRoom(['f', 'r', 'a'], 'r'), ['f', 'a']);
  assert.deepEqual(appendPicture(['f'], 'a', 3), { urls: ['f', 'a'], overflow: false });
  assert.deepEqual(appendPicture(['f', 'a'], 'a', 3), { urls: ['f', 'a'], overflow: false });
  assert.deepEqual(appendPicture(['f', 'a'], 'b', 2), { urls: ['f', 'a'], overflow: true });
});

test('personaPicturePath: default face unchanged when refId absent', () => {
  assert.equal(personaPicturePath('p 1'), '/api/bof/personas/p%201/face');
  assert.equal(personaPicturePath('p1', 'r/2'), '/api/bof/personas/p1/refs/r%2F2');
});

test('mediaFileFromUrl: local media files only', () => {
  assert.equal(mediaFileFromUrl(`/api/media/bof-${UUID}-0.png`), `bof-${UUID}-0.png`);
  assert.equal(mediaFileFromUrl(`https://studio.example/api/media/bof-${UUID}-12.webp`), `bof-${UUID}-12.webp`);
  assert.equal(mediaFileFromUrl(`/api/media/../bof-${UUID}-0.png`), null);
  assert.equal(mediaFileFromUrl('https://cdn.example/a.png'), null);
  assert.equal(mediaFileFromUrl(`/api/media/bof-${UUID}-0.png.exe`), null);
  assert.equal(mediaFileFromUrl(undefined), null);
});

test('roomBodyFromResult: mediaFile for local, url for https, null otherwise', () => {
  assert.deepEqual(roomBodyFromResult(' Lounge ', `/api/media/bof-${UUID}-1.jpg`), { name: 'Lounge', mediaFile: `bof-${UUID}-1.jpg` });
  assert.deepEqual(roomBodyFromResult('Kitchen', 'https://cdn.example/a.png'), { name: 'Kitchen', url: 'https://cdn.example/a.png' });
  assert.equal(roomBodyFromResult('', 'https://cdn.example/a.png'), null);
  assert.equal(roomBodyFromResult('x', 'http://insecure.example/a.png'), null);
  assert.equal(roomBodyFromResult('x', '/somewhere/else.png'), null);
});
