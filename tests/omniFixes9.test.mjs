// Fixes B9 for "Use in Studio + source clip": live pending records never age out, stale-input gating, canonical @image_N,
// the sweep keeps what it cannot read, capacity under one lock, safe file streams, a real v4 submit id. No paid calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const media = mkdtempSync(path.join(os.tmpdir(), 'omnifix9-media-'));
process.env.BOF_STUDIO_MEDIA_DIR = media;
process.env.BOF_LIBRARY_DIR = mkdtempSync(path.join(os.tmpdir(), 'omnifix9-lib-'));
process.env.VIDLAB_API_KEY = 'fake-vidlab';
process.env.KIE_API_KEY = 'fake-kie';
const { sweepJobs } = await import('../lib/bof/providers.js');
const omni = await import('../lib/bof/omni.js');
const { saveClip, clipUploadState } = await import('../lib/bof/clips.js');
const { handleStream } = await import('../lib/bof/library/safeFile.js');
const att = await import('../packages/studio/src/libraryAttach.js');

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const jobFile = (id) => path.join(media, 'jobs', `${id}.json`);
const write = (id, rec) => { mkdirSync(path.join(media, 'jobs'), { recursive: true }); writeFileSync(jobFile(id), JSON.stringify(rec)); };
const FP = 'fp-b9';
const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();

// ---------- 1 ----------
test('B9-1: a live pending record blocks its fingerprint however old it is', async () => {
  write(`bof-${uuid(1)}`, { state: 'pending', fingerprint: 'fp-live', createdAt: longAgo, pid: process.pid, bootId: omni.currentBootId() });
  const dup = await omni.findRecentDuplicate(media, 'fp-live');
  assert.equal(dup?.state, 'pending');
});

test('B9-1: a pending record whose process is gone is resolved as uncertain on disk, never reused', async () => {
  write(`bof-${uuid(2)}`, { state: 'pending', fingerprint: 'fp-dead', createdAt: longAgo, pid: 999999, bootId: omni.currentBootId() });
  const dup = await omni.findRecentDuplicate(media, 'fp-dead', { isPidAlive: () => false });
  assert.equal(dup.state, 'uncertain');
  assert.equal(JSON.parse(readFileSync(jobFile(`bof-${uuid(2)}`), 'utf8')).state, 'uncertain');
  // a different boot id means the pid number is meaningless: also gone
  write(`bof-${uuid(3)}`, { state: 'pending', fingerprint: 'fp-boot', createdAt: new Date().toISOString(), pid: process.pid, bootId: 'some-other-boot' });
  if (omni.currentBootId()) assert.equal((await omni.findRecentDuplicate(media, 'fp-boot')).state, 'uncertain');
});

test('B9-1: a submitted record still ages out after 10 minutes', async () => {
  write(`bof-${uuid(4)}`, { state: 'submitted', taskId: 't', fingerprint: 'fp-sub', createdAt: longAgo });
  assert.equal(await omni.findRecentDuplicate(media, 'fp-sub'), null);
});

// ---------- 2 ----------
test('B9-2: Generate is blocked while anything is being prepared', () => {
  assert.match(att.omniBusyReason({ preparing: 1 }), /loading/i);
  assert.equal(att.omniBusyReason({ preparing: 0 }), null);
  assert.ok(att.omniBusyReason({ preparing: 2, pictureUploading: false }));
  assert.match(att.omniBusyReason({ sending: true, preparing: 1 }), /Sending/);
});

// ---------- 3 ----------
test('B9-3: only the exact spelling @image_<n> is accepted, client and server', () => {
  for (const f of [omni.promptSlotProblem, att.promptSlotProblem]) {
    assert.match(f('@ann @image_01', 2, 'ann'), /@image_01.*no leading zero/);
    assert.match(f('@ann @image_001', 2, 'ann'), /leading zero/);
    assert.match(f('@ann @image_1x', 2, 'ann'), /exactly @image_1/);
    assert.equal(f('@ann @image_2', 2, 'ann'), null);
  }
});

// ---------- 4 ----------
const reply = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new Error('bad json'); return body; }, headers: new Map() });
test('B9-4: the sweep keeps a submitted job it cannot read and counts the errors', async () => {
  const id = `bof-${uuid(10)}`;
  write(id, { state: 'submitted', provider: 'kie', endpoint: 'kling-3-omni-transformation', taskId: 'task_x', createdAt: new Date().toISOString() });
  globalThis.__bofStudioJobs?.clear();
  for (const [status, body] of [[500, {}], [401, { code: 401, msg: 'no' }], [200, undefined], [200, { code: 200, data: {} }], [200, { code: 200, data: { state: 'weird' } }]]) {
    globalThis.fetch = reply(status, body);
    await sweepJobs();
  }
  assert.ok(existsSync(jobFile(id)), 'record kept');
  const rec = JSON.parse(readFileSync(jobFile(id), 'utf8'));
  assert.equal(rec.state, 'submitted');
  assert.equal(rec.errorCount, 5);
  assert.ok(rec.lastError);
  // a well-formed non-final state is simply running: no error counted
  globalThis.fetch = reply(200, { code: 200, data: { state: 'generating' } });
  await sweepJobs();
  assert.equal(JSON.parse(readFileSync(jobFile(id), 'utf8')).errorCount, 5);
});

test('B9-4: a seven-day-old unresolved job is not deleted', async () => {
  const id = `bof-${uuid(11)}`;
  write(id, { state: 'submitted', provider: 'kie', endpoint: 'kling-3-omni-transformation', taskId: 'task_old', createdAt: new Date(Date.now() - 9 * 86400000).toISOString() });
  globalThis.fetch = reply(200, { code: 200, data: { state: 'queuing' } });
  await sweepJobs();
  assert.ok(existsSync(jobFile(id)));
});

// ---------- 5 ----------
test('B9-5: two uploads cannot both read the same stale capacity snapshot', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omnifix9-clips-'));
  let inFlight = 0;
  let maxInFlight = 0;
  const statfs = async () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise((r) => setTimeout(r, 30)); inFlight--; return { bavail: 1e12, bsize: 1 }; };
  const never = () => new ReadableStream({ start() {} });
  const mk = () => saveClip(never(), { contentType: 'video/mp4', contentLength: 10 }, { mediaDir: dir, statfs, maxClipsDirBytes: 15, createWriteStream: () => { throw new Error('stop'); } }).catch((e) => e);
  const [a, b] = await Promise.all([mk(), mk()]);
  assert.equal(maxInFlight, 1, 'snapshot and reservation are serialised');
  // 10 + 10 > 15: the first reserves, so the second must be refused for room rather than both passing on a stale snapshot
  const msgs = [a, b].map((e) => String(e.message));
  assert.equal(msgs.filter((m) => /No room/.test(m)).length, 1, msgs.join(' | '));
  assert.deepEqual(clipUploadState(), { active: 0, reserved: 0 }, 'released under the lock');
});

// ---------- 6 ----------
function fakeHandle(total, { failAt } = {}) {
  const h = { closed: 0, reads: 0, async read(buf, off, len, pos) {
    h.reads++;
    await new Promise((r) => setTimeout(r, 5));
    if (failAt !== undefined && h.reads === failAt) throw new Error('disk gone');
    const n = Math.max(0, Math.min(len, total - pos));
    buf.fill(7, off, off + n);
    return { bytesRead: n };
  }, async close() { h.closed++; } };
  return h;
}
test('B9-6: cancelling a file stream mid-read throws nothing and closes the handle once', async () => {
  const errs = [];
  const onErr = (e) => errs.push(e);
  process.on('uncaughtException', onErr);
  const h = fakeHandle(10 * 1024 * 1024);
  const s = handleStream(h, 0, 10 * 1024 * 1024 - 1, 1024);
  const reader = s.getReader();
  await reader.read();
  const pending = reader.read(); // a read is in flight when the browser aborts
  await reader.cancel();
  await pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  process.off('uncaughtException', onErr);
  assert.deepEqual(errs, []);
  assert.equal(h.closed, 1);
});
test('B9-6: a stream reads exactly the asked bytes, closes at the end, and a read error errors the stream (no throw)', async () => {
  const h = fakeHandle(5000);
  const chunks = [];
  const r = handleStream(h, 100, 2999, 1000).getReader();
  for (;;) { const { done, value } = await r.read(); if (done) break; chunks.push(value.length); }
  assert.deepEqual(chunks, [1000, 1000, 900]);
  assert.equal(h.closed, 1);
  const h2 = fakeHandle(5000, { failAt: 2 });
  const r2 = handleStream(h2, 0, 4999, 1000).getReader();
  await r2.read();
  await assert.rejects(async () => { for (;;) { const { done } = await r2.read(); if (done) break; } }, /disk gone/);
  assert.equal(h2.closed, 1);
});

// ---------- 7 ----------
test('B9-7: newSubmitId uses randomUUID when present, else a v4 UUID from getRandomValues', () => {
  assert.equal(att.newSubmitId({ randomUUID: () => 'abc' }), 'abc');
  const c = { getRandomValues: (a) => { a.fill(0xff); return a; } };
  const id = att.newSubmitId(c);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const real = att.newSubmitId({ getRandomValues: (a) => globalThis.crypto.getRandomValues(a) });
  assert.match(real, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(real, att.newSubmitId({ getRandomValues: (a) => globalThis.crypto.getRandomValues(a) }));
  assert.throws(() => att.newSubmitId({}), /safe request id/);
});

test('R3: a kie "success" with no usable result link keeps the job record (never treated as done)', async () => {
  const id = `bof-${uuid(12)}`;
  write(id, { state: 'submitted', provider: 'kie', endpoint: 'kling-3-omni-transformation', taskId: 'task_empty', createdAt: new Date().toISOString() });
  globalThis.__bofStudioJobs?.clear();
  for (const resultJson of ['{"resultUrls":[]}', 'not json', '{"resultUrls":["http://insecure/x.mp4"]}', undefined]) {
    globalThis.fetch = reply(200, { code: 200, data: { state: 'success', resultJson } });
    await sweepJobs();
  }
  assert.ok(existsSync(jobFile(id)), 'record kept');
  const rec = JSON.parse(readFileSync(jobFile(id), 'utf8'));
  assert.equal(rec.state, 'submitted');
  assert.equal(rec.errorCount, 4);
});
