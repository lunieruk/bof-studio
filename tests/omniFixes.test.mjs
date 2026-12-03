// Fixes A-F for "Use in Studio + source clip": pay once, never lose a finished render, picture gaps, prompt vs slots,
// busy gating, clip upload origin and capacity. No paid calls: every kie request is a mock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const media = mkdtempSync(path.join(os.tmpdir(), 'omnifix-media-'));
const lib = mkdtempSync(path.join(os.tmpdir(), 'omnifix-lib-'));
process.env.BOF_STUDIO_MEDIA_DIR = media;
process.env.BOF_LIBRARY_DIR = lib;
process.env.VIDLAB_API_KEY = 'fake-vidlab';
process.env.KIE_API_KEY = 'fake-kie';
const { submit, result, sweepJobs } = await import('../lib/bof/providers.js');
const { parseOmniPayload, promptSlotProblem: serverSlotProblem, CREATE_TASK_TIMEOUT_MS, UPLOAD_TIMEOUT_MS } = await import('../lib/bof/omni.js');
const { saveClip, clipUploadState, MAX_CONCURRENT_UPLOADS } = await import('../lib/bof/clips.js');
const { requireSameOrigin } = await import('../lib/bof/request-guard.js');
const att = await import('../packages/studio/src/libraryAttach.js');
const { canUseInStudio } = await import('../packages/studio/src/library.js');
const { cleanStudio } = await import('../lib/bof/library/templates.js');

const ID = 'kling-3-omni-transformation';
const TPL = '/api/bof/library/templates/2026-12-02--ann-s01/file';
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const skip = !hasFfmpeg && 'ffmpeg not installed';

function makeLibrary() {
  const dir = path.join(lib, 'templates', '2026-12-02', 'ann-s01');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'el-1.jpg'), JPG);
  writeFileSync(path.join(dir, 'in-product.jpg'), JPG);
  if (hasFfmpeg) spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=30', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'source.mp4')]);
  writeFileSync(path.join(dir, 'template.json'), JSON.stringify({ files: ['source.mp4', 'el-1.jpg', 'in-product.jpg'].map((name) => ({ name, role: name.startsWith('source') ? 'source' : 'ref' })) }));
  writeFileSync(path.join(lib, 'templates', 'index.json'), JSON.stringify({ templates: [{ id: '2026-12-02--ann-s01', date: '2026-12-02', persona: 'ann', slot: 's01' }] }));
}
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const good = (extra = {}) => ({ prompt: 'Make @ann dance. @image_1 is the product.', video_url: `${TPL}/source.mp4`, element: { name: 'ann', description: 'Ann', images: [`${TPL}/el-1.jpg`] }, images_list: [`${TPL}/in-product.jpg`], resolution: '720p', aspect_ratio: '9:16', ...extra });

function net({ createTask = 'ok', record = 'running' } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init, body: init.body ? JSON.parse(init.body) : undefined });
    const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, headers: new Map() });
    if (u.includes('file-base64-upload')) return json({ data: { downloadUrl: 'https://files.example/u' } });
    if (u.endsWith('/jobs/createTask')) {
      if (createTask === 'network') throw new TypeError('fetch failed');
      if (createTask === 'refused') return json({ code: 402, msg: 'insufficient credits' }, 402);
      if (createTask === '500') return json({ msg: 'boom' }, 500);
      return json({ code: 200, data: { taskId: 'task_88' } });
    }
    if (u.includes('/jobs/recordInfo')) return record === 'success' ? json({ data: { state: 'success', resultJson: JSON.stringify({ resultUrls: ['https://cdn.example/out.mp4'] }) } }) : json({ data: { state: 'generating' } });
    if (u.startsWith('https://cdn.example/')) return json({});
    return json({}, 404);
  };
  return calls;
}
const createCalls = (calls) => calls.filter((c) => c.url.endsWith('/jobs/createTask'));
const jobFile = (id) => path.join(media, 'jobs', `${id}.json`);

// ---------- A: pay at most once ----------

test('A: if the job record cannot be written, nothing is sent to kie at all (fail before spend)', { skip }, async () => {
  makeLibrary();
  writeFileSync(path.join(media, 'jobs'), 'a file where the jobs folder should be');
  const calls = net();
  await assert.rejects(submit(ID, good({ submit_id: uuid(1) })), (e) => e.status === 500 && /nothing was sent/.test(e.message));
  assert.equal(calls.length, 0);
  rmSync(path.join(media, 'jobs'));
});

test('A: the same submit_id twice pays once and returns the same job', { skip }, async () => {
  const calls = net();
  const a = await submit(ID, good({ submit_id: uuid(2) }));
  const b = await submit(ID, good({ submit_id: uuid(2) }));
  assert.equal(a.request_id, `bof-${uuid(2)}`);
  assert.equal(b.request_id, a.request_id);
  assert.equal(createCalls(calls).length, 1);
  const rec = JSON.parse(readFileSync(jobFile(a.request_id), 'utf8'));
  assert.equal(rec.state, 'submitted');
  assert.equal(rec.taskId, 'task_88');
  assert.match(rec.fingerprint, /^[0-9a-f]{64}$/);
});

test('A: two clicks at the same moment with different ids still make one render (the twin is refused), and "send anyway" goes through', { skip }, async () => {
  const calls = net();
  const p = good({ prompt: 'Twin test @ann dance @image_1' });
  const results = await Promise.allSettled([submit(ID, { ...p, submit_id: uuid(3) }), submit(ID, { ...p, submit_id: uuid(4) })]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'recent_duplicate');
  assert.equal(createCalls(calls).length, 1);
  await submit(ID, { ...p, submit_id: uuid(5), force_resend: true });
  assert.equal(createCalls(calls).length, 2);
});

test('A: createTask and uploads carry timeouts', { skip }, async () => {
  const calls = net();
  await submit(ID, good({ prompt: 'Timeout test @ann @image_1', submit_id: uuid(6) }));
  assert.equal(CREATE_TASK_TIMEOUT_MS, 60000);
  assert.equal(UPLOAD_TIMEOUT_MS, 120000);
  assert.ok(createCalls(calls)[0].init.signal instanceof AbortSignal);
  assert.ok(calls.filter((c) => c.url.includes('file-base64-upload')).every((c) => c.init.signal instanceof AbortSignal));
});

test('A: a network error after createTask was sent is "uncertain": the record says so, a twin is refused for 10 minutes, send anyway is allowed', { skip }, async () => {
  let calls = net({ createTask: 'network' });
  const p = good({ prompt: 'Uncertain test @ann @image_1' });
  await assert.rejects(submit(ID, { ...p, submit_id: uuid(7) }), (e) => e.code === 'uncertain' && /kie may have started this video — check before sending again/.test(e.message));
  assert.equal(JSON.parse(readFileSync(jobFile(`bof-${uuid(7)}`), 'utf8')).state, 'uncertain');
  // polling that id says so instead of "lost"
  const r = await result(`bof-${uuid(7)}`);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /may have started/);
  calls = net();
  await assert.rejects(submit(ID, { ...p, submit_id: uuid(8) }), (e) => e.code === 'uncertain' && e.status === 409);
  assert.equal(createCalls(calls).length, 0);
  await submit(ID, { ...p, submit_id: uuid(9), force_resend: true });
  assert.equal(createCalls(calls).length, 1);
});

test('A: kie refusing (4xx) is a plain failure and frees the click: no record is left, a retry is not blocked', { skip }, async () => {
  net({ createTask: 'refused' });
  const p = good({ prompt: 'Refused test @ann @image_1' });
  await assert.rejects(submit(ID, { ...p, submit_id: uuid(10) }), (e) => /insufficient credits/.test(e.message) && !e.uncertain);
  assert.equal(existsSync(jobFile(`bof-${uuid(10)}`)), false);
  const calls = net();
  await submit(ID, { ...p, submit_id: uuid(11) });
  assert.equal(createCalls(calls).length, 1);
});

test('A: a 5xx answer from createTask is uncertain, not a failure', { skip }, async () => {
  net({ createTask: '500' });
  await assert.rejects(submit(ID, good({ prompt: 'Five hundred @ann @image_1', submit_id: uuid(12) })), (e) => e.code === 'uncertain');
});

// ---------- B: finished renders never go missing ----------

test('B: the sweep saves a finished render nobody is polling, and leaves running ones alone', { skip }, async () => {
  const mk = (n, taskId, extra = {}) => writeFileSync(jobFile(`bof-${uuid(n)}`), JSON.stringify({ state: 'submitted', provider: 'kie', endpoint: ID, kind: 'video', taskId, createdAt: new Date().toISOString(), ...extra }));
  mkdirSync(path.join(media, 'jobs'), { recursive: true });
  mk(20, 'task_done');
  globalThis.__bofStudioJobs.clear(); // "the server restarted"
  net({ record: 'running' });
  let out = await sweepJobs();
  assert.deepEqual(out.saved, []);
  assert.ok(existsSync(jobFile(`bof-${uuid(20)}`)));
  const calls = net({ record: 'success' });
  out = await sweepJobs();
  assert.ok(out.saved.includes(`bof-${uuid(20)}`)); // (earlier tests' submitted jobs, also nobody's polling, are saved too)
  assert.ok(calls.some((c) => c.url.includes('taskId=task_done')));
  assert.equal(existsSync(jobFile(`bof-${uuid(20)}`)), false);
  assert.ok(existsSync(path.join(media, `bof-${uuid(20)}-0.mp4`)));
  assert.deepEqual(JSON.parse(readFileSync(path.join(media, `bof-${uuid(20)}.json`), 'utf8')).outputs, [`/api/media/bof-${uuid(20)}-0.mp4`]);
  // the page asking afterwards still gets the finished file
  assert.equal((await result(`bof-${uuid(20)}`)).status, 'completed');
});

test('B: a render kie reports as failed is marked failed (the page is told), not retried forever', { skip }, async () => {
  writeFileSync(jobFile(`bof-${uuid(21)}`), JSON.stringify({ state: 'submitted', provider: 'kie', endpoint: ID, taskId: 'task_bad', createdAt: new Date().toISOString() }));
  globalThis.__bofStudioJobs.clear();
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: { state: 'fail', failMsg: 'bad clip' } }), headers: new Map() });
  assert.deepEqual((await sweepJobs()).failed, [`bof-${uuid(21)}`]);
  const r = await result(`bof-${uuid(21)}`);
  assert.deepEqual([r.status, r.error], ['failed', 'bad clip']);
  assert.equal(existsSync(jobFile(`bof-${uuid(21)}`)), false);
});

// ---------- D: prompt vs slots ----------

test('D: the server refuses @image_N beyond the pictures and any other @word that is not the persona, before any network call', async () => {
  const calls = net();
  const base = good();
  for (const prompt of ['@ann see @image_2', '@ann see @image_0', '@bob dances @image_1', '@ann @image_x', '@ann and @image_9']) {
    await assert.rejects(submit(ID, { ...base, prompt, submit_id: uuid(30) }), (e) => e.status === 400 && /prompt names @/.test(e.message), prompt);
  }
  assert.equal(calls.length, 0);
  assert.equal(parseOmniPayload({ ...base, prompt: 'plain text, mail me at a@b.com, @ann and @image_1 twice @image_1' }).element.name, 'ann');
});

test('D: client and server give the same answer', () => {
  for (const [prompt, n, name] of [['@ann @image_1', 1, 'ann'], ['@ann @image_2', 1, 'ann'], ['@zed', 2, 'ann'], ['no mentions', 0, 'ann'], ['@image_1', 0, 'ann']]) {
    assert.equal(att.promptSlotProblem(prompt, n, name), serverSlotProblem(prompt, n, name), prompt);
  }
  assert.match(att.promptSlotProblem('@image_3', 2, 'ann'), /@image_3.*only 2 pictures/);
  assert.match(att.promptSlotProblem('@bea', 2, 'ann'), /persona is called @ann/);
  const state = { clip: { src: '/x', seconds: 5 }, element: { name: 'ann', images: [{ src: 'a' }] }, pictures: [{ role: 'product', src: 'p' }] };
  assert.match(att.omniProblem(state, '@ann @image_2'), /@image_2/);
  assert.equal(att.omniProblem(state, '@ann @image_1'), null);
});

test('D: changing persona rewrites @oldname to @newname (whole names only)', () => {
  assert.deepEqual(att.renamePersonaMention('@ann waves, @anna stays, email x@ann.com, @ann again', 'ann', 'bea'), { prompt: '@bea waves, @anna stays, email x@ann.com, @bea again', changed: true });
  assert.equal(att.renamePersonaMention('no names', 'ann', 'bea').changed, false);
  assert.equal(att.renamePersonaMention('@ann', 'ann', 'ann').changed, false);
  assert.equal(att.renamePersonaMention('@ann', '', 'bea').changed, false);
});

// ---------- C: picture gaps ----------

const studio = (over = {}) => ({ model: ID, source: 'source.mp4', prompt: 'p', persona: 'ann-lee', element: { name: 'ann', description: 'd', files: ['el-1.jpg'] }, pictures: [{ role: 'product', file: 'in-product.jpg', n: 1 }, { role: 'room', file: 'in-room.jpg', n: 2 }], ...over });
const attach = (s) => ({ target: 'video', template: { id: '2026-12-02--ann-s01', studio: s } });

test('C: picture numbers must run 1..k; a gap, a late start or a missing number refuses the attach with a reason', () => {
  assert.equal(att.omniStateFromTemplateAttach(attach(studio())).ok, true);
  for (const pics of [[{ role: 'product', file: 'a.jpg', n: 1 }, { role: 'room', file: 'b.jpg', n: 3 }], [{ role: 'product', file: 'a.jpg', n: 2 }], [{ role: 'product', file: 'a.jpg', n: 1 }, { role: 'room', file: 'b.jpg' }]]) {
    const r = att.omniStateFromTemplateAttach(attach(studio({ pictures: pics })));
    assert.equal(r.ok, false);
    assert.ok(r.reason.length > 10);
  }
  assert.equal(att.omniStateFromTemplateAttach(attach(studio({ pictures: [{ role: 'product', file: 'a.jpg' }] }))).ok, true); // older template, no numbering at all
  assert.equal(att.pictureGapProblem([1, 2, 3]), null);
  assert.match(att.pictureGapProblem([1, 3]), /1, 3/);
});

test('C: a template the sync marked unusable cannot be attached, is hidden from "Use in Studio", and keeps its reason', () => {
  const t = { studio: studio({ unusable: 'Picture 4 of this render could not be saved.' }) };
  const r = att.omniStateFromTemplateAttach(attach(t.studio));
  assert.equal(r.ok, false);
  assert.match(r.reason, /Picture 4/);
  assert.equal(canUseInStudio(t), false);
  assert.equal(canUseInStudio({ studio: studio() }), true);
  assert.equal(cleanStudio(t.studio).unusable, 'Picture 4 of this render could not be saved.');
  assert.equal('unusable' in cleanStudio(studio()), false);
});

test('G: an attached template shows its persona in the dropdown state, and the element keeps her real name', () => {
  const r = att.omniStateFromTemplateAttach(attach(studio()));
  assert.equal(r.state.element.personaId, 'ann-lee');
  assert.equal(r.state.element.name, 'ann');
});

// ---------- E: Generate waits for uploads ----------

test('E: Generate waits while a picture or the clip is uploading or a send is in flight', () => {
  assert.equal(att.omniBusyReason({}), null);
  assert.equal(att.omniBusyReason(), null);
  assert.match(att.omniBusyReason({ pictureUploading: true }), /picture is still uploading/);
  assert.match(att.omniBusyReason({ clipUploading: true }), /clip is still uploading/);
  assert.match(att.omniBusyReason({ sending: true }), /Wait for it to answer/);
  assert.match(att.omniBusyReason({ sending: true, clipUploading: true, pictureUploading: true }), /Sending/);
});

test('A: the page puts submit_id and force_resend on the wire only when set', () => {
  const s = { clip: { src: '/x' }, element: { name: 'ann', description: 'd', images: [{ src: 'a' }] }, pictures: [] };
  const p = att.buildOmniParams(s, 'hi @ann', { submitId: uuid(40), forceResend: true });
  assert.deepEqual([p.submit_id, p.force_resend], [uuid(40), true]);
  const w = att.omniWirePayload(p);
  assert.deepEqual([w.submit_id, w.force_resend], [uuid(40), true]);
  const plain = att.omniWirePayload(att.buildOmniParams(s, 'hi @ann'));
  assert.equal('submit_id' in plain || 'force_resend' in plain, false);
});

// ---------- F: clip upload origin and capacity ----------

test('F: the clip route needs a same-origin signal: Origin equal to Host, or Sec-Fetch-Site: same-origin; neither is 403', () => {
  const h = (o) => new Headers(o);
  assert.equal(requireSameOrigin(h({ 'sec-fetch-site': 'same-origin' })), null);
  assert.equal(requireSameOrigin(h({ origin: 'http://studio.local:3000', host: 'studio.local:3000' })), null);
  assert.equal(requireSameOrigin(h({})).status, 403);
  assert.equal(requireSameOrigin(h({ host: 'studio.local:3000' })).status, 403);
  assert.equal(requireSameOrigin(h({ origin: 'http://evil.example', host: 'studio.local:3000' })).status, 403);
  assert.equal(requireSameOrigin(h({ origin: 'null', host: 'studio.local:3000' })).status, 403);
  assert.equal(requireSameOrigin(h({ origin: 'http://studio.local:3000', host: 'studio.local:3000', 'sec-fetch-site': 'none' })), null); // Origin still matches
  assert.equal(requireSameOrigin({ origin: 'http://a:1' }).status, 403, 'plain-object headers too');
});

test('F: the clip route itself answers 403 without Origin, and goes on to the upload with it', async () => {
  const { POST } = await import('../app/api/bof/clips/route.js');
  const mk = (headers) => new Request('http://studio.local:3000/api/bof/clips', { method: 'POST', headers: { 'content-type': 'video/mp4', host: 'studio.local:3000', ...headers }, body: Buffer.alloc(20) });
  const none = await POST(mk({}));
  assert.equal(none.status, 403);
  assert.equal((await none.json()).error.code, 'cross_site');
  const ok = await POST(mk({ origin: 'http://studio.local:3000' }));
  assert.notEqual(ok.status, 403); // past the guard (the bytes are not a video, so ffprobe says so: 422, or 500 with no ffprobe)
  assert.equal(clipUploadState().active, 0);
});

const stalled = () => { let c; const s = new ReadableStream({ start(ctl) { c = ctl; } }); return { stream: s, push: (b) => c.enqueue(b), end: () => c.close(), fail: () => c.error(new Error('client went away')) }; };
const probeOk = async () => ({ code: 0, stdout: JSON.stringify({ streams: [{ codec_type: 'video', width: 720, height: 1280, avg_frame_rate: '30/1', codec_name: 'h264' }], format: { duration: '5.0', size: '10' } }), stderr: '' });
const tmpMedia = () => mkdtempSync(path.join(os.tmpdir(), 'omnifix-clips-'));
const flush = () => new Promise((r) => setTimeout(r, 30));

test('F: at most 2 uploads at once, reservations are released on success, failure and abort', async () => {
  const dir = tmpMedia();
  try {
    assert.equal(MAX_CONCURRENT_UPLOADS, 2);
    const a = stalled(); const b = stalled();
    const deps = { mediaDir: dir, run: probeOk, maxBytes: 1000 };
    const pa = saveClip(a.stream, { contentType: 'video/mp4', contentLength: 100 }, deps);
    const pb = saveClip(b.stream, { contentType: 'video/mp4', contentLength: 200 }, deps);
    await flush();
    assert.deepEqual(clipUploadState(), { active: 2, reserved: 300 });
    await assert.rejects(saveClip(stalled().stream, { contentType: 'video/mp4', contentLength: 5 }, deps), (e) => e.status === 429);
    assert.deepEqual(clipUploadState(), { active: 2, reserved: 300 }, 'a refused upload reserves nothing');
    a.push(Buffer.alloc(100)); a.end();
    assert.match((await pa).clip, /^\/api\/bof\/clips\/[0-9a-f]{32}\.mp4$/);
    assert.deepEqual(clipUploadState(), { active: 1, reserved: 200 });
    b.fail(); // the browser went away mid-upload
    await assert.rejects(pb);
    assert.deepEqual(clipUploadState(), { active: 0, reserved: 0 });
    // too big while streaming: released too
    const c = stalled();
    const pc = saveClip(c.stream, { contentType: 'video/mp4', contentLength: 10 }, deps);
    c.push(Buffer.alloc(50));
    await assert.rejects(pc, (e) => e.status === 413);
    assert.deepEqual(clipUploadState(), { active: 0, reserved: 0 });
    assert.deepEqual(readdirSync(path.join(dir, 'clips')).filter((n) => n.endsWith('.part')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F: capacity is reserved up front, also for chunked bodies with no length, and refused with 507 and the measured usage', async () => {
  const dir = tmpMedia();
  try {
    mkdirSync(path.join(dir, 'clips'));
    writeFileSync(path.join(dir, 'clips', 'a'.repeat(32) + '.mp4'), Buffer.alloc(30));
    const deps = { mediaDir: dir, run: probeOk, maxBytes: 60, maxClipsDirBytes: 100 };
    const a = stalled();
    const pa = saveClip(a.stream, { contentType: 'video/mp4' }, deps); // chunked: reserves the whole cap (60)
    await flush();
    assert.deepEqual(clipUploadState(), { active: 1, reserved: 60 });
    // 30 saved + 60 reserved + 60 more > 100
    await assert.rejects(saveClip(stalled().stream, { contentType: 'video/mp4' }, deps), (e) => e.status === 507 && /MB of .* MB is used/.test(e.message) && /reserved by uploads in progress/.test(e.message));
    assert.equal(clipUploadState().reserved, 60);
    a.push(Buffer.alloc(5)); a.end();
    await pa;
    assert.deepEqual(clipUploadState(), { active: 0, reserved: 0 });
    // disk free: below the floor once the reservation is counted
    const lowDisk = { ...deps, maxClipsDirBytes: 1e9, statfs: async () => ({ bavail: 1000, bsize: 1024 * 1024 }), minFreeBytes: 900 * 1024 * 1024 };
    await assert.rejects(saveClip(stalled().stream, { contentType: 'video/mp4', contentLength: 200 * 1024 * 1024 }, { ...lowDisk, maxBytes: 300 * 1024 * 1024 }), (e) => e.status === 507 && /low on disk space/.test(e.message));
    assert.deepEqual(clipUploadState(), { active: 0, reserved: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
