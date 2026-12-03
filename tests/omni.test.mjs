import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyUrl, parseOmniPayload, submitOmni, buildKieBody, transcodeArgs, probeArgs, readProbe, needsTranscode, checkClipLength,
  oneAtATime, persistJob, loadJob, removeJob, KIE_UPLOAD, OMNI_KIE_MODEL,
} from '../lib/bof/omni.js';
import { saveClip, cleanOldClips, openClip } from '../lib/bof/clips.js';

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);
const MP4 = Buffer.from('fake-mp4-bytes-for-tests');
const TPL = '/api/bof/library/templates/2026-12-02--ann-s01/file';
const ok = { prompt: 'Make @ann dance like the clip. @image_1 is the product.', video_url: `${TPL}/source.mp4`, element: { name: 'ann', description: 'Ann, a made-up woman', images: [`${TPL}/el-1.jpg`, `${TPL}/el-2.jpg`] }, images_list: [`${TPL}/in-product.jpg`, `${TPL}/in-room.png`] };

function library() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'omni-lib-'));
  const dir = path.join(root, 'templates', '2026-12-02', 'ann-s01');
  mkdirSync(dir, { recursive: true });
  const files = [['source.mp4', MP4, 'source'], ['el-1.jpg', JPG, 'ref'], ['el-2.jpg', JPG, 'ref'], ['in-product.jpg', JPG, 'product'], ['in-room.png', PNG, 'room']];
  for (const [n, b] of files) writeFileSync(path.join(dir, n), b);
  writeFileSync(path.join(dir, 'template.json'), JSON.stringify({ date: '2026-12-02', persona: 'ann', slot: 's01', files: files.map(([name, , role]) => ({ name, role })) }));
  writeFileSync(path.join(root, 'templates', 'index.json'), JSON.stringify({ templates: [{ id: '2026-12-02--ann-s01', date: '2026-12-02', persona: 'ann', slot: 's01' }] }));
  return { root, env: { BOF_LIBRARY_DIR: root }, clean: () => rmSync(root, { recursive: true, force: true }) };
}

const probeJson = (o = {}) => JSON.stringify({
  streams: [{ codec_type: 'video', codec_name: o.codec || 'h264', width: o.w || 720, height: o.h || 1280, avg_frame_rate: o.fps || '30/1', duration: String(o.sec ?? 6) }],
  format: { duration: String(o.sec ?? 6), tags: { major_brand: o.brand || 'isom' } },
});

function fakeKie() {
  const calls = [];
  let n = 0;
  const fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: u, init, body });
    const json = (b) => ({ ok: true, status: 200, json: async () => b, headers: new Map() });
    if (u === KIE_UPLOAD) return json({ data: { downloadUrl: `https://files.example/u${++n}` } });
    if (u.endsWith('/jobs/createTask')) return json({ code: 200, data: { taskId: 'task_1' } });
    return { ok: false, status: 404, json: async () => ({}), headers: new Map() };
  };
  return { fetch, calls };
}

test('classifyUrl: only our exact same-origin paths and allowed https hosts', () => {
  assert.deepEqual(classifyUrl(`${TPL}/source.mp4`), { type: 'template-file', id: '2026-12-02--ann-s01', name: 'source.mp4' });
  assert.deepEqual(classifyUrl('/api/bof/personas/ann/refs/pack-front'), { type: 'persona-ref', id: 'ann', ref: 'pack-front' });
  assert.deepEqual(classifyUrl('/api/bof/library/rooms/room-1/image'), { type: 'room', id: 'room-1' });
  assert.deepEqual(classifyUrl(`/api/bof/clips/${'a'.repeat(32)}.mp4`), { type: 'clip', id: 'a'.repeat(32) });
  assert.equal(classifyUrl('https://media.vidlab.ai/x.png').type, 'remote');
  for (const bad of [
    '/api/bof/library/templates/../../etc/passwd', '/api/bof/library/templates/2026-12-02--ann-s01/file/../template.json',
    '/api/bof/library/templates/2026-12-02--ann-s01/file/%2e%2e%2fx.jpg', `${TPL}/source.mp4?x=1`, `${TPL}/source.mp4#a`,
    '/api/bof/personas/../refs/x', '/api/bof/personas/ann/refs/x/../y', '/api/bof/clips/../../x.mp4', '/api/bof/clips/short.mp4',
    '/api/bof/clips/' + 'A'.repeat(32) + '.mp4', '//evil.example/x.png', 'http://localhost:3211/api/bof/clips/' + 'a'.repeat(32) + '.mp4',
    'http://media.vidlab.ai/x.png', 'https://evil.example/x.png', 'https://vidlab.ai.evil.example/x.png', 'https://user:pw@vidlab.ai/x.png',
    'file:///etc/passwd', 'ftp://vidlab.ai/x', '/api/media/bof-x.mp4', '', null, 5,
  ]) assert.equal(classifyUrl(bad), null, String(bad));
});

test('validation refuses bad input before any network call', async () => {
  const net = fakeKie();
  const cases = [
    [{ ...ok, prompt: '  ' }, /prompt/i],
    [{ ...ok, video_url: undefined }, /source clip/i],
    [{ ...ok, video_url: 'https://evil.example/c.mp4' }, /source clip/i],
    [{ ...ok, video_url: `${TPL}/in-product.jpg` }, /mp4/i],
    [{ ...ok, video_url: '/api/bof/personas/ann/refs/x' }, /source clip/i],
    [{ ...ok, element: undefined }, /element/i],
    [{ ...ok, element: { ...ok.element, name: 'Ann Lee' } }, /element name/i],
    [{ ...ok, element: { ...ok.element, name: '1ann' } }, /element name/i],
    [{ ...ok, element: { ...ok.element, images: [] } }, /1-4/],
    [{ ...ok, element: { ...ok.element, images: Array(5).fill(`${TPL}/el-1.jpg`) } }, /1-4/],
    [{ ...ok, element: { ...ok.element, images: ['https://evil.example/a.png'] } }, /Persona picture 1/],
    [{ ...ok, images_list: Array(7).fill(`${TPL}/in-product.jpg`) }, /At most 6/],
    [{ ...ok, images_list: [`/api/bof/clips/${'a'.repeat(32)}.mp4`] }, /Picture 1/],
    [{ ...ok, images_list: [`${TPL}/source.mp4`] }, /must be a picture/],
    [{ ...ok, resolution: '480p' }, /720p or 1080p/],
    [{ ...ok, resolution: '4k' }, /720p or 1080p/],
  ];
  for (const [payload, re] of cases) {
    await assert.rejects(() => submitOmni(payload, { key: 'k', mediaDir: os.tmpdir(), fetch: net.fetch, env: {} }), (e) => e.status === 400 && re.test(e.message), JSON.stringify(payload).slice(0, 120));
  }
  assert.equal(net.calls.length, 0);
});

test('payload: aspect is 9:16 unless 16:9 or 1:1 (never auto); videos_list and video_files also carry the clip; element name is lowercased', () => {
  assert.equal(parseOmniPayload({ ...ok, aspect_ratio: 'auto' }).aspect_ratio, '9:16');
  assert.equal(parseOmniPayload({ ...ok, aspect_ratio: undefined }).aspect_ratio, '9:16');
  assert.equal(parseOmniPayload({ ...ok, aspect_ratio: '16:9' }).aspect_ratio, '16:9');
  assert.equal(parseOmniPayload({ ...ok, aspect_ratio: '1:1' }).aspect_ratio, '1:1');
  assert.equal(parseOmniPayload({ ...ok, video_url: undefined, videos_list: [ok.video_url] }).clip.name, 'source.mp4');
  assert.equal(parseOmniPayload({ ...ok, video_url: undefined, video_files: [ok.video_url] }).clip.name, 'source.mp4');
  assert.equal(parseOmniPayload({ ...ok, element: { ...ok.element, name: 'ANN' } }).element.name, 'ann');
  assert.equal(parseOmniPayload({ ...ok, resolution: '1080P' }).resolution, '1080p');
  assert.equal(parseOmniPayload({ ...ok, resolution: undefined }).resolution, '720p');
  assert.match(parseOmniPayload({ ...ok, element: { name: 'ann', images: ok.element.images } }).element.description, /ann/);
});

test('kie body is exactly the proven omni_transform.mjs shape, with the picture order kept', async () => {
  const lib = library();
  const net = fakeKie();
  const runs = [];
  const run = async (cmd, args) => { runs.push([cmd, ...args]); return { code: 0, stdout: probeJson(), stderr: '' }; };
  try {
    const id = await submitOmni({ ...ok, aspect_ratio: 'auto', resolution: '1080p' }, { key: 'k', mediaDir: lib.root, env: lib.env, fetch: net.fetch, run });
    assert.equal(id, 'task_1');
    const uploads = net.calls.filter((c) => c.url === KIE_UPLOAD);
    assert.equal(uploads.length, 5); // clip, 2 pictures, 2 element pictures: in that order
    assert.match(uploads[0].body.base64Data, /^data:video\/mp4;base64,/);
    assert.match(uploads[1].body.base64Data, /^data:image\/jpeg;base64,/);
    assert.match(uploads[2].body.base64Data, /^data:image\/png;base64,/);
    assert.equal(new Set(uploads.map((u) => u.body.uploadPath)).size, 5);
    for (const u of uploads) assert.equal(u.init.headers.Authorization, 'Bearer k');
    const create = net.calls.find((c) => c.url.endsWith('/jobs/createTask'));
    assert.deepEqual(create.body, {
      model: OMNI_KIE_MODEL,
      input: {
        prompt: ok.prompt,
        video_urls: ['https://files.example/u1'],
        resolution: '1080p',
        aspect_ratio: '9:16',
        audio: false,
        elements: [{ name: 'ann', description: 'Ann, a made-up woman', element_input_urls: ['https://files.example/u4', 'https://files.example/u5'] }],
        image_urls: ['https://files.example/u2', 'https://files.example/u3'],
      },
    });
    assert.deepEqual(Object.keys(create.body.input), ['prompt', 'video_urls', 'resolution', 'aspect_ratio', 'audio', 'elements', 'image_urls']);
    assert.equal(runs.length, 1); // only ffprobe: a 720x1280 h264 30 fps clip needs no conversion
    assert.equal(runs[0][0], 'ffprobe');
  } finally { lib.clean(); }
});

test('no pictures: image_urls is left out entirely', () => {
  const b = buildKieBody({ prompt: 'p', resolution: '720p', aspect_ratio: '9:16', element: { name: 'a', description: 'd' } }, { videoUrl: 'v', imageUrls: [], elementUrls: ['e'] });
  assert.equal('image_urls' in b.input, false);
});

test('a clip that is too long or short is refused with a plain message and nothing is uploaded', async () => {
  const lib = library();
  const net = fakeKie();
  try {
    for (const [sec, text] of [[12, '12.0 s'], [1, '1.0 s'], [10.3, '10.3 s']]) {
      const run = async () => ({ code: 0, stdout: probeJson({ sec }), stderr: '' });
      await assert.rejects(() => submitOmni(ok, { key: 'k', mediaDir: lib.root, env: lib.env, fetch: net.fetch, run }), (e) => e.status === 422 && e.message === `Clip must be 2-10 seconds; this one is ${text}`);
    }
    for (const sec of [2, 10]) assert.doesNotThrow(() => checkClipLength({ seconds: sec }));
    assert.equal(net.calls.length, 0);
  } finally { lib.clean(); }
});

test('an over-size or odd clip is converted with the whitelisted, one-at-a-time ffmpeg command', async () => {
  const lib = library();
  const net = fakeKie();
  const runs = [];
  const run = async (cmd, args) => {
    runs.push([cmd, ...args]);
    if (cmd === 'ffprobe') return { code: 0, stdout: probeJson({ w: 1080, h: 1920, fps: '25/1' }), stderr: '' };
    writeFileSync(args[args.length - 1], 'converted'); // ffmpeg's output file is its last argument
    return { code: 0, stdout: '', stderr: '' };
  };
  try {
    await submitOmni(ok, { key: 'k', mediaDir: lib.root, env: lib.env, fetch: net.fetch, run });
    const ff = runs.find((r) => r[0] === 'nice');
    assert.deepEqual(ff.slice(0, 3), ['nice', '-n', '15']);
    assert.equal(ff[3], 'ffmpeg');
    const joined = ff.join(' ');
    assert.match(joined, /-protocol_whitelist file -f mov -i /);
    assert.match(joined, /scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2/);
    assert.match(joined, / -an /);
    assert.ok(ff.indexOf('-protocol_whitelist') < ff.indexOf('-i'));
    assert.deepEqual(runs[0].slice(0, 5), ['ffprobe', '-v', 'error', '-protocol_whitelist', 'file']);
    assert.ok(runs[0].includes('-f') && runs[0].includes('mov'));
    // the converted bytes (not the original) are what kie gets
    const first = net.calls.find((c) => c.url === KIE_UPLOAD);
    assert.equal(Buffer.from(first.body.base64Data.split(',')[1], 'base64').toString(), 'converted');
  } finally { lib.clean(); }
  // temp folders are always removed
  assert.equal(readdirSync(os.tmpdir()).filter((n) => n.startsWith('bof-omni-') && existsSync(path.join(os.tmpdir(), n, 'out.mp4'))).length, 0);
});

test('conversion rules: pixels, fps, codec, QuickTime brand; rotation swaps the size; fps is clamped', () => {
  const base = { width: 720, height: 1280, fps: 30, codec: 'h264', qt: false };
  assert.equal(needsTranscode(base), false);
  assert.equal(needsTranscode({ ...base, width: 1080, height: 1920 }), true);
  assert.equal(needsTranscode({ ...base, fps: 23 }), true);
  assert.equal(needsTranscode({ ...base, fps: 120 }), true);
  assert.equal(needsTranscode({ ...base, fps: 0 }), true);
  assert.equal(needsTranscode({ ...base, codec: 'hevc' }), true);
  assert.equal(needsTranscode({ ...base, qt: true }), true);
  const rot = readProbe({ streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1', side_data_list: [{ rotation: -90 }] }], format: { duration: '5' } });
  assert.deepEqual([rot.width, rot.height], [1080, 1920]);
  assert.match(transcodeArgs('in', 'out', { width: 1920, height: 1080, fps: 120 }).join(' '), /scale=1280:720.*fps=60/);
  assert.match(transcodeArgs('in', 'out', { width: 720, height: 1280, fps: 0 }).join(' '), /fps=30/);
  assert.equal(probeArgs('f').includes('-protocol_whitelist'), true);
});

test('remote links: redirects refused, size capped, allowed host only; kie gets the re-uploaded bytes', async () => {
  const lib = library();
  const net = fakeKie();
  const seen = [];
  const doFetch = async (url, init) => {
    if (String(url).startsWith('https://media.vidlab.ai/')) {
      seen.push({ url: String(url), init });
      if (String(url).endsWith('big.png')) return { ok: true, status: 200, headers: new Map([['content-length', String(20 * 1024 * 1024)]]), body: null, arrayBuffer: async () => new ArrayBuffer(0) };
      return { ok: true, status: 200, headers: new Map([['content-type', 'image/png']]), arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.length) };
    }
    return net.fetch(url, init);
  };
  const run = async () => ({ code: 0, stdout: probeJson(), stderr: '' });
  try {
    await submitOmni({ ...ok, images_list: ['https://media.vidlab.ai/up/me.png'] }, { key: 'k', mediaDir: lib.root, env: lib.env, fetch: doFetch, run });
    assert.equal(seen[0].init.redirect, 'error');
    assert.ok(seen[0].init.signal);
    const up = net.calls.filter((c) => c.url === KIE_UPLOAD)[1];
    assert.match(up.body.base64Data, /^data:image\/png;base64,/);
    await assert.rejects(() => submitOmni({ ...ok, images_list: ['https://media.vidlab.ai/up/big.png'] }, { key: 'k', mediaDir: lib.root, env: lib.env, fetch: doFetch, run }), (e) => e.status === 400 && /too big/.test(e.message));
  } finally { lib.clean(); }
});

test('a library file that is not listed in template.json, or is missing, is refused', async () => {
  const lib = library();
  const net = fakeKie();
  const run = async () => ({ code: 0, stdout: probeJson(), stderr: '' });
  try {
    writeFileSync(path.join(lib.root, 'templates', '2026-12-02', 'ann-s01', 'secret.jpg'), JPG);
    await assert.rejects(() => submitOmni({ ...ok, images_list: [`${TPL}/secret.jpg`] }, { key: 'k', mediaDir: lib.root, env: lib.env, fetch: net.fetch, run }), (e) => e.status === 400);
    await assert.rejects(() => submitOmni({ ...ok, images_list: [`${TPL}/missing.jpg`] }, { key: 'k', mediaDir: lib.root, env: lib.env, fetch: net.fetch, run }), (e) => e.status === 400);
    assert.equal(net.calls.length, 0);
  } finally { lib.clean(); }
});

test('kie refusing the task is an error and the key is never in it', async () => {
  const lib = library();
  const run = async () => ({ code: 0, stdout: probeJson(), stderr: '' });
  const fetch = async (url) => (String(url) === KIE_UPLOAD
    ? { ok: true, json: async () => ({ data: { downloadUrl: 'https://files.example/u' } }) }
    : { ok: false, status: 402, json: async () => ({ code: 402, msg: 'insufficient credits' }) });
  try {
    await assert.rejects(() => submitOmni(ok, { key: 'SECRET-KEY', mediaDir: lib.root, env: lib.env, fetch, run }), (e) => /insufficient credits/.test(e.message) && !/SECRET-KEY/.test(e.message));
    await assert.rejects(() => submitOmni(ok, { mediaDir: lib.root, env: lib.env, fetch, run }), (e) => e.status === 500 && /KIE_API_KEY/.test(e.message));
  } finally { lib.clean(); }
});

test('ffprobe/ffmpeg jobs run one at a time, and a failure does not block the queue', async () => {
  let running = 0;
  let peak = 0;
  const job = (fail) => oneAtATime(async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 10)); running--; if (fail) throw new Error('x'); return 1; });
  const results = await Promise.allSettled([job(false), job(true), job(false), job(false)]);
  assert.equal(peak, 1);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
});

// ---------- uploaded clips ----------

const streamOf = (chunks) => new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } });
const probeOk = async () => ({ code: 0, stdout: probeJson({ sec: 5.04 }), stderr: '' });

test('clip upload: streams to disk, returns link + length + size; wrong type and empty body refused', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clips-'));
  try {
    const out = await saveClip(streamOf([Buffer.alloc(10), Buffer.alloc(5)]), { contentType: 'video/mp4' }, { mediaDir: dir, run: probeOk });
    assert.match(out.clip, /^\/api\/bof\/clips\/[0-9a-f]{32}\.mp4$/);
    assert.deepEqual([out.seconds, out.width, out.height], [5, 720, 1280]);
    assert.equal(readdirSync(path.join(dir, 'clips')).length, 1);
    const name = out.clip.split('/').pop();
    const { handle, size } = await openClip(dir, name);
    await handle.close();
    assert.equal(size, 15);
    await assert.rejects(() => openClip(dir, '../x.mp4'), (e) => e.status === 404);
    await assert.rejects(() => openClip(dir, 'a'.repeat(32) + '.mp4'), (e) => e.status === 404);
    await assert.rejects(() => saveClip(streamOf([Buffer.alloc(1)]), { contentType: 'text/html' }, { mediaDir: dir, run: probeOk }), (e) => e.status === 415);
    await assert.rejects(() => saveClip(streamOf([]), { contentType: 'video/quicktime' }, { mediaDir: dir, run: probeOk }), (e) => e.status === 400);
    assert.deepEqual(readdirSync(path.join(dir, 'clips')).filter((n) => n.endsWith('.part')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('clip upload: the cap is counted while streaming (a lying or missing Content-Length cannot get past it) and leaves no file', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clips-'));
  try {
    const chunks = [Buffer.alloc(40), Buffer.alloc(40), Buffer.alloc(40)];
    await assert.rejects(() => saveClip(streamOf(chunks), { contentType: 'video/mp4', contentLength: 10 }, { mediaDir: dir, run: probeOk, maxBytes: 100 }), (e) => e.status === 413);
    await assert.rejects(() => saveClip(streamOf(chunks), { contentType: 'video/mp4' }, { mediaDir: dir, run: probeOk, maxBytes: 100 }), (e) => e.status === 413);
    await assert.rejects(() => saveClip(streamOf([Buffer.alloc(1)]), { contentType: 'video/mp4', contentLength: 101 }, { mediaDir: dir, run: probeOk, maxBytes: 100 }), (e) => e.status === 413);
    assert.deepEqual(readdirSync(path.join(dir, 'clips')), []);
    // not a video: ffprobe says no, the file is removed
    await assert.rejects(() => saveClip(streamOf([Buffer.alloc(10)]), { contentType: 'video/mp4' }, { mediaDir: dir, run: async () => ({ code: 1, stdout: '', stderr: 'bad' }) }), (e) => e.status === 422);
    assert.deepEqual(readdirSync(path.join(dir, 'clips')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('clip upload: clips older than 24 h are deleted on the next upload; fresh ones and other files stay', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clips-'));
  try {
    mkdirSync(path.join(dir, 'clips'));
    const old = path.join(dir, 'clips', 'b'.repeat(32) + '.mp4');
    const part = path.join(dir, 'clips', 'c'.repeat(32) + '.part');
    const fresh = path.join(dir, 'clips', 'd'.repeat(32) + '.mp4');
    const other = path.join(dir, 'clips', 'keep.txt');
    for (const f of [old, part, fresh, other]) writeFileSync(f, 'x');
    const longAgo = new Date(Date.now() - 25 * 3600 * 1000);
    utimesSync(old, longAgo, longAgo);
    utimesSync(part, longAgo, longAgo);
    utimesSync(other, longAgo, longAgo);
    await saveClip(streamOf([Buffer.alloc(3)]), { contentType: 'video/mp4' }, { mediaDir: dir, run: probeOk });
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(part), false);
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(other), true);
    assert.equal(await cleanOldClips(dir), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an uploaded clip link is read from disk and prepared like any other clip', async () => {
  const lib = library();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clips-'));
  const net = fakeKie();
  try {
    const out = await saveClip(streamOf([MP4]), { contentType: 'video/mp4' }, { mediaDir: dir, run: probeOk });
    const run = async () => ({ code: 0, stdout: probeJson(), stderr: '' });
    await submitOmni({ ...ok, video_url: out.clip }, { key: 'k', mediaDir: dir, env: lib.env, fetch: net.fetch, run });
    const first = net.calls.find((c) => c.url === KIE_UPLOAD);
    assert.equal(Buffer.from(first.body.base64Data.split(',')[1], 'base64').toString(), MP4.toString());
    await assert.rejects(() => submitOmni({ ...ok, video_url: `/api/bof/clips/${'e'.repeat(32)}.mp4` }, { key: 'k', mediaDir: dir, env: lib.env, fetch: net.fetch, run }), (e) => e.status === 400);
  } finally { lib.clean(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------- paid-job records ----------

test('job records: written the moment a task exists, read back, removed; bad ids touch nothing', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  const id = 'bof-12345678-1234-1234-1234-123456789abc';
  try {
    assert.equal(await persistJob(dir, id, { taskId: 'task_9', provider: 'kie' }), true);
    assert.equal((await loadJob(dir, id)).taskId, 'task_9');
    assert.equal(await persistJob(dir, '../escape', { taskId: 'x' }), false);
    assert.equal(await loadJob(dir, '../escape'), null);
    assert.equal(await loadJob(dir, 'bof-00000000-0000-0000-0000-000000000000'), null);
    await removeJob(dir, id);
    assert.equal(await loadJob(dir, id), null);
    assert.deepEqual(readdirSync(path.join(dir, 'jobs')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
