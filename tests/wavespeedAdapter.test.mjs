import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildInput, createWavespeed, schemaToParams, normaliseCap, GENERATION_TYPES } from '../lib/bof/wavespeed.js';

const list = JSON.parse(readFileSync(new URL('./fixtures/catalogue/wavespeed-list.json', import.meta.url), 'utf8')).data;
const model = (id) => list.find((m) => m.model_id === id);

test('builds a Seedance image-to-video request from the model\'s own schema', () => {
  const m = model('bytedance/seedance-2.0/image-to-video');
  const input = buildInput(m, {
    prompt: 'she turns', images_list: ['https://x/a.png', 'https://x/b.png'], aspect_ratio: '9:16', resolution: '720P', duration: 6, generate_audio: false,
    seed: -1, strength: 0.6, model: 'x',
  });
  assert.deepEqual(input, {
    prompt: 'she turns', image: 'https://x/a.png', last_image: 'https://x/b.png', aspect_ratio: '9:16', resolution: '720p', duration: 6, generate_audio: false,
  });
});

test('array upload fields take all the pictures; the limit is enforced', () => {
  const m = model('google/nano-banana-2.1/edit');
  const urls = Array.from({ length: 14 }, (_, i) => `https://x/${i}.png`);
  assert.equal(buildInput(m, { prompt: 'p', images_list: urls }).images.length, 14);
  assert.throws(() => buildInput(m, { prompt: 'p', images_list: [...urls, 'https://x/15.png'] }), (e) => e.status === 400 && /Too many/.test(e.message));
});

test('missing required picture or video, a bad choice, and surplus pictures are 400s with plain words', () => {
  const edit = model('google/nano-banana-2.1/edit');
  assert.throws(() => buildInput(edit, { prompt: 'p' }), (e) => e.status === 400 && /needs a image file \(images\)/.test(e.message));
  assert.throws(() => buildInput(edit, { prompt: 'p', images_list: ['https://x/a.png'], aspect_ratio: '7:3' }), (e) => e.status === 400 && /Choose one of/.test(e.message));
  const scail = model('wavespeed-ai/scail');
  assert.throws(() => buildInput(scail, { image_url: 'https://x/a.png' }), (e) => /video file \(video\)/.test(e.message));
  assert.throws(() => buildInput(scail, { images_list: ['https://x/a.png', 'https://x/b.png'], video_url: 'https://x/v.mp4' }), (e) => /takes 1 image file; 2 were sent/.test(e.message));
  assert.throws(() => buildInput(model('bytedance/seedance-2.0/image-to-video'), { prompt: 'p', images_list: ['https://x/a.png'], duration: 99 }), (e) => /outside 4-15/.test(e.message));
});

test('SCAIL-2 motion control: picture + driving video + options', () => {
  const input = buildInput(model('wavespeed-ai/scail-2'), { prompt: 'dance', image_url: 'https://x/a.png', videos_list: ['https://x/v.mp4'], resolution: '720p', mode: 'replace' });
  assert.deepEqual(input, { image: 'https://x/a.png', video: 'https://x/v.mp4', prompt: 'dance', mode: 'replace', resolution: '720p' });
});

test('schema becomes the studio-facing params', () => {
  const p = schemaToParams(model('bytedance/seedance-2.0/image-to-video'));
  assert.deepEqual(p.aspect_ratio.values.slice(0, 2), ['16:9', '9:16']);
  assert.equal(p.duration.min, 4);
  assert.equal(p.duration.max, 15);
  assert.equal(p.images.max, 1);
  assert.deepEqual(p.end_image, {});
  assert.equal(p.prompt.required, true);
  assert.equal(schemaToParams(model('google/nano-banana-2.1/edit')).images.max, 14);
  assert.deepEqual(Object.keys(schemaToParams(model('wavespeed-ai/scail'))).sort(), ['images', 'prompt', 'resolution', 'seed', 'video'].sort());
});

function client(handler, env = { WAVESPEED_API_KEY: 'test-key-not-real' }) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const r = await handler(url, init, calls.length);
    return { ok: r.status ? r.status < 400 : true, status: r.status || 200, json: async () => r.body };
  };
  return { ws: createWavespeed({ fetch, env, now: () => 0 }), calls };
}

test('lists models with the key, keeps only generation types, caches ten minutes', async () => {
  let t = 0;
  const calls = [];
  const ws = createWavespeed({
    env: { WAVESPEED_API_KEY: 'k' }, now: () => t,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ code: 200, data: list }) }; },
  });
  const a = await ws.listModels();
  assert.ok(a.length > 0 && a.every((m) => GENERATION_TYPES.includes(m.type)));
  assert.equal(calls[0].url, 'https://api.wavespeed.ai/api/v3/models');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer k');
  t = 9 * 60 * 1000; await ws.listModels(); assert.equal(calls.length, 1);
  t = 11 * 60 * 1000; await ws.listModels(); assert.equal(calls.length, 2);
});

const PRICE_URL = 'https://api.wavespeed.ai/api/v3/model/price';
const OK_SUBMIT = { code: 200, data: { id: 'pred_1', status: 'created', urls: { get: 'https://api.wavespeed.ai/api/v3/predictions/pred_1/result' } } };
const priced = (price, extra = {}) => ({ code: 200, data: { price, discounted_price: price, currency: 'USD', ...extra } });
/** A handler that answers the price endpoint with `priceBody` and the submit with OK_SUBMIT. */
const withPrice = (priceBody, priceStatus = 200) => async (url) => (url === PRICE_URL ? { status: priceStatus, body: priceBody } : { body: OK_SUBMIT });
const EDIT_PAYLOAD = { prompt: 'hi', images_list: ['https://x/a.png'] };

test('submit prices the exact final inputs first, then posts to /api/v3/<model_id> and returns the poll url', async () => {
  const { ws, calls } = client(withPrice(priced(0.04)));
  const r = await ws.submit(model('google/nano-banana-2.1/edit'), EDIT_PAYLOAD, { maxCostUsd: 3 });
  assert.deepEqual(r, { id: 'pred_1', pollUrl: 'https://api.wavespeed.ai/api/v3/predictions/pred_1/result', price: 0.04 });
  assert.equal(calls[0].url, PRICE_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key-not-real');
  assert.deepEqual(JSON.parse(calls[0].init.body), { model_id: 'google/nano-banana-2.1/edit', inputs: { prompt: 'hi', images: ['https://x/a.png'] } });
  assert.equal(calls[1].url, 'https://api.wavespeed.ai/api/v3/google/nano-banana-2.1/edit');
  assert.equal(calls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].init.body), JSON.parse(calls[0].init.body).inputs); // the same inputs that were priced
});

test('cost cap: a price under the cap passes; the higher of price and discounted price is compared', async () => {
  const { ws, calls } = client(withPrice({ code: 200, data: { price: 2.9, discounted_price: 2.61, currency: 'USD' } }));
  const r = await ws.submit(model('google/nano-banana-2.1/edit'), EDIT_PAYLOAD, { maxCostUsd: 3 });
  assert.equal(r.price, 2.9);
  assert.equal(calls.length, 2);
});

test('cost cap: a price over the cap is refused and nothing is submitted', async () => {
  const { ws, calls } = client(withPrice({ code: 200, data: { price: 13.5, discounted_price: 12.15, currency: 'USD' } }));
  await assert.rejects(ws.submit(model('wavespeed-ai/scail'), { image_url: 'https://x/a.png', video_url: 'https://x/v.mp4' }, { maxCostUsd: 3 }), (e) => e.status === 400 && /\$13\.5 is over the \$3 cap/.test(e.message));
  assert.deepEqual(calls.map((c) => c.url), [PRICE_URL]);
});

test('cost cap: with no discounted_price the plain price is compared', async () => {
  const { ws } = client(withPrice({ code: 200, data: { price: 5, currency: 'USD' } }));
  await assert.rejects(ws.submit(model('google/nano-banana-2.1/edit'), EDIT_PAYLOAD, { maxCostUsd: 3 }), (e) => /over the \$3 cap/.test(e.message));
});

test('cost cap: a failed price call is refused, never skipped', async () => {
  const boom = client(async (url) => { if (url === PRICE_URL) throw new Error('network down'); return { body: OK_SUBMIT }; });
  await assert.rejects(boom.ws.submit(model('google/nano-banana-2.1/edit'), EDIT_PAYLOAD, { maxCostUsd: 3 }), (e) => e.status === 502 && /nothing was run/.test(e.message));
  assert.ok(boom.calls.every((c) => c.url === PRICE_URL), 'no submit after a failed price call');
  const http = client(withPrice({ code: 500, message: 'oops' }, 500));
  await assert.rejects(http.ws.submit(model('google/nano-banana-2.1/edit'), EDIT_PAYLOAD, { maxCostUsd: 3 }), (e) => e.status === 502 && /could not price/.test(e.message));
  assert.equal(http.calls.length, 1);
});

test('cost cap: code 4006 (media length unreadable), a body code that is not 200, and a missing or non-numeric price are all refused', async () => {
  for (const body of [
    { code: 4006, message: 'Could not read the duration of the provided media...' },
    { code: 400, message: 'x' },
    { code: 200, data: {} },
    { code: 200, data: { price: 'free', discounted_price: null } },
    { code: 200, data: { price: null } },
    { code: 200 },
  ]) {
    const { ws, calls } = client(withPrice(body));
    await assert.rejects(ws.submit(model('wavespeed-ai/scail-2'), { image_url: 'https://x/a.png', videos_list: ['https://x/v.mp4'] }, { maxCostUsd: 3 }), (e) => e.status === 502 && /nothing was run/.test(e.message), JSON.stringify(body));
    assert.equal(calls.length, 1, 'only the price call was made');
  }
});

test('cost cap: a missing, zero or non-numeric cap means the default of 3, never no cap', async () => {
  assert.equal(normaliseCap(undefined), 3);
  assert.equal(normaliseCap(0), 3);
  assert.equal(normaliseCap('0'), 3);
  assert.equal(normaliseCap('abc'), 3);
  assert.equal(normaliseCap(NaN), 3);
  assert.equal(normaliseCap(-1), 3);
  assert.equal(normaliseCap('7.5'), 7.5);
  for (const cap of [undefined, 0, NaN, 'abc']) {
    const { ws, calls } = client(withPrice(priced(4)));
    await assert.rejects(ws.submit(model('google/nano-banana-2.1/edit'), EDIT_PAYLOAD, { maxCostUsd: cap }), (e) => /over the \$3 cap/.test(e.message));
    assert.equal(calls.length, 1);
  }
  const { ws } = client(withPrice(priced(4)));
  await assert.rejects(ws.submit(model('google/nano-banana-2.1/edit'), EDIT_PAYLOAD), (e) => /over the \$3 cap/.test(e.message)); // no options at all
});

test('a refusal from WaveSpeed becomes a provider error without the key in it', async () => {
  const { ws } = client(async (url) => (url === PRICE_URL ? { body: priced(0.04) } : { status: 400, body: { code: 400, message: 'bad prompt' } }));
  await assert.rejects(ws.submit(model('google/nano-banana-2.1/edit'), { prompt: 'x', images_list: ['https://x/a.png'] }), (e) => e.status === 400 && /bad prompt/.test(e.message) && !/test-key-not-real/.test(e.message));
});

test('polling: processing keeps going, completed returns the files, failed reports the error', async () => {
  const states = [
    { data: { status: 'processing' } },
    { data: { status: 'completed', outputs: ['https://cdn/x.mp4'] } },
    { data: { status: 'failed', error: 'nsfw' } },
    { data: { status: 'completed', outputs: [] } },
  ];
  const { ws, calls } = client(async (url, init, n) => ({ body: states[n - 1] }));
  const task = { id: 'pred_1', pollUrl: 'https://api.wavespeed.ai/api/v3/predictions/pred_1/result' };
  assert.deepEqual(await ws.status(task), { state: 'running' });
  assert.deepEqual(await ws.status(task), { state: 'done', urls: ['https://cdn/x.mp4'] });
  assert.deepEqual(await ws.status(task), { state: 'failed', error: 'nsfw' });
  assert.equal((await ws.status(task)).state, 'failed');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key-not-real');
});

test('the key is only ever sent to WaveSpeed\'s own host', async () => {
  const { ws, calls } = client(async () => ({ body: { data: { status: 'processing' } } }));
  await ws.status({ id: 'p1', pollUrl: 'https://evil.example/steal' });
  assert.equal(calls[0].url, 'https://api.wavespeed.ai/api/v3/predictions/p1/result');
});

test('no key set: a clear 500, no network call', async () => {
  const { ws, calls } = client(async () => ({ body: {} }), {});
  await assert.rejects(ws.listModels(), /WAVESPEED_API_KEY is not set/);
  assert.equal(calls.length, 0);
});

test('a dead list call serves the last good copy', async () => {
  let ok = true;
  let t = 0;
  const ws = createWavespeed({ env: { WAVESPEED_API_KEY: 'k' }, now: () => t, fetch: async () => (ok ? { ok: true, json: async () => ({ data: list }) } : { ok: false, status: 503, json: async () => ({}) }) });
  const a = await ws.listModels();
  ok = false; t = 20 * 60 * 1000;
  assert.equal((await ws.listModels()).length, a.length);
});

test('the model list call has a 15 s timeout; the price call has its own timeout', async () => {
  const seen = [];
  const ws = createWavespeed({
    env: { WAVESPEED_API_KEY: 'k' }, now: () => 0,
    fetch: async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, json: async () => (url.endsWith('/models') ? { code: 200, data: list } : priced(0.04)) }; },
  });
  await ws.listModels();
  assert.ok(seen[0].init.signal instanceof AbortSignal, 'list call carries an abort signal');
  await ws.checkPrice(model('google/nano-banana-2.1/edit'), { prompt: 'x' }, 3);
  assert.ok(seen[1].init.signal instanceof AbortSignal, 'price call carries an abort signal');
});
