import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, readdirSync, mkdirSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseRange, rangeResponse, resolveInside, readRegularFile, atomicWrite, readJsonFile, dirBytes, ID_RE } from '../lib/bof/library/safeFile.js';

test('parseRange: full, closed, open-ended and suffix ranges', () => {
  assert.deepEqual(parseRange(null, 100), { kind: 'full' });
  assert.deepEqual(parseRange('bytes=0-9', 100), { kind: 'range', start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { kind: 'range', start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { kind: 'range', start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { kind: 'range', start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=50-5000', 100), { kind: 'range', start: 50, end: 99 });
});

test('parseRange: bad, multi, reversed, past-the-end and empty-file ranges are 416', () => {
  for (const h of ['bytes=', 'bytes=-', 'bytes=abc', 'items=0-5', 'bytes=0-5,10-20', 'bytes=10-5', 'bytes=100-', 'bytes=200-300', 'bytes=-0', 'bytes=99999999999999999999-']) {
    assert.deepEqual(parseRange(h, 100), { kind: 'bad' }, h);
  }
  assert.deepEqual(parseRange('bytes=0-0', 0), { kind: 'bad' });
});

test('rangeResponse: 200, 206 with Content-Range and 416 with bytes */size', () => {
  const buf = Buffer.from('0123456789');
  const full = rangeResponse(buf, 'video/mp4', null);
  assert.equal(full.status, 200);
  assert.equal(full.headers['Content-Length'], '10');
  assert.equal(full.headers['Accept-Ranges'], 'bytes');
  const part = rangeResponse(buf, 'video/mp4', 'bytes=2-4');
  assert.equal(part.status, 206);
  assert.equal(part.headers['Content-Range'], 'bytes 2-4/10');
  assert.equal(part.body.toString(), '234');
  const bad = rangeResponse(buf, 'video/mp4', 'bytes=50-60');
  assert.equal(bad.status, 416);
  assert.equal(bad.headers['Content-Range'], 'bytes */10');
  assert.equal(bad.body, null);
});

test('resolveInside: stays inside the root, refuses traversal and the root itself', () => {
  assert.equal(resolveInside('/srv/lib', 'a', 'b.json'), '/srv/lib/a/b.json');
  assert.equal(resolveInside('/srv/lib', '..', 'x'), null);
  assert.equal(resolveInside('/srv/lib', 'a/../../x'), null);
  assert.equal(resolveInside('/srv/lib', '/etc/passwd'), null);
  assert.equal(resolveInside('/srv/lib'), null);
  assert.equal(resolveInside('/srv/lib', '../lib-evil/x'), null);
});

test('ids: lowercase letters, digits and dashes up to 48 only', () => {
  assert.ok(ID_RE.test('a-1'));
  assert.ok(ID_RE.test('a'.repeat(48)));
  for (const bad of ['', 'A', 'a_b', 'a.b', '../x', 'a/b', 'a'.repeat(49)]) assert.ok(!ID_RE.test(bad), bad);
});

test('readRegularFile: refuses symlinks, directories and over-size files', async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'lib-safe-'));
  try {
    writeFileSync(path.join(d, 'a.txt'), 'hello');
    symlinkSync(path.join(d, 'a.txt'), path.join(d, 'link.txt'));
    mkdirSync(path.join(d, 'dir'));
    assert.equal((await readRegularFile(fs, path.join(d, 'a.txt'), 10)).toString(), 'hello');
    await assert.rejects(readRegularFile(fs, path.join(d, 'a.txt'), 3), { code: 'too_big' });
    await assert.rejects(readRegularFile(fs, path.join(d, 'link.txt'), 10), { code: 'not_regular' });
    await assert.rejects(readRegularFile(fs, path.join(d, 'dir'), 10), { code: 'not_regular' });
    await assert.rejects(readRegularFile(fs, path.join(d, 'nope'), 10), { code: 'ENOENT' });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('atomicWrite: writes through a temp file, leaves no temp behind, even on failure', async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'lib-safe-'));
  try {
    await atomicWrite(fs, path.join(d, 'x.json'), '{"a":1}');
    assert.deepEqual(await readJsonFile(fs, path.join(d, 'x.json')), { a: 1 });
    assert.deepEqual(readdirSync(d), ['x.json']);
    const failing = { ...fs, rename: async () => { throw new Error('boom'); } };
    await assert.rejects(atomicWrite(failing, path.join(d, 'y.json'), 'z'), /boom/);
    assert.deepEqual(readdirSync(d), ['x.json']);
    assert.equal(await readJsonFile(fs, path.join(d, 'missing.json')), null);
    writeFileSync(path.join(d, 'bad.json'), '{nope');
    assert.equal(await readJsonFile(fs, path.join(d, 'bad.json')), null);
    assert.ok((await dirBytes(fs, d)) > 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- review fixes: memory, ancestor symlinks, lock ----
import { mkdtempSync as mk2, mkdirSync as mkd2, writeFileSync as wf2, symlinkSync as sl2, rmSync as rm2, truncateSync, existsSync as ex2 } from 'node:fs';
import os2 from 'node:os';
import path2 from 'node:path';
import { assertNoSymlinks, withLibraryLock, defaultFs } from '../lib/bof/library/safeFile.js';
import { readTemplateFile } from '../lib/bof/library/templates.js';
import { readRoomImage, createRoom, patchRoom, deleteRoom } from '../lib/bof/library/rooms.js';

test('readRegularFile allocates by the real file size, not by the cap', async (t) => {
  const d = mk2(path2.join(os2.tmpdir(), 'lib-alloc-'));
  try {
    wf2(path2.join(d, 'a.txt'), 'hello');
    const seen = [];
    const orig = Buffer.alloc;
    t.mock.method(Buffer, 'alloc', (n, ...rest) => { seen.push(n); return orig.call(Buffer, n, ...rest); });
    const buf = await readRegularFile(defaultFs, path2.join(d, 'a.txt'), 80 * 1024 * 1024);
    assert.equal(buf.toString(), 'hello');
    assert.ok(seen.length > 0 && Math.max(...seen) <= 6, `allocated ${seen}`);
  } finally { rm2(d, { recursive: true, force: true }); }
});

test('template mp4 GET streams only the requested range and never allocates the file size', async (t) => {
  const root = mk2(path2.join(os2.tmpdir(), 'lib-stream-'));
  try {
    const dir = path2.join(root, 'templates', '2026-12-02', 'ann-s01');
    mkd2(dir, { recursive: true });
    wf2(path2.join(dir, 'preview.mp4'), '');
    truncateSync(path2.join(dir, 'preview.mp4'), 40 * 1024 * 1024); // 40 MB sparse file
    wf2(path2.join(dir, 'template.json'), JSON.stringify({ files: [{ name: 'preview.mp4', role: 'preview' }] }));
    wf2(path2.join(root, 'templates', 'index.json'), JSON.stringify({ templates: [{ id: '2026-12-02--ann-s01', date: '2026-12-02', persona: 'ann', slot: 's01' }] }));
    const seen = [];
    const orig = Buffer.alloc;
    t.mock.method(Buffer, 'alloc', (n, ...rest) => { seen.push(n); return orig.call(Buffer, n, ...rest); });
    const r = await readTemplateFile('2026-12-02--ann-s01', 'preview.mp4', { env: { BOF_LIBRARY_DIR: root }, range: 'bytes=100-109' });
    assert.equal(r.status, 206);
    assert.equal(r.headers['Content-Length'], '10');
    assert.equal((await new Response(r.body).arrayBuffer()).byteLength, 10);
    assert.ok(Math.max(0, ...seen) < 1024 * 1024, `allocated ${seen}`);
  } finally { rm2(root, { recursive: true, force: true }); }
});

test('assertNoSymlinks: a symlinked folder anywhere under the root is refused; missing parts are fine', async () => {
  const root = mk2(path2.join(os2.tmpdir(), 'lib-anc-'));
  const outside = mk2(path2.join(os2.tmpdir(), 'lib-out-'));
  try {
    mkd2(path2.join(root, 'rooms'), { recursive: true });
    sl2(outside, path2.join(root, 'rooms', 'linked'));
    await assert.rejects(assertNoSymlinks(defaultFs, root, path2.join(root, 'rooms', 'linked', 'room.json')), { code: 'not_regular' });
    await assert.doesNotReject(assertNoSymlinks(defaultFs, root, path2.join(root, 'rooms', 'not-yet', 'room.json')));
    await assert.rejects(readJsonFile(defaultFs, path2.join(root, 'rooms', 'linked', 'room.json'), 1000, root).then((v) => { if (v) throw new Error('read through link'); throw Object.assign(new Error('null'), { code: 'not_regular' }); }), { code: 'not_regular' });
  } finally { rm2(root, { recursive: true, force: true }); rm2(outside, { recursive: true, force: true }); }
});

test('symlinked room folder, templates date folder and rooms folder are not read or written through', async () => {
  const root = mk2(path2.join(os2.tmpdir(), 'lib-anc2-'));
  const outside = mk2(path2.join(os2.tmpdir(), 'lib-out2-'));
  const env = { BOF_LIBRARY_DIR: root };
  try {
    wf2(path2.join(outside, 'room.json'), JSON.stringify({ id: 'evil', name: 'Evil', status: 'saved' }));
    wf2(path2.join(outside, 'img.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1]));
    mkd2(path2.join(root, 'rooms'), { recursive: true });
    sl2(outside, path2.join(root, 'rooms', 'evil'));
    await assert.rejects(readRoomImage('evil', { env }), { status: 404 });
    await assert.rejects(patchRoom('evil', { name: 'x' }, { env }), { status: 404 });
    await assert.rejects(deleteRoom('evil', { env }), { status: 404 });
    // a rooms folder that is itself a symlink: no write goes through it
    const root2 = mk2(path2.join(os2.tmpdir(), 'lib-anc3-'));
    try {
      sl2(outside, path2.join(root2, 'rooms'));
      await assert.rejects(createRoom({ name: 'n', imageBase64: 'AAAA' }, { env: { BOF_LIBRARY_DIR: root2 } }));
      assert.deepEqual(readdirSync2(outside).sort(), ['img.jpg', 'room.json']);
    } finally { rm2(root2, { recursive: true, force: true }); }
    // templates: a symlinked date folder
    mkd2(path2.join(root, 'templates'), { recursive: true });
    wf2(path2.join(outside, 'template.json'), JSON.stringify({ files: [{ name: 'p.jpg', role: 'poster' }] }));
    wf2(path2.join(outside, 'p.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    mkd2(path2.join(outside, 'ann-s01'), { recursive: true });
    wf2(path2.join(outside, 'ann-s01', 'template.json'), JSON.stringify({ files: [{ name: 'p.jpg', role: 'poster' }] }));
    wf2(path2.join(outside, 'ann-s01', 'p.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    sl2(outside, path2.join(root, 'templates', '2026-12-02'));
    wf2(path2.join(root, 'templates', 'index.json'), JSON.stringify({ templates: [{ id: '2026-12-02--ann-s01', date: '2026-12-02' }] }));
    await assert.rejects(readTemplateFile('2026-12-02--ann-s01', 'p.jpg', { env }), { status: 404 });
  } finally { rm2(root, { recursive: true, force: true }); rm2(outside, { recursive: true, force: true }); }
});
import { readdirSync as readdirSync2 } from 'node:fs';

test('withLibraryLock: runs one at a time, takes over a stale lock, times out as busy (503)', async () => {
  const root = mk2(path2.join(os2.tmpdir(), 'lib-lock-'));
  try {
    const order = [];
    await Promise.all([1, 2, 3].map((n) => withLibraryLock(defaultFs, root, async () => {
      order.push(`in${n}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`out${n}`);
    }, { pollMs: 5 })));
    for (let i = 0; i < order.length; i += 2) assert.equal(order[i].slice(2), order[i + 1].slice(3), order.join());
    assert.ok(!ex2(path2.join(root, 'rooms', '.lock')), 'released');
    // busy
    wf2(path2.join(root, 'rooms', '.lock'), '1');
    await assert.rejects(withLibraryLock(defaultFs, root, async () => 1, { waitMs: 60, pollMs: 10 }), { status: 503, code: 'busy' });
    // stale: only a dead holder's lock is taken over
    wf2(path2.join(root, 'rooms', '.lock'), '2147483000-1-dead');
    const old = new Date(Date.now() - 120000);
    (await import('node:fs')).utimesSync(path2.join(root, 'rooms', '.lock'), old, old);
    assert.equal(await withLibraryLock(defaultFs, root, async () => 'ok', { pollMs: 5 }), 'ok');
  } finally { rm2(root, { recursive: true, force: true }); }
});

test('withLibraryLock: a live holder is never displaced; a dead holder lock is taken over', async () => {
  const { withLibraryLock, holderAlive } = await import('../lib/bof/library/safeFile.js');
  const root = mkdtempSync(path.join(os.tmpdir(), 'lib-lock-own-'));
  const dir = path.join(root, 'rooms');
  mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, '.lock');
  // live holder (this process), old mtime: must NOT be taken over -> busy
  writeFileSync(lock, `${process.pid}-1-live`);
  await fs.utimes(lock, new Date(0), new Date(0));
  await assert.rejects(withLibraryLock(fs, root, async () => {}, { waitMs: 150, pollMs: 20 }), (e) => e.status === 503);
  assert.equal((await fs.readFile(lock, 'utf8')), `${process.pid}-1-live`);
  // dead holder (pid that does not exist), old mtime: taken over, and released cleanly
  const dead = 2147483000;
  assert.equal(holderAlive(`${dead}-1-x`), false);
  writeFileSync(lock, `${dead}-1-dead`);
  await fs.utimes(lock, new Date(0), new Date(0));
  let ran = false;
  await withLibraryLock(fs, root, async () => { ran = true; assert.notEqual(await fs.readFile(lock, 'utf8'), `${dead}-1-dead`); }, { waitMs: 500, pollMs: 20 });
  assert.ok(ran);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.lock')), []);
  rmSync(root, { recursive: true, force: true });
});
