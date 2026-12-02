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
