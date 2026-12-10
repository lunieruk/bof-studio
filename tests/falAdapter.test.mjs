import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFal, toModel, buildFalInput, schemaToParams, parseFalInclude, outputUrls, samplePriceInput, queueUrls, DEFAULT_FAL_MODELS, FAL_QUEUE } from '../lib/bof/fal.js';
import { normaliseFal, falName, falMaker } from '../lib/bof/catalogue/fal.js';
import { mergeCatalogue } from '../lib/bof/catalogue/merge.js';
import { entryToModels } from '../packages/studio/src/catalogueAdapter.js';

// Real fal model records (metadata + openapi-3.0), saved 10 Dec 2026 from GET /v1/models?expand=openapi-3.0.
const raw = JSON.parse(readFileSync(new URL('./fixtures/catalogue/fal-models.json', import.meta.url), 'utf8')).models;
const model = (id) => toModel(raw.find((m) => m.endpoint_id === id));
const T2V = 'bytedance/seedance-2.0/fast/text-to-video';
const I2V = 'bytedance/seedance-2.0/fast/image-to-video';
const REF = 'bytedance/seedance-2.0/fast/reference-to-video';
const KLING_I2V = 'kling/v4/image-to-video';
const O3_REF = 'fal-ai/kling-video/o3/standard/reference-to-video';
const KEY = 'test-key-not-real';

test('Seedance text-to-video: numeric duration becomes fal\'s own string, "auto" never offered, 9:16 first', () => {
  const m = model(T2V);
  const props = m.api_schema.api_schemas[0].request_schema.properties;
  assert.equal(props.duration.enum.includes('auto'), false);
  assert.equal(props.duration.minimum, 4);
  assert.equal(props.duration.maximum, 15);
  assert.equal(props.aspect_ratio.enum[0], '9:16');
  assert.equal(props.aspect_ratio.enum.includes('auto'), false);
  assert.equal('end_user_id' in props, false);
  const input = buildFalInput(m, { prompt: 'a cup', duration: 4, resolution: '480p', aspect_ratio: '9:16', generate_audio: false, model: 'x', request_id: 'r' });
  assert.deepEqual(input, { prompt: 'a cup', resolution: '480p', duration: '4', aspect_ratio: '9:16', generate_audio: false });
});

test('no length chosen, or a length the model does not offer, is refused before any price call', () => {
  const m = model(T2V);
  assert.throws(() => buildFalInput(m, { prompt: 'p' }), (e) => e.status === 400 && /Choose a video length/.test(e.message));
  assert.throws(() => buildFalInput(m, { prompt: 'p', duration: 30 }), (e) => e.status === 400 && /4-15s/.test(e.message));
  assert.throws(() => buildFalInput(m, { prompt: 'p', duration: 5, aspect_ratio: 'auto' }), (e) => e.status === 400 && /Choose one of/.test(e.message));
});

test('image-to-video: first picture -> image_url, second -> end_image_url, a third is refused', () => {
  const m = model(I2V);
  const input = buildFalInput(m, { prompt: 'turns', images_list: ['https://x/a.png', 'https://x/b.png'], duration: 5, aspect_ratio: '9:16' });
  assert.equal(input.image_url, 'https://x/a.png');
  assert.equal(input.end_image_url, 'https://x/b.png');
  assert.throws(() => buildFalInput(m, { prompt: 'p', images_list: ['https://x/a.png', 'https://x/b.png', 'https://x/c.png'], duration: 5 }), (e) => e.status === 400 && /takes 2 image files; 3 were sent/.test(e.message));
  assert.throws(() => buildFalInput(m, { prompt: 'p', duration: 5 }), (e) => e.status === 400 && /needs a image file \(image_url\)/.test(e.message));
});

test('reference-to-video: pictures go to the reference list; video and sound are not offered (fal cannot price them first)', () => {
  const m = model(REF);
  const input = buildFalInput(m, { prompt: 'p', images_list: ['https://x/a.png', 'https://x/b.png'], duration: 5 });
  assert.deepEqual(input.image_urls, ['https://x/a.png', 'https://x/b.png']);
  const params = schemaToParams(m);
  assert.equal('videos' in params || 'video' in params || 'audios' in params || 'audio' in params, false);
  assert.throws(() => buildFalInput(m, { prompt: 'p', videos_list: ['https://x/v.mp4'], duration: 5 }), (e) => e.status === 400 && /takes 0 video files/.test(e.message));
});

test('Kling 4.0 image-to-video: start_image_url, integer duration 3-30, nullable fields unwrapped', () => {
  const m = model(KLING_I2V);
  const input = buildFalInput(m, { prompt: 'p', images_list: ['https://x/a.png', 'https://x/b.png'], duration: 5, resolution: '720p' });
  assert.equal(input.start_image_url, 'https://x/a.png');
  assert.equal(input.end_image_url, 'https://x/b.png');
  assert.equal(input.duration, 5);
  assert.equal('middle_image_urls' in input, false);
  const params = schemaToParams(m);
  assert.deepEqual([params.duration.min, params.duration.max], [3, 30]);
  assert.equal(params.images.required, true);
});

test('Kling O3 reference: every picture is a reference, none becomes the first or last frame', () => {
  const input = buildFalInput(model(O3_REF), { prompt: 'p', images_list: ['https://x/a.png', 'https://x/b.png'], duration: 5, aspect_ratio: '9:16' });
  assert.deepEqual(input.image_urls, ['https://x/a.png', 'https://x/b.png']);
  assert.equal('start_image_url' in input || 'end_image_url' in input, false);
});

test('Kling 4.0 takes a prompt or a multi-shot prompt; the studio only sends a prompt, so it is required', () => {
  assert.throws(() => buildFalInput(model(KLING_I2V), { images_list: ['https://x/a.png'], duration: 5 }), (e) => e.status === 400 && /prompt is required/.test(e.message));
});

test('status and result addresses: fal\'s own (main or backup host) are used, anything else is rebuilt from the request id', () => {
  const ok = { id: 'r1', modelId: 'bytedance/seedance-2.0/fast/text-to-video', statusUrl: 'https://queue.falrun.com/bytedance/seedance-2.0/requests/r1/status', responseUrl: 'https://queue.falrun.com/bytedance/seedance-2.0/requests/r1' };
  assert.deepEqual(queueUrls(ok), { statusUrl: ok.statusUrl, responseUrl: ok.responseUrl });
  assert.deepEqual(queueUrls({ ...ok, statusUrl: 'https://evil.example/s', responseUrl: undefined }), {
    statusUrl: `${FAL_QUEUE}/bytedance/seedance-2.0/requests/r1/status`, responseUrl: `${FAL_QUEUE}/bytedance/seedance-2.0/requests/r1`,
  });
  assert.throws(() => queueUrls({ id: 'r1', statusUrl: 'https://evil.example/s' }), /address is missing/);
});

test('include list: default list, env override keeps only well-formed ids', () => {
  assert.deepEqual(parseFalInclude(''), DEFAULT_FAL_MODELS);
  assert.deepEqual(parseFalInclude(' a/b , bad id, c/d/e ,../x'), ['a/b', 'c/d/e']);
  assert.equal(DEFAULT_FAL_MODELS.some((id) => /veo/.test(id)), false);
});

test('output files: video first, then lists, pictures only when there is no video; https only', () => {
  assert.deepEqual(outputUrls({ video: { url: 'https://v/a.mp4' }, last_frame: { url: 'https://v/f.png' } }), ['https://v/a.mp4']);
  assert.deepEqual(outputUrls({ videos: [{ url: 'https://v/a.mp4' }, 'https://v/b.mp4'] }), ['https://v/a.mp4', 'https://v/b.mp4']);
  assert.deepEqual(outputUrls({ images: [{ url: 'https://v/a.png' }] }), ['https://v/a.png']);
  assert.deepEqual(outputUrls({ video: { url: 'http://v/a.mp4' } }), []);
});

// ---------- the client against a fake fal ----------

function fakeFal({ estimate, submit, status, result, models = raw } = {}) {
  const calls = [];
  const fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, opts });
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (u.startsWith('https://api.fal.ai/v1/models/pricing/estimate')) {
      const body = JSON.parse(opts.body);
      if (estimate) return estimate(body);
      // Sample prices: $0.785 for any 5 s Kling run; Seedance can be priced only with a ratio.
      return json({ items: body.items.map((it, index) => (/kling/.test(it.endpoint_id) ? { index, status: 'complete', cost_subtotal: '0.785000000' }
        : it.input.aspect_ratio ? { index, status: 'complete', cost_subtotal: '0.454652800' } : { index, status: 'unavailable', cost_subtotal: null })) });
    }
    if (u.startsWith('https://api.fal.ai/v1/models')) {
      const ids = new URL(u).searchParams.getAll('endpoint_id');
      const found = models.filter((m) => ids.includes(m.endpoint_id));
      if (found.length !== ids.length) return json({ error: { type: 'not_found', message: 'Endpoint(s) not found' } }, 404);
      return json({ models: found });
    }
    if (u.startsWith(`${FAL_QUEUE}/`) && opts.method === 'POST') return submit ? submit(JSON.parse(opts.body), u) : json({ request_id: 'req-1', status_url: `${FAL_QUEUE}/bytedance/seedance-2.0/requests/req-1/status`, response_url: `${FAL_QUEUE}/bytedance/seedance-2.0/requests/req-1` });
    if (u.endsWith('/status')) return status ? status() : json({ status: 'COMPLETED' });
    if (u.startsWith(`${FAL_QUEUE}/`)) return result ? result() : json({ video: { url: 'https://v3.fal.media/files/out.mp4' }, seed: 1 });
    throw new Error(`unexpected call ${u}`);
  };
  return { fetch, calls };
}

const env = (extra = {}) => ({ FAL_KEY: KEY, BOF_FAL_INCLUDE: [T2V, I2V, REF, KLING_I2V, O3_REF, 'bytedance/gone-model/text-to-video'].join(','), ...extra });

test('listModels: unknown id in a chunk is skipped (id by id retry), schemas and sample prices attached, cached', async () => {
  const f = fakeFal();
  const fal = createFal({ env: env(), fetch: f.fetch, now: () => 1000 });
  const list = await fal.listModels();
  assert.deepEqual(list.map((m) => m.model_id), [T2V, I2V, REF, KLING_I2V, O3_REF]);
  assert.equal(list.find((m) => m.model_id === KLING_I2V).priceFrom, 0.157); // $0.785 / 5 s
  assert.equal(list.find((m) => m.model_id === T2V).priceFrom, 0.091);
  const n = f.calls.length;
  await fal.listModels();
  assert.equal(f.calls.length, n, 'second call served from cache');
  for (const c of f.calls) assert.equal(c.opts.headers.Authorization, `Key ${KEY}`);
});

test('submit: price checked with the exact body first, then queued; the price is returned', async () => {
  let priced;
  const f = fakeFal({ estimate: (body) => { priced = body; return { ok: true, status: 200, json: async () => ({ items: [{ status: 'complete', cost_subtotal: '0.454652800' }] }) }; } });
  const fal = createFal({ env: env(), fetch: f.fetch });
  const m = await fal.findModel(T2V);
  const t = await fal.submit(m, { prompt: 'a cup', duration: 4, resolution: '480p', aspect_ratio: '9:16' }, { maxCostUsd: 3 });
  assert.equal(t.id, 'req-1');
  assert.equal(t.price, 0.4546528);
  assert.equal(priced.items[0].endpoint_id, T2V);
  const sent = f.calls.find((c) => c.url === `${FAL_QUEUE}/${T2V}`);
  assert.deepEqual(JSON.parse(sent.opts.body), priced.items[0].input);
  const order = f.calls.map((c) => c.url);
  assert.ok(order.indexOf(`${FAL_QUEUE}/${T2V}`) > order.findIndex((u) => u.includes('pricing/estimate')));
});

test('nothing is queued when fal cannot price the run, the price is missing, or it is over the cap', async () => {
  const cases = [
    [{ items: [{ status: 'unavailable', cost_subtotal: null, error: { type: 'not_supported', message: 'The endpoint does not support request estimates yet.' } }] }, /cannot price this run in advance.*not support/],
    [{ items: [{ status: 'partial', cost_subtotal: '0.10' }] }, /cannot price this run in advance/],
    [{ items: [{ status: 'complete', cost_subtotal: null }] }, /no usable price/],
    [{ items: [{ status: 'complete', cost_subtotal: '3.50' }] }, /\$3\.50 is over the \$3 cap/],
    [{ items: [{ status: 'complete', cost_subtotal: '2.90' }] }, /\$2\.90 is over the \$3 cap.*10% is kept spare/],
    [{}, /cannot price/],
  ];
  for (const [body, re] of cases) {
    const f = fakeFal({ estimate: () => ({ ok: true, status: 200, json: async () => body }) });
    const fal = createFal({ env: env(), fetch: f.fetch });
    const m = await fal.findModel(T2V);
    await assert.rejects(fal.submit(m, { prompt: 'p', duration: 5 }, { maxCostUsd: 3 }), (e) => re.test(e.message));
    assert.equal(f.calls.some((c) => c.url.startsWith(`${FAL_QUEUE}/`)), false, `queued despite ${JSON.stringify(body)}`);
  }
  // A broken cap setting means $3, never "no cap".
  const f = fakeFal({ estimate: () => ({ ok: true, status: 200, json: async () => ({ items: [{ status: 'complete', cost_subtotal: '4' }] }) }) });
  const fal = createFal({ env: env(), fetch: f.fetch });
  await assert.rejects(fal.submit(await fal.findModel(T2V), { prompt: 'p', duration: 5 }, { maxCostUsd: 'abc' }), /over the \$3 cap/);
});

test('status: running, done (video link), failed with fal\'s error; never calls a non-fal host', async () => {
  const task = { id: 'req-1', statusUrl: `${FAL_QUEUE}/o/a/requests/req-1/status`, responseUrl: `${FAL_QUEUE}/o/a/requests/req-1` };
  const ok = (b, s = 200) => () => ({ ok: s < 400, status: s, json: async () => b });
  let fal = createFal({ env: env(), fetch: fakeFal({ status: ok({ status: 'IN_QUEUE', queue_position: 3 }) }).fetch });
  assert.deepEqual(await fal.status(task), { state: 'running' });
  fal = createFal({ env: env(), fetch: fakeFal().fetch });
  assert.deepEqual(await fal.status(task), { state: 'done', urls: ['https://v3.fal.media/files/out.mp4'] });
  fal = createFal({ env: env(), fetch: fakeFal({ status: ok({ status: 'COMPLETED', error: 'content policy' }) }).fetch });
  assert.deepEqual(await fal.status(task), { state: 'failed', error: 'fal: content policy' });
  fal = createFal({ env: env(), fetch: fakeFal({ result: ok({ detail: [{ msg: 'bad image' }] }, 422) }).fetch });
  assert.deepEqual(await fal.status(task), { state: 'failed', error: 'fal: bad image' });
  const f = fakeFal();
  fal = createFal({ env: env(), fetch: f.fetch });
  const out = await fal.status({ ...task, modelId: 'o/a/x', statusUrl: 'https://evil.example/status' });
  assert.equal(out.state, 'done');
  assert.ok(f.calls.every((c) => c.url.startsWith(`${FAL_QUEUE}/o/a/requests/req-1`)), 'only fal\'s queue host was called');
});

test('the key never appears in an error, and a missing key is a plain 500', async () => {
  const f = fakeFal({ submit: () => ({ ok: false, status: 401, json: async () => ({ detail: 'Invalid key' }) }) });
  const fal = createFal({ env: env(), fetch: f.fetch });
  await assert.rejects(fal.submit(await fal.findModel(T2V), { prompt: 'p', duration: 5, aspect_ratio: '9:16' }), (e) => !e.message.includes(KEY) && /fal refused/.test(e.message));
  const none = createFal({ env: {}, fetch: f.fetch });
  await assert.rejects(none.listModels(), (e) => e.status === 500 && /FAL_KEY is not set/.test(e.message));
});

test('catalogue rows: fal key, readable names, makers, per-second price only, always their own row', () => {
  const models = raw.map(toModel);
  models.find((m) => m.model_id === KLING_I2V).priceFrom = 0.157;
  const rows = normaliseFal(models);
  const row = (id) => rows.find((r) => r.key === `fal:${id}`);
  assert.equal(row(T2V).label, 'Seedance 2.0 Fast Text to Video · fal.ai');
  assert.equal(row(T2V).maker, 'ByteDance');
  assert.equal(row(T2V).priceFrom, null);
  assert.deepEqual([row(KLING_I2V).priceFrom, row(KLING_I2V).priceUnit], [0.157, 'per second']);
  assert.equal(row(KLING_I2V).maker, 'Kuaishou');
  assert.equal(falName({ model_id: O3_REF }), 'Kling O3 Standard Reference to Video');
  assert.equal(falMaker('fal-ai/kling-video/v3/pro/image-to-video'), 'Kuaishou');
  assert.deepEqual(row(REF).modes, ['ref']);
  assert.equal(row(T2V).kind, 'video');
  const vidlabRow = { key: 'vidlab:seedance-2.0', route: 'vidlab', kind: 'video', maker: 'ByteDance', modes: ['t2v'], alsoOn: [], priceFrom: 0.1 };
  const merged = mergeCatalogue({ vidlab: [vidlabRow], falRows: rows });
  assert.equal(merged.length, 1 + rows.length);
  assert.deepEqual(merged.find((e) => e.key === 'vidlab:seedance-2.0').alsoOn, []);
});

test('the studio turns a fal row into a model it can run: duration slider, 9:16 default, picture slot', () => {
  const rows = normaliseFal(raw.map(toModel));
  const [{ model: t2v }] = entryToModels(rows.find((r) => r.key === `fal:${T2V}`));
  assert.equal(t2v.endpoint, `fal:${T2V}`);
  assert.equal(t2v.inputs.aspect_ratio.default, '9:16');
  assert.deepEqual([t2v.inputs.duration.minValue, t2v.inputs.duration.maxValue, t2v.inputs.duration.default], [4, 15, 5]);
  const [{ mode, model: i2v }] = entryToModels(rows.find((r) => r.key === `fal:${I2V}`));
  assert.equal(mode, 'i2v');
  assert.ok(i2v.inputs.images_list.maxItems >= 1);
});

test('sample price run: 5 s (or the shortest allowed), lowest resolution, the model\'s own sound default, fal example picture for a required image', () => {
  assert.deepEqual(samplePriceInput(model(T2V)), { input: { prompt: 'price check', duration: '5', resolution: '480p', aspect_ratio: '9:16', generate_audio: true }, seconds: 5 });
  assert.equal(samplePriceInput(model(O3_REF)).input.generate_audio, false);
  const k = samplePriceInput(model(KLING_I2V));
  assert.equal(k.input.resolution, '720p');
  assert.match(k.input.start_image_url, /^https:\/\/storage\.googleapis\.com\/falserverless\//);
  assert.equal(DEFAULT_FAL_MODELS.includes('bytedance/seedance-2.5/image-to-video'), false);
});

test('studio controls follow the model: Kling O3 sound starts off, Seedance on; start+end frame models take 2 pictures', () => {
  const rows = normaliseFal(raw.map(toModel));
  const ui = (id) => entryToModels(rows.find((r) => r.key === `fal:${id}`))[0].model.inputs;
  assert.equal(ui(O3_REF).generate_audio.default, false);
  assert.equal(ui(T2V).generate_audio.default, true);
  assert.equal(ui(I2V).images_list.maxItems, 2);
  assert.equal(ui(KLING_I2V).images_list.maxItems, 2);
});
