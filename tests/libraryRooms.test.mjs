import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listRooms, createRoom, patchRoom, deleteRoom, readRoomImage, MAX_ROOMS } from '../lib/bof/library/rooms.js';
import { processImage } from '../lib/bof/library/image.js';
import { guardWrite, readJsonBody } from '../lib/bof/library/http.js';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('picture-bytes')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const b64 = (b) => b.toString('base64');

// fake sharp: records its options and "re-encodes" to a JPEG-looking buffer
function fakeSharp(log = []) {
  return async () => (input, opts) => {
    log.push({ input, opts });
    const chain = {
      rotate: () => chain,
      resize: (o) => { chain.side = o.width; return chain; },
      jpeg: () => chain,
      toBuffer: async () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`side${chain.side}`)]),
    };
    return chain;
  };
}
const FREE = async () => ({ bavail: 1e6, bsize: 4096 });

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lib-rooms-'));
  const media = mkdtempSync(path.join(os.tmpdir(), 'lib-media-'));
  mkdirSync(path.join(root, 'rooms'), { recursive: true });
  const env = { BOF_LIBRARY_DIR: root, BOF_STUDIO_MEDIA_DIR: media };
  const importRoom = (id, extra = {}) => {
    mkdirSync(path.join(root, 'rooms', id), { recursive: true });
    writeFileSync(path.join(root, 'rooms', id, 'room.json'), JSON.stringify({ id, name: `Room ${id}`, status: 'waiting', kind: 'room', account: 'acct', persona: '', source: { type: 'import', from: 'secret-source', date: '2026-11-30' }, note: '', addedAt: '2026-11-30T00:00:00Z', ...extra }));
    writeFileSync(path.join(root, 'rooms', id, 'img.jpg'), JPEG);
  };
  const clean = () => { rmSync(root, { recursive: true, force: true }); rmSync(media, { recursive: true, force: true }); };
  return { root, media, env, importRoom, clean };
}

test('list: saved by default, waiting and all on request; import source path never leaks', async () => {
  const s = setup();
  try {
    s.importRoom('r1', { status: 'saved' });
    s.importRoom('r2');
    assert.deepEqual((await listRooms({ env: s.env })).map((r) => r.id), ['r1']);
    assert.deepEqual((await listRooms({ env: s.env, status: 'waiting' })).map((r) => r.id), ['r2']);
    assert.equal((await listRooms({ env: s.env, status: 'all' })).length, 2);
    const r = (await listRooms({ env: s.env }))[0];
    assert.deepEqual(Object.keys(r).sort(), ['account', 'addedAt', 'id', 'kind', 'name', 'note', 'persona', 'source', 'status']);
    assert.deepEqual(r.source, { type: 'import', date: '2026-11-30' });
    assert.deepEqual(await listRooms({ env: {} }), []);
  } finally { s.clean(); }
});

test('create from base64: sniffed, re-encoded by sharp with a pixel cap, saved, userEdited', async () => {
  const s = setup();
  try {
    const log = [];
    const room = await createRoom({ name: '  Pink   bedroom ', imageBase64: `data:image/png;base64,${b64(PNG)}`, note: 'nice' }, { env: s.env, loadSharp: fakeSharp(log), statfs: FREE });
    assert.equal(room.status, 'saved');
    assert.equal(room.name, 'Pink bedroom');
    assert.equal(room.source.type, 'upload');
    assert.match(room.id, /^up-[0-9a-f]{12}$/);
    assert.equal(log[0].opts.limitInputPixels, 40e6);
    const dir = path.join(s.root, 'rooms', room.id);
    assert.deepEqual(readdirSync(dir).sort(), ['img.jpg', 'room.json', 'thumb.jpg']);
    assert.equal(readFileSync(path.join(dir, 'img.jpg')).subarray(3).toString(), 'side2048');
    assert.equal(readFileSync(path.join(dir, 'thumb.jpg')).subarray(3).toString(), 'side360');
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'room.json'), 'utf8')).userEdited, true);
    assert.equal(readdirSync(path.join(s.root, 'rooms')).filter((n) => n.startsWith('.tmp-')).length, 0);
    assert.equal((await listRooms({ env: s.env }))[0].id, room.id);
    assert.equal((await readRoomImage(room.id, { env: s.env, thumb: true })).buffer.subarray(3).toString(), 'side360');
  } finally { s.clean(); }
});

test('create: bad input is refused with the right status', async () => {
  const s = setup();
  try {
    const deps = { env: s.env, loadSharp: fakeSharp(), statfs: FREE };
    const bad = (body, status) => assert.rejects(createRoom(body, deps), { status });
    await bad({ imageBase64: b64(PNG) }, 400); // no name
    await bad({ name: 'x'.repeat(61), imageBase64: b64(PNG) }, 400);
    await bad({ name: 'x' }, 400); // no source
    await bad({ name: 'x', imageBase64: b64(PNG), url: 'https://vidlab.ai/a.png' }, 400); // two sources
    await bad({ name: 'x', imageBase64: '!!notbase64!!' }, 400);
    await bad({ name: 'x', imageBase64: b64(Buffer.from('plain text, not a picture')) }, 415);
    await bad({ name: 'x', imageBase64: 'A'.repeat(17 * 1024 * 1024) }, 413);
    await bad({ name: 'x', imageBase64: b64(Buffer.concat([PNG, Buffer.alloc(12 * 1024 * 1024)])) }, 413);
    await bad({ name: 'x', mediaFile: '../../etc/passwd' }, 400);
    await bad({ name: 'x', mediaFile: 'bof-123.png' }, 400);
    await bad({ name: 'x', url: 'http://vidlab.ai/a.png' }, 400);
    await bad({ name: 'x', url: 'https://evil.example/a.png' }, 400);
    await assert.rejects(createRoom({ name: 'x', imageBase64: b64(PNG) }, { env: s.env, loadSharp: async () => null, statfs: FREE }), { status: 503 });
    await assert.rejects(createRoom(null, deps), { status: 400 });
    assert.equal(readdirSync(path.join(s.root, 'rooms')).length, 0);
  } finally { s.clean(); }
});

test('create from a Studio result: only bof-<uuid>-N.ext inside the media dir; source type studio', async () => {
  const s = setup();
  try {
    const name = 'bof-12345678-1234-1234-1234-123456789abc-0.png';
    writeFileSync(path.join(s.media, name), PNG);
    const room = await createRoom({ name: 'From studio', mediaFile: name }, { env: s.env, loadSharp: fakeSharp(), statfs: FREE });
    assert.equal(room.source.type, 'studio');
    assert.match(room.id, /^st-/);
    await assert.rejects(createRoom({ name: 'x', mediaFile: 'bof-12345678-1234-1234-1234-123456789abc-1.png' }, { env: s.env, loadSharp: fakeSharp(), statfs: FREE }), { status: 400 });
  } finally { s.clean(); }
});

test('create from url: allowed host only, redirects refused, content size capped', async () => {
  const s = setup();
  try {
    let seen;
    const fetchOk = async (u, o) => { seen = o; return { ok: true, headers: new Map(), arrayBuffer: async () => PNG }; };
    const room = await createRoom({ name: 'Linked', url: 'https://cdn.vidlab.ai/x.png' }, { env: s.env, loadSharp: fakeSharp(), statfs: FREE, fetch: fetchOk });
    assert.equal(room.source.type, 'upload');
    assert.equal(seen.redirect, 'error');
    const fetchBig = async () => ({ ok: true, headers: { get: () => String(50 * 1024 * 1024) }, arrayBuffer: async () => PNG });
    await assert.rejects(createRoom({ name: 'Big', url: 'https://vidlab.ai/x.png' }, { env: s.env, loadSharp: fakeSharp(), statfs: FREE, fetch: fetchBig }), { status: 413 });
    const fetchFail = async () => { throw new Error('redirect'); };
    await assert.rejects(createRoom({ name: 'F', url: 'https://vidlab.ai/x.png' }, { env: s.env, loadSharp: fakeSharp(), statfs: FREE, fetch: fetchFail }), { status: 400 });
  } finally { s.clean(); }
});

test('caps: 500 rooms, byte cap and low disk each answer 507 before any write', async () => {
  const s = setup();
  try {
    const body = { name: 'x', imageBase64: b64(PNG) };
    await assert.rejects(createRoom(body, { env: s.env, loadSharp: fakeSharp(), statfs: async () => ({ bavail: 10, bsize: 4096 }) }), { status: 507, code: 'disk_low' });
    s.importRoom('big');
    await assert.rejects(createRoom(body, { env: s.env, loadSharp: fakeSharp(), statfs: FREE, maxBytes: 5 }), { status: 507, code: 'library_full' });
    for (let i = 0; i < MAX_ROOMS; i++) mkdirSync(path.join(s.root, 'rooms', `n${i}`));
    await assert.rejects(createRoom(body, { env: s.env, loadSharp: fakeSharp(), statfs: FREE }), { status: 507, code: 'room_limit' });
  } finally { s.clean(); }
});

test('patch: changes status, name, note and marks userEdited; refuses bad values and unknown ids', async () => {
  const s = setup();
  try {
    s.importRoom('r1');
    const room = await patchRoom('r1', { status: 'saved', name: 'Renamed', note: 'n' }, { env: s.env });
    assert.equal(room.status, 'saved');
    assert.equal(room.name, 'Renamed');
    const j = JSON.parse(readFileSync(path.join(s.root, 'rooms', 'r1', 'room.json'), 'utf8'));
    assert.equal(j.userEdited, true);
    assert.equal(j.source.from, 'secret-source');
    await assert.rejects(patchRoom('r1', { status: 'deleted' }, { env: s.env }), { status: 400 });
    await assert.rejects(patchRoom('r1', { name: '' }, { env: s.env }), { status: 400 });
    await assert.rejects(patchRoom('nope', { name: 'x' }, { env: s.env }), { status: 404 });
    await assert.rejects(patchRoom('../r1', { name: 'x' }, { env: s.env }), { status: 404 });
  } finally { s.clean(); }
});

test('delete: moves to .trash, records the id in .removed.json, list and image forget it', async () => {
  const s = setup();
  try {
    s.importRoom('r1', { status: 'saved' });
    s.importRoom('r2', { status: 'saved' });
    assert.deepEqual(await deleteRoom('r1', { env: s.env }), { ok: true });
    assert.ok(!existsSync(path.join(s.root, 'rooms', 'r1')));
    assert.equal(readdirSync(path.join(s.root, 'rooms', '.trash')).length, 1);
    assert.deepEqual(JSON.parse(readFileSync(path.join(s.root, 'rooms', '.removed.json'), 'utf8')), ['r1']);
    assert.deepEqual((await listRooms({ env: s.env })).map((r) => r.id), ['r2']);
    await assert.rejects(readRoomImage('r1', { env: s.env }), { status: 404 });
    await assert.rejects(deleteRoom('r1', { env: s.env }), { status: 404 });
    await deleteRoom('r2', { env: s.env });
    assert.deepEqual(JSON.parse(readFileSync(path.join(s.root, 'rooms', '.removed.json'), 'utf8')), ['r1', 'r2']);
  } finally { s.clean(); }
});

test('processImage: non-images are 415 before sharp runs; a throwing sharp is 415 not a crash', async () => {
  let loaded = false;
  await assert.rejects(processImage(Buffer.from('nope'), { loadSharp: async () => { loaded = true; } }), { status: 415 });
  assert.equal(loaded, false);
  const boom = async () => () => { throw new Error('Input image exceeds pixel limit'); };
  await assert.rejects(processImage(PNG, { loadSharp: boom }), { status: 415 });
});

test('guards: writes need JSON and same-site; oversize bodies are 413', async () => {
  const h = (o) => ({ headers: new Map(Object.entries(o)) });
  assert.equal(guardWrite(h({ 'content-type': 'application/json' })), null);
  assert.equal(guardWrite(h({ 'content-type': 'text/plain' })).status, 415);
  assert.equal(guardWrite(h({ 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' })).status, 403);
  const big = { headers: new Map([['content-length', String(40 * 1024 * 1024)]]), text: async () => '{}' };
  await assert.rejects(readJsonBody(big), { status: 413 });
  await assert.rejects(readJsonBody({ headers: new Map(), text: async () => '{nope' }), { status: 400 });
  assert.deepEqual(await readJsonBody({ headers: new Map(), text: async () => '{"a":1}' }), { a: 1 });
});

// ---- review fixes: delete order and lock ----
import { utimesSync } from 'node:fs';

test('delete writes the tombstone BEFORE moving the folder; a failed move takes the tombstone back', async () => {
  const s = setup();
  try {
    s.importRoom('r1', { status: 'saved' });
    s.importRoom('r2', { status: 'saved' });
    const { promises: real } = await import('node:fs');
    const calls = [];
    const spy = new Proxy(real, { get: (t, k) => (k === 'rename'
      ? async (a, b) => { calls.push(`rename:${path.basename(String(b)).replace(/\.tmp-.*/, '.tmp')}`); return t.rename(a, b); }
      : t[k]) });
    await deleteRoom('r1', { env: s.env, fs: spy });
    const i = calls.findIndex((c) => c.startsWith('rename:.removed.json'));
    const j = calls.findIndex((c) => c.startsWith('rename:r1-'));
    assert.ok(i >= 0 && j >= 0 && i < j, calls.join());
    assert.deepEqual(JSON.parse(readFileSync(path.join(s.root, 'rooms', '.removed.json'), 'utf8')), ['r1']);
    // failing move
    const failing = new Proxy(real, { get: (t, k) => (k === 'rename'
      ? async (a, b) => { if (/\.trash/.test(String(b))) throw new Error('boom'); return t.rename(a, b); }
      : t[k]) });
    await assert.rejects(deleteRoom('r2', { env: s.env, fs: failing }), /boom/);
    assert.deepEqual(JSON.parse(readFileSync(path.join(s.root, 'rooms', '.removed.json'), 'utf8')), ['r1'], 'r2 tombstone rolled back');
    assert.ok(existsSync(path.join(s.root, 'rooms', 'r2')));
    assert.ok(!existsSync(path.join(s.root, 'rooms', '.lock')), 'lock released after failure');
  } finally { s.clean(); }
});

test('room writes take rooms/.lock: a held lock makes them wait, a stale one is taken over, lock is gone afterwards', async () => {
  const s = setup();
  try {
    s.importRoom('r1', { status: 'saved' });
    const lock = path.join(s.root, 'rooms', '.lock');
    writeFileSync(lock, '1');
    const p = patchRoom('r1', { name: 'Waited' }, { env: s.env, lock: { pollMs: 10, waitMs: 2000 } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await listRooms({ env: s.env }))[0].name, 'Room r1', 'not written while the lock is held');
    rmSync(lock);
    assert.equal((await p).name, 'Waited');
    writeFileSync(lock, '2147483000-1-dead');
    const old = new Date(Date.now() - 120000);
    utimesSync(lock, old, old);
    await patchRoom('r1', { name: 'After stale' }, { env: s.env });
    assert.ok(!existsSync(lock));
    // parallel patches never lose an update
    await Promise.all(['a', 'b', 'c'].map((n) => patchRoom('r1', { note: n }, { env: s.env, lock: { pollMs: 5 } })));
    assert.ok(['a', 'b', 'c'].includes((await listRooms({ env: s.env }))[0].note));
  } finally { s.clean(); }
});

test('upload over 6.5 MB is refused with the clear message; room name over 60 is refused', async () => {
  const s = setup();
  try {
    const big = Buffer.concat([PNG, Buffer.alloc(7 * 1024 * 1024)]);
    await assert.rejects(createRoom({ name: 'x', imageBase64: b64(big) }, { env: s.env, loadSharp: fakeSharp(), statfs: FREE }), (e) => e.status === 413 && /max 6\.5 MB/.test(e.message));
    await assert.rejects(createRoom({ name: 'y'.repeat(61), imageBase64: b64(PNG) }, { env: s.env, loadSharp: fakeSharp(), statfs: FREE }), { status: 400 });
  } finally { s.clean(); }
});
