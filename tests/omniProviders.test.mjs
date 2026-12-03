import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const media = mkdtempSync(path.join(os.tmpdir(), 'omni-media-'));
const lib = mkdtempSync(path.join(os.tmpdir(), 'omni-prov-lib-'));
process.env.BOF_STUDIO_MEDIA_DIR = media;
process.env.BOF_LIBRARY_DIR = lib;
process.env.VIDLAB_API_KEY = 'fake-vidlab';
process.env.KIE_API_KEY = 'fake-kie';
const { ROUTES, submit, result, SUPPORTED_MODEL_IDS } = await import('../lib/bof/providers.js');

const ID = 'kling-3-omni-transformation';
const TPL = '/api/bof/library/templates/2026-12-02--ann-s01/file';
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function makeLibrary() {
  const dir = path.join(lib, 'templates', '2026-12-02', 'ann-s01');
  mkdirSync(dir, { recursive: true });
  const names = ['source.mp4', 'el-1.jpg', 'in-product.jpg'];
  writeFileSync(path.join(dir, 'el-1.jpg'), JPG);
  writeFileSync(path.join(dir, 'in-product.jpg'), JPG);
  if (hasFfmpeg) {
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=30', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'source.mp4')]);
  }
  writeFileSync(path.join(dir, 'template.json'), JSON.stringify({ files: names.map((name) => ({ name, role: name.startsWith('source') ? 'source' : 'ref' })) }));
  writeFileSync(path.join(lib, 'templates', 'index.json'), JSON.stringify({ templates: [{ id: '2026-12-02--ann-s01', date: '2026-12-02', persona: 'ann', slot: 's01' }] }));
}

const good = { prompt: 'Make @ann dance. @image_1 is the product.', video_url: `${TPL}/source.mp4`, element: { name: 'ann', description: 'Ann', images: [`${TPL}/el-1.jpg`] }, images_list: [`${TPL}/in-product.jpg`], resolution: '720p', aspect_ratio: '9:16' };

function net({ state = 'running' } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, headers: new Map() });
    if (u.includes('file-base64-upload')) return json({ data: { downloadUrl: 'https://files.example/u' } });
    if (u.endsWith('/jobs/createTask')) return json({ code: 200, data: { taskId: 'task_77' } });
    if (u.includes('/jobs/recordInfo')) return state === 'success' ? json({ data: { state: 'success', resultJson: JSON.stringify({ resultUrls: ['https://cdn.example/out.mp4'] }) } }) : json({ data: { state: 'generating' } });
    if (u.startsWith('https://cdn.example/')) return json({});
    return json({}, 404);
  };
  return calls;
}

test('the Omni route is kie only and listed', () => {
  assert.deepEqual(ROUTES[ID], { kind: 'video', kie: { model: 'kling-3.0-omni/transformation', shape: 'kie-omni' }, kieOnly: true });
  assert.ok(SUPPORTED_MODEL_IDS.includes(ID));
});

test('a bad request is refused before any network call (nothing to VidLab, nothing to kie)', async () => {
  const calls = net();
  for (const bad of [{ ...good, prompt: '' }, { ...good, video_url: undefined }, { ...good, element: { name: 'Ann Lee', images: good.element.images } }, { ...good, resolution: '480p' }]) {
    await assert.rejects(submit(ID, bad), (e) => e.status === 400);
  }
  assert.equal(calls.length, 0);
});

test('submit goes straight to kie, writes the task id to MEDIA_DIR/jobs, and a "restart" still finds the render', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  makeLibrary();
  let calls = net();
  const sub = await submit(ID, good);
  assert.equal(sub.provider, 'kie');
  assert.equal(calls.some((c) => c.url.includes('vidlab.ai')), false);
  assert.equal(calls.filter((c) => c.url.endsWith('/jobs/createTask')).length, 1);
  const file = path.join(media, 'jobs', `${sub.request_id}.json`);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).taskId, 'task_77');
  // the favourites list gets a real key
  await new Promise((r) => setTimeout(r, 60));
  const usage = readFileSync(path.join(media, 'model-usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(usage.some((u) => u.key === 'kie:kling-3.0-omni/transformation' && u.kind === 'video'));

  // simulate a restart: forget the in-memory list, keep the disk
  globalThis.__bofStudioJobs.clear();
  calls = net();
  assert.equal((await result(sub.request_id)).status, 'processing');
  assert.ok(calls.some((c) => c.url.includes('/jobs/recordInfo?taskId=task_77')));
  calls = net({ state: 'success' });
  const done = await result(sub.request_id);
  assert.equal(done.status, 'completed');
  assert.match(done.url, /^\/api\/media\/bof-.*-0\.mp4$/);
  assert.equal(existsSync(file), false); // finished: the record is removed
  assert.equal(readdirSync(path.join(media, 'jobs')).length, 0);
});

test('an unknown job id with no record is reported as lost, not a crash', async () => {
  net();
  const r = await result('bof-00000000-0000-0000-0000-000000000000');
  assert.equal(r.status, 'failed');
});
