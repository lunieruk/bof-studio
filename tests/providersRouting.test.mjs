import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set up before the module loads: where files go, and (fake) keys.
const dir = mkdtempSync(path.join(os.tmpdir(), 'prov-'));
process.env.BOF_STUDIO_MEDIA_DIR = dir;
process.env.VIDLAB_API_KEY = 'fake-vidlab';
process.env.KIE_API_KEY = 'fake-kie';
process.env.WAVESPEED_API_KEY = 'fake-ws';
const { ROUTES, submit, result, ProviderError } = await import('../lib/bof/providers.js');

const VIDLAB_MODELS = {
  'nano-banana-pro': { kind: 'image', params: { prompt: { required: true }, images: { max: 14 }, aspect_ratio: { values: ['1:1', '9:16'] }, resolution: { values: ['1k', '2k'] } } },
  'seedream-5.5': { kind: 'image', params: { prompt: { required: true }, images: { max: 10 }, aspect_ratio: { values: ['1:1', '9:16'] }, resolution: { values: ['1k', '2k'] } } },
  'kling-3.0-omni': { kind: 'video', params: { prompt: { required: true }, images: { max: 4 }, duration: { min: 3, max: 15 }, generate_audio: { values: [true, false] }, negative_prompt: {}, resolution: { values: ['720p', '1080p'] }, aspect_ratio: { values: ['16:9', '9:16'] } } },
};

function fakeNetwork({ vidlabSubmitFails = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.Authorization });
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, statusText: 'x' });
    let m;
    if ((m = /vidlab\.ai\/v1\/models\/([^?]+)$/.exec(u))) {
      const meta = VIDLAB_MODELS[decodeURIComponent(m[1])];
      return meta ? json({ data: { id: m[1], ...meta } }) : json({}, 404);
    }
    if (u.endsWith('vidlab.ai/v1/generations') && init.method === 'POST') return vidlabSubmitFails ? json({ error: { message: 'down' } }, 503) : json({ id: 'gen_1' });
    if (u.includes('vidlab.ai/v1/generations/gen_1')) return json({ data: { status: 'succeeded', outputs: ['https://cdn.vidlab/x.png'] } });
    if (u.endsWith('api.kie.ai/api/v1/jobs/createTask')) return json({ data: { taskId: 'kie_1' } });
    if (u.endsWith('api.wavespeed.ai/api/v3/models')) return json({ data: [{ model_id: 'wavespeed-ai/scail', type: 'motion-control', base_price: 0.04, api_schema: { api_schemas: [{ request_schema: { properties: { image: { type: 'string', 'x-accept': 'image/*' }, video: { type: 'string', 'x-accept': 'video/*' }, resolution: { type: 'string', enum: ['480p', '720p'] } }, required: ['image', 'video'] } }] } }] });
    if (u.endsWith('api.wavespeed.ai/api/v3/model/price')) return json({ code: 200, data: { price: 0.2, discounted_price: 0.18, currency: 'USD' } });
    if (u.endsWith('api.wavespeed.ai/api/v3/wavespeed-ai/scail')) return json({ code: 200, data: { id: 'ws_1', urls: { get: 'https://api.wavespeed.ai/api/v3/predictions/ws_1/result' } } });
    if (u.includes('predictions/ws_1/result')) return json({ data: { status: 'completed', outputs: ['https://cdn.ws/out.mp4'] } });
    if (u.startsWith('https://cdn.')) return json({});
    return json({}, 404);
  };
  return calls;
}
const usageLines = () => (existsSync(path.join(dir, 'model-usage.jsonl')) ? readFileSync(path.join(dir, 'model-usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the 16 old ids are all still routed exactly as before', () => {
  assert.equal(Object.keys(ROUTES).filter((k) => !ROUTES[k].kieOnly).length, 16);
  assert.deepEqual(ROUTES['kling-3-omni-transformation'], { kind: 'video', kie: { model: 'kling-3.0-omni/transformation', shape: 'kie-omni' }, kieOnly: true });
  assert.deepEqual(ROUTES['nano-banana-pro'], { kind: 'image', vidlab: 'nano-banana-pro', kie: { model: 'nano-banana-pro', shape: 'kie-image' } });
  assert.deepEqual(ROUTES['seedance-2-mini-omni-reference'], { kind: 'video', vidlab: 'seedance-2.0-mini', kie: { model: 'bytedance/seedance-2-mini', shape: 'kie-seedance' } });
  assert.equal(ROUTES['seedream-5.5'].vidlab, 'seedream-5.5');
  assert.equal(ROUTES['gpt-image-2-image-to-image'].vidlab, 'gpt-image-2');
  assert.equal(ROUTES['seedance-2-image-to-video-fast'].vidlab, 'seedance-2.0-fast');
});

test('an old id goes to VidLab first with the same body as before, and falls back to kie when VidLab is down', async () => {
  let calls = fakeNetwork();
  const ok = await submit('nano-banana-pro-edit', { prompt: 'p', aspect_ratio: '9:16', resolution: '2K', images_list: ['https://x/a.png'] });
  assert.equal(ok.provider, 'vidlab');
  const post = calls.find((c) => c.url.endsWith('/v1/generations') && c.method === 'POST');
  assert.deepEqual(post.body, { model: 'nano-banana-pro', input: { prompt: 'p', aspect_ratio: '9:16', resolution: '2k', images: ['https://x/a.png'] }, max_cost_usd: 3 });

  calls = fakeNetwork({ vidlabSubmitFails: true });
  const fb = await submit('nano-banana-pro', { prompt: 'p' });
  assert.equal(fb.provider, 'kie');
  assert.ok(calls.some((c) => c.url.endsWith('/jobs/createTask') && c.body.model === 'nano-banana-pro'));
});

test('an unknown id is still a 404 naming the wired models', async () => {
  fakeNetwork();
  await assert.rejects(submit('flux-9', { prompt: 'x' }), (e) => e instanceof ProviderError && e.status === 404 && /seedream-5\.5/.test(e.message));
  await assert.rejects(submit('vidlab:not-a-model', { prompt: 'x' }), (e) => e.status === 404);
});

test('vidlab:<id> runs through the same input builder, with no kie fallback, and is logged for favourites', async () => {
  const calls = fakeNetwork();
  const r = await submit('vidlab:kling-3.0-omni', { prompt: 'p', duration: 5, generate_audio: false, resolution: '1080p', aspect_ratio: '9:16', negative_prompt: 'blur' });
  assert.equal(r.provider, 'vidlab');
  const post = calls.find((c) => c.url.endsWith('/v1/generations') && c.method === 'POST');
  assert.deepEqual(post.body.input, { prompt: 'p', aspect_ratio: '9:16', resolution: '1080p', duration: 5, generate_audio: false, negative_prompt: 'blur' });
  await sleep(300); // the usage line is written in the background
  assert.ok(usageLines().some((u) => u.key === 'vidlab:kling-3.0-omni' && u.kind === 'video' && typeof u.ts === 'number'));
  // generic route: a bad ratio is the user's to fix
  await assert.rejects(submit('vidlab:seedream-5.5', { prompt: 'p', aspect_ratio: '7:3' }), (e) => e.status === 400);
});

test('old ids log under their VidLab catalogue key', async () => {
  fakeNetwork();
  await submit('seedream-5.5', { prompt: 'p' });
  await sleep(300); // the usage line is written in the background
  assert.ok(usageLines().some((u) => u.key === 'vidlab:seedream-5.5' && u.kind === 'image'));
});

test('wavespeed:<model_id> submits, polls the returned url, and saves the file to MEDIA_DIR', async () => {
  const calls = fakeNetwork();
  const sub = await submit('wavespeed:wavespeed-ai/scail', { image_url: 'https://x/a.png', video_url: 'https://x/v.mp4', resolution: '720p' });
  assert.equal(sub.provider, 'wavespeed');
  const post = calls.find((c) => c.url.endsWith('/api/v3/wavespeed-ai/scail'));
  assert.deepEqual(post.body, { image: 'https://x/a.png', video: 'https://x/v.mp4', resolution: '720p' });
  assert.equal(post.auth, 'Bearer fake-ws');
  const res = await result(sub.request_id);
  assert.equal(res.status, 'completed');
  assert.match(res.url, /^\/api\/media\/bof-[0-9a-f-]{36}-0\.mp4$/);
  assert.ok(existsSync(path.join(dir, path.basename(res.url))));
  await sleep(300); // the usage line is written in the background
  assert.ok(usageLines().some((u) => u.key === 'wavespeed:wavespeed-ai/scail' && u.kind === 'video'));
});

test('codex:gpt-image goes to the Codex runner, and a 429 from the cap reaches the caller', async () => {
  fakeNetwork();
  const seen = [];
  globalThis.__bofStudioShared.codex = {
    submit: async (j) => { seen.push(j); if (seen.length > 1) throw new ProviderError('limit', 429); return j.requestId; },
    status: () => ({ state: 'done', file: 'bof-x-0.png' }),
  };
  const sub = await submit('codex:gpt-image', { prompt: 'p', aspect_ratio: '9:16', images_list: ['https://x/a.png'] });
  assert.equal(sub.provider, 'codex');
  assert.deepEqual({ prompt: seen[0].prompt, images: seen[0].images, aspectRatio: seen[0].aspectRatio }, { prompt: 'p', images: ['https://x/a.png'], aspectRatio: '9:16' });
  const res = await result(sub.request_id);
  assert.equal(res.status, 'completed');
  assert.equal(res.url, '/api/media/bof-x-0.png');
  await assert.rejects(submit('codex:gpt-image', { prompt: 'p' }), (e) => e.status === 429);
});
