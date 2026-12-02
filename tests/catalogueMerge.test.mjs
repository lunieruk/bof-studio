import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCatalogue } from '../lib/bof/catalogue/index.js';
import { cleanName, displayLabel, prettySlug, makerName } from '../lib/bof/catalogue/labels.js';
import { findVidlabMatch, splitModelId, wavespeedName, normaliseWavespeed } from '../lib/bof/catalogue/wavespeed.js';
import { normaliseVidlab } from '../lib/bof/catalogue/vidlab.js';
import { mergeCatalogue } from '../lib/bof/catalogue/merge.js';
import { priceText } from '../lib/bof/catalogue/shape.js';
import { GENERATION_TYPES } from '../lib/bof/wavespeed.js';

const F = new URL('./fixtures/catalogue/', import.meta.url);
const fx = (n) => JSON.parse(readFileSync(new URL(n, F), 'utf8'));
const wsGeneration = () => fx('wavespeed-list.json').data.filter((m) => GENERATION_TYPES.includes(m.type));

function make(over = {}) {
  let t = 1_000;
  return createCatalogue({
    env: { BOF_WAVESPEED_INCLUDE: "*", ...(over.env || {}) },
    fetchJson: async (u) => (u.includes('kind=image') ? fx('vidlab-image.json') : fx('vidlab-video.json')),
    wavespeed: { listModels: async () => wsGeneration() },
    hasWavespeedKey: true,
    legacyByVidlab: { 'seedance-2.0': ['seedance-2-text-to-video'] },
    kieBackups: new Set(['nano-banana-pro']),
    now: () => t,
    ...over,
  });
}

test('labels: "<real name> · <route>", never an upstream tag or a bare number', () => {
  assert.equal(displayLabel('Seedream 5.5', 'vidlab'), 'Seedream 5.5 · VidLab');
  assert.equal(displayLabel('GPT Image', 'codex'), 'GPT Image · Codex (free)');
  assert.equal(cleanName('5.5 · KIE_AI', 'ByteDance'), 'ByteDance 5.5');
  assert.equal(cleanName('Seedream 5.5 KIE_AI', 'ByteDance'), 'Seedream 5.5');
  assert.equal(cleanName('2.0', 'Kuaishou'), 'Kuaishou 2.0');
});

test('every row in the merged list has a clean label with its route', async () => {
  const { entries } = await make().getCatalogue();
  assert.ok(entries.length > 10);
  for (const e of entries) {
    assert.ok(!/KIE/i.test(e.label), e.label);
    assert.ok(!/^[\d.\s]+ ·/.test(e.label), `bare number: ${e.label}`);
    assert.ok(e.label.endsWith(` · ${e.routeLabel}`), e.label);
    assert.ok(e.maker && e.key && e.kind);
  }
});

test('names and makers are derived from the WaveSpeed model id', () => {
  assert.equal(makerName('kwaivgi'), 'Kuaishou');
  assert.equal(makerName('some-new-lab'), 'Some New Lab');
  assert.equal(prettySlug('seedream-v5.5'), 'Seedream 5.5');
  assert.equal(wavespeedName('wavespeed-ai/scail-2'), 'SCAIL-2');
  assert.equal(wavespeedName('bytedance/seedance-2.5/text-to-video'), 'Seedance 2.5 Text to Video');
  assert.equal(wavespeedName('google/nano-banana-2.1/edit'), 'Nano Banana 2.1 Edit');
  assert.deepEqual(splitModelId('bytedance/seedance-2.5/text-to-video-turbo'), { prefix: 'bytedance', family: 'seedance-2.5/text-to-video-turbo', modeSegment: null });
});

test('merge: a WaveSpeed model that is also on VidLab is shown once, under VidLab', async () => {
  const { entries } = await make().getCatalogue();
  const keys = entries.map((e) => e.key);
  assert.ok(keys.includes('vidlab:seedream-5.5'));
  assert.ok(!keys.includes('wavespeed:bytedance/seedream-v5.5'), 'duplicate WaveSpeed row must be folded in');
  const sd = entries.find((e) => e.key === 'vidlab:seedream-5.5');
  assert.deepEqual(sd.alsoOn.map((a) => a.key), ['wavespeed:bytedance/seedream-v5.5']);
  const seedance = entries.find((e) => e.key === 'vidlab:seedance-2.0');
  assert.equal(seedance.alsoOn.length, 3);
  assert.deepEqual(seedance.legacyEndpoints, ['seedance-2-text-to-video']);
});

test('merge: variants (turbo) and unknown models are never merged by mistake', async () => {
  const { entries } = await make().getCatalogue();
  const keys = entries.map((e) => e.key);
  assert.ok(keys.includes('wavespeed:bytedance/seedance-2.5/text-to-video-turbo'));
  assert.ok(keys.includes('wavespeed:kwaivgi/kling-v3.0-pro/image-to-video'));
  assert.ok(keys.includes('wavespeed:openai/gpt-image-2.6-flare/text-to-image'));
  // unique keys
  assert.equal(new Set(keys).size, keys.length);
});

test('findVidlabMatch is conservative: wrong maker, wrong kind or unsupported mode = no match', () => {
  const vl = normaliseVidlab(fx('vidlab-image.json').data.concat(fx('vidlab-video.json').data));
  const ws = (id, type) => ({ model_id: id, type });
  assert.equal(findVidlabMatch(ws('bytedance/seedream-v5.5', 'text-to-image'), vl)?.key, 'vidlab:seedream-5.5');
  assert.equal(findVidlabMatch(ws('google/seedream-v5.5', 'text-to-image'), vl), null, 'maker differs');
  assert.equal(findVidlabMatch(ws('bytedance/seedream-v5.5', 'text-to-video'), vl), null, 'kind differs');
  assert.equal(findVidlabMatch(ws('bytedance/seedance-2.0/video-edit-turbo', 'video-to-video'), vl), null, 'variant segment');
  assert.equal(findVidlabMatch(ws('bytedance/seedance-2.0/video-edit', 'video-to-video'), vl), null, 'VidLab seedance has no video input');
  assert.equal(findVidlabMatch(ws('bytedance/seedance-2.0/image-to-video', 'image-to-video'), vl)?.key, 'vidlab:seedance-2.0');
});

test('merge: for an image model one WaveSpeed model covers and that costs less, the cheaper route wins', () => {
  const vidlab = normaliseVidlab([{ id: 'pix-1', name: 'Pix One', maker: 'Acme', kind: 'image', unit: 'per_image', prices: { '*': 0.1 }, params: { prompt: {} }, featured: false, status: 'operational' }]);
  const ws = normaliseWavespeed([{ model_id: 'acme/pix-1/text-to-image', type: 'text-to-image', base_price: 0.05, description: '', api_schema: { api_schemas: [{ request_schema: { properties: { prompt: { type: 'string' } }, required: ['prompt'] } }] } }], { vidlab }).filter((r) => r.entry.key.includes('pix-1'));
  assert.equal(ws[0].hasMatch?.key, 'vidlab:pix-1', 'acme maker maps to Acme');
  const merged = mergeCatalogue({ vidlab, wavespeedRows: ws });
  const row = merged.find((e) => e.name === 'Pix One');
  assert.equal(row.route, 'wavespeed');
  assert.equal(row.label, 'Pix One · WaveSpeed');
  assert.equal(row.priceFrom, 0.05);
  assert.equal(row.alsoOn[0].key, 'vidlab:pix-1');
});

test('SCAIL and SCAIL-2 are always listed, with or without a WaveSpeed key', async () => {
  const noKey = make({ hasWavespeedKey: false, wavespeed: { listModels: async () => { throw new Error('no key'); } } });
  const r = await noKey.getCatalogue({ kind: 'video' });
  const keys = r.entries.map((e) => e.key);
  assert.ok(keys.includes('wavespeed:wavespeed-ai/scail'));
  assert.ok(keys.includes('wavespeed:wavespeed-ai/scail-2'));
  assert.ok(r.errors.some((e) => /key is not set/.test(e)));
  assert.deepEqual(r.entries.find((e) => e.key.endsWith('scail-2')).modes, ['motion']);
});

test('only image and video generation types come from WaveSpeed; the Codex row is there', async () => {
  const { entries } = await make().getCatalogue();
  assert.ok(!entries.some((e) => /text-to-speech|upscale/.test(e.key)));
  const codex = entries.find((e) => e.route === 'codex');
  assert.equal(codex.label, 'GPT Image · Codex (free)');
  assert.equal(codex.kind, 'image');
  assert.equal(codex.priceFrom, 0);
});

test('kie shows as a backup on the routes it already backs, never as its own row', async () => {
  const { entries } = await make().getCatalogue();
  assert.deepEqual(entries.find((e) => e.key === 'vidlab:nano-banana-pro').backups, ['kie']);
  assert.ok(!entries.some((e) => e.route === 'kie'));
});

test('a dead VidLab serves the last good copy, and says so', async () => {
  let t = 0;
  let down = false;
  const cat = make({
    now: () => t,
    fetchJson: async (u) => {
      if (down) throw new Error('boom');
      return u.includes('kind=image') ? fx('vidlab-image.json') : fx('vidlab-video.json');
    },
  });
  const first = await cat.getCatalogue();
  down = true;
  t += 11 * 60 * 1000; // past the 10-minute cache
  const second = await cat.getCatalogue();
  assert.equal(second.entries.length, first.entries.length);
  assert.ok(second.errors.some((e) => /last copy/.test(e)));
});

test('the answer is cached for about ten minutes', async () => {
  let calls = 0;
  let t = 0;
  const cat = make({ now: () => t, fetchJson: async (u) => { calls++; return u.includes('kind=image') ? fx('vidlab-image.json') : fx('vidlab-video.json'); } });
  await cat.getCatalogue();
  t += 9 * 60 * 1000;
  await cat.getCatalogue();
  assert.equal(calls, 2); // image + video once
  t += 2 * 60 * 1000;
  await cat.getCatalogue();
  assert.equal(calls, 4);
});

test('VidLab media paths become absolute links and prices become "from"', async () => {
  const { entries } = await make().getCatalogue({ kind: 'video' });
  const s = entries.find((e) => e.key === 'vidlab:seedance-2.0');
  assert.match(s.example.url, /^https:\/\/vidlab\.ai\//);
  assert.equal(s.example.kind, 'video');
  assert.equal(priceText(0.04), 'from $0.04');
  assert.equal(priceText(0.0192), 'from $0.019');
  assert.equal(priceText(0), 'free');
  assert.equal(priceText(null), '');
});

test('WaveSpeed video rows are priced per second, image rows per image (never "per run")', async () => {
  const { entries } = await make().getCatalogue();
  const ws = entries.filter((e) => e.route === 'wavespeed');
  assert.ok(ws.length > 3);
  for (const e of ws) assert.equal(e.priceUnit, e.kind === 'video' ? 'per second' : 'per image', e.key);
  assert.equal(priceText(0.36, 'per second'), 'from $0.36/s');
  assert.equal(priceText(0.04, 'per image'), 'from $0.04');
});

// ---------------- round 2 (2 Dec): fallbacks when VidLab's list is bad or down ----------------

test('status: a non-operational model is kept and marked; only "removed" is dropped; a legacy row is never dropped', () => {
  const item = (id, status) => ({ id, name: id, maker: 'Acme', kind: 'image', unit: 'per_image', prices: { '*': 0.1 }, params: { prompt: {} }, status });
  const rows = normaliseVidlab(
    [item('ok', 'operational'), item('slow', 'degraded'), item('maint', 'maintenance'), item('gone', 'removed'), item('old', 'removed'), item('nostatus', undefined)],
    { legacyByVidlab: { old: ['old-endpoint'] } },
  );
  assert.deepEqual(rows.map((r) => r.key), ['vidlab:ok', 'vidlab:slow', 'vidlab:maint', 'vidlab:old', 'vidlab:nostatus']);
  assert.equal(rows.find((r) => r.key === 'vidlab:slow').status, 'degraded');
  assert.equal(rows.find((r) => r.key === 'vidlab:maint').status, 'maintenance');
  assert.equal(rows.find((r) => r.key === 'vidlab:old').legacyEndpoints[0], 'old-endpoint');
  assert.equal(rows.find((r) => r.key === 'vidlab:ok').status, 'operational');
});

test('degraded: when the VidLab list has never loaded the answer says so; a later success clears it', async () => {
  let t = 0;
  let down = true;
  const cat = make({
    now: () => t,
    fetchJson: async (u) => { if (down) throw new Error('boom'); return u.includes('kind=image') ? fx('vidlab-image.json') : fx('vidlab-video.json'); },
  });
  const first = await cat.getCatalogue();
  assert.equal(first.degraded, true);
  assert.ok(first.errors.some((e) => /VidLab list unavailable/.test(e)));
  assert.ok(!first.entries.some((e) => e.route === 'vidlab'), 'no VidLab rows to show');
  down = false;
  t += 31 * 1000;
  const second = await cat.getCatalogue();
  assert.equal(second.degraded, false);
  assert.ok(second.entries.some((e) => e.route === 'vidlab'));
});

test('a failed list is retried after about 30 seconds, not ten minutes; a good one still waits ten minutes', async () => {
  let t = 0;
  let calls = 0;
  let down = true;
  const cat = make({ now: () => t, fetchJson: async (u) => { calls++; if (down) throw new Error('boom'); return u.includes('kind=image') ? fx('vidlab-image.json') : fx('vidlab-video.json'); } });
  await cat.getCatalogue();
  const afterFirst = calls;
  t += 20 * 1000; await cat.getCatalogue();
  assert.equal(calls, afterFirst, 'still inside the 30 s window: served from cache');
  t += 15 * 1000; await cat.getCatalogue();
  assert.ok(calls > afterFirst, 'after 30 s it tries again');
  down = false;
  t += 31 * 1000; await cat.getCatalogue();
  const afterGood = calls;
  t += 5 * 60 * 1000; await cat.getCatalogue();
  assert.equal(calls, afterGood, 'a good answer is kept ten minutes');
});

test('a dead VidLab with a last good copy is NOT degraded (it still has models)', async () => {
  let t = 0;
  let down = false;
  const cat = make({ now: () => t, fetchJson: async (u) => { if (down) throw new Error('boom'); return u.includes('kind=image') ? fx('vidlab-image.json') : fx('vidlab-video.json'); } });
  await cat.getCatalogue();
  down = true; t += 11 * 60 * 1000;
  assert.equal((await cat.getCatalogue()).degraded, false);
});

test('WaveSpeed list is trimmed to SCAIL + Seedream by default (Haris, 2 Dec); * lists all', async () => {
  const { normaliseWavespeed, parseWavespeedInclude } = await import('../lib/bof/catalogue/wavespeed.js');
  const schema = { api_schemas: [{ request_schema: { properties: { prompt: { type: 'string' } }, required: ['prompt'] } }] };
  const models = ['bytedance/seedream-v5.5', 'bytedance/seedance-2.5/text-to-video', 'acme/pix-1/text-to-image'].map((id) => ({ model_id: id, type: id.includes('video') ? 'text-to-video' : 'text-to-image', base_price: 0.05, description: '', api_schema: schema }));
  const keys = (inc) => normaliseWavespeed(models, { include: inc }).map((r) => r.entry.key).sort();
  const def = keys(parseWavespeedInclude(undefined));
  assert.ok(def.includes('wavespeed:bytedance/seedream-v5.5'));
  assert.ok(def.includes('wavespeed:wavespeed-ai/scail') && def.includes('wavespeed:wavespeed-ai/scail-2'));
  assert.ok(!def.some((k) => k.includes('seedance') || k.includes('pix-1')));
  assert.equal(keys(parseWavespeedInclude('*')).length, 5);
});
