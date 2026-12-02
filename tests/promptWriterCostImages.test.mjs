import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPrices, perCallCapUsd, dailyCapUsd, estimateInputTokens, maxOutputTokensFor, costUsd, createLedger,
} from '../lib/bof/prompt-writer/cost.js';
import { loadImages, isAllowedUrl, sniffType, MAX_PASSTHROUGH_BYTES } from '../lib/bof/prompt-writer/images.js';

// ---------- cost ----------
test('prices, caps and env overrides', () => {
  const p = getPrices({});
  assert.deepEqual(p['claude-opus-5-5'], { in: 4, out: 20 });
  assert.deepEqual(p['claude-sonnet-5-5'], { in: 2, out: 10 });
  assert.deepEqual(getPrices({ BOF_PROMPT_PRICES_JSON: '{"grok-4.7":{"in":3,"out":9}}' })['grok-4.7'], { in: 3, out: 9 });
  assert.deepEqual(getPrices({ BOF_PROMPT_PRICES_JSON: 'not json' })['grok-4.7'], { in: 2, out: 6 });
  assert.equal(perCallCapUsd({}), 0.25);
  assert.equal(perCallCapUsd({ BOF_PROMPT_MAX_COST_USD: '0.001' }), 0.001);
  assert.equal(dailyCapUsd({}), 5);
  assert.equal(dailyCapUsd({ BOF_PROMPT_DAILY_CAP_USD: '1.5' }), 1.5);
});

test('input estimate and output budget arithmetic', () => {
  assert.equal(estimateInputTokens(3500, 0), 1000);
  assert.equal(estimateInputTokens(3500, 2), 6000);
  const prices = getPrices({});
  // 10k input on Opus = $0.04; room (0.25-0.04)/20e-6 = 10500 -> capped at 8000
  assert.equal(maxOutputTokensFor({ model: 'claude-opus-5-5', inputTokens: 10000, capUsd: 0.25, prices }), 8000);
  // tight cap: 0.08 - 0.04 = 0.04 / 20e-6 = 2000
  assert.equal(maxOutputTokensFor({ model: 'claude-opus-5-5', inputTokens: 10000, capUsd: 0.08, prices }), 2000);
  // unknown price (gemini): no cap
  assert.equal(maxOutputTokensFor({ model: 'gemini-x', inputTokens: 1e9, capUsd: 0.001, prices }), 8000);
});

test('402 path: input alone over the cap, or too little room', () => {
  const prices = getPrices({});
  assert.throws(() => maxOutputTokensFor({ model: 'claude-opus-5-5', inputTokens: 100000, capUsd: 0.25, prices }),
    (e) => e.code === 'cost_cap' && e.status === 402);
  assert.throws(() => maxOutputTokensFor({ model: 'claude-opus-5-5', inputTokens: 10000, capUsd: 0.06, prices }),
    (e) => e.code === 'cost_cap' && e.status === 402); // room = 1000 tokens < 1500
  assert.throws(() => maxOutputTokensFor({ model: 'claude-opus-5-5', inputTokens: 100, capUsd: 0.001, prices }),
    (e) => e.code === 'cost_cap');
});

test('costUsd, null price gives null', () => {
  const prices = getPrices({});
  assert.equal(costUsd({ model: 'claude-opus-5-5', usage: { input_tokens: 4100, output_tokens: 2300 }, prices }), 0.0624);
  assert.equal(costUsd({ model: 'gemini-4-neon-medium', usage: null, prices }), null);
  assert.equal(costUsd({ model: 'mystery', usage: { input_tokens: 1, output_tokens: 1 }, prices }), null);
});

test('daily ledger: reserve, settle, release, seed, rollover', () => {
  let t = Date.parse('2026-12-01T10:00:00Z');
  const l = createLedger({ now: () => t, dailyCap: 1 });
  l.seed([
    { time: '2026-12-01T01:00:00Z', cost_usd: 0.4 },
    { time: '2026-11-30T23:00:00Z', cost_usd: 9 },
    { time: '2026-12-01T02:00:00Z', cost_usd: null },
  ]);
  assert.equal(l.snapshot().spent, 0.4);
  const a = l.reserve(0.25);
  const b = l.reserve(0.25);
  assert.throws(() => l.reserve(0.25), (e) => e.code === 'daily_cap' && e.status === 429); // 0.4+0.5+0.25 > 1
  l.release(b);
  l.settle(a, 0.05);
  assert.ok(Math.abs(l.snapshot().spent - 0.45) < 1e-9);
  assert.equal(l.snapshot().reserved, 0);
  l.reserve(0.25);
  t = Date.parse('2026-12-02T00:00:01Z');
  assert.equal(l.snapshot().spent, 0);
});

// ---------- images ----------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(20)]);

const resp = (buf, { ok = true, type = 'image/png' } = {}) => ({
  ok,
  headers: { get: (k) => (k.toLowerCase() === 'content-type' ? type : null) },
  arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
});
const noSharp = async () => null;

test('valid vidlab link is fetched with redirect:error and a signal', async () => {
  let seen;
  const fetch = async (url, opts) => { seen = { url, opts }; return resp(PNG); };
  const imgs = await loadImages(['https://vidlab.ai/files/a.png'], { fetch, loadSharp: noSharp, env: {} });
  assert.equal(seen.opts.redirect, 'error');
  assert.ok(seen.opts.signal);
  assert.deepEqual(imgs.map((i) => [i.index, i.mediaType]), [[1, 'image/png']]);
  assert.equal(imgs[0].base64, PNG.toString('base64'));
  const subdomain = await loadImages(['https://cdn.vidlab.ai/x.jpg', 'https://vidlab.ai/y.webp'], {
    fetch: async (u) => resp(u.endsWith('webp') ? WEBP : JPG, { type: 'image/jpeg' }), loadSharp: noSharp, env: {},
  });
  assert.deepEqual(subdomain.map((i) => i.mediaType), ['image/jpeg', 'image/webp']);
});

test('R12 SSRF: lookalike hosts, credentials, http, paths, ports rejected; env hosts allowed', () => {
  const bad = ['https://vidlab.ai.evil.com/a.png', 'https://evilvidlab.ai/a.png', 'https://vidlab.ai@evil.com/a.png',
    'http://vidlab.ai/a.png', 'https://user:pw@vidlab.ai/a.png', 'https://vidlab.ai:8443/a.png', '/api/media/bof-x.png',
    '../etc/passwd', 'file:///etc/passwd', 'https://127.0.0.1/a.png', 'not a url', 'https://evil.com/?u=https://vidlab.ai/a.png'];
  for (const u of bad) assert.equal(isAllowedUrl(u, {}), false, u);
  assert.equal(isAllowedUrl('https://files.example.org/a.png', { BOF_PROMPT_IMAGE_HOSTS: 'example.org' }), true);
  assert.equal(isAllowedUrl('https://evilexample.org/a.png', { BOF_PROMPT_IMAGE_HOSTS: 'example.org' }), false);
});

test('rejections never reach fetch and say which picture', async () => {
  let calls = 0;
  const fetch = async () => { calls++; return resp(PNG); };
  await assert.rejects(loadImages(['https://vidlab.ai/a.png', 'https://evil.com/b.png'], { fetch, loadSharp: noSharp, env: {} }),
    (e) => e.code === 'image_unreadable' && e.status === 400 && e.message === 'Could not read picture 2. Remove it and attach it again.');
  assert.equal(calls, 1);
});

test('non-image type, bad magic bytes, http errors, redirects and timeouts are image_unreadable', async () => {
  const cases = [
    async () => resp(PNG, { type: 'text/html' }),
    async () => resp(Buffer.from('<html>'), { type: 'image/png' }),
    async () => resp(PNG, { ok: false }),
    async () => { throw new TypeError('redirect mode is set to error'); },
    async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); },
  ];
  for (const fetch of cases) {
    await assert.rejects(loadImages(['https://vidlab.ai/a.png'], { fetch, loadSharp: noSharp, env: {} }), (e) => e.code === 'image_unreadable');
  }
});

test('oversize: >12 MB download refused; >3.5 MB passthrough refused without sharp', async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_PASSTHROUGH_BYTES + 10)]);
  await assert.rejects(loadImages(['https://vidlab.ai/a.png'], { fetch: async () => resp(big), loadSharp: noSharp, env: {} }),
    (e) => e.code === 'image_unreadable' && /max 3.5 MB/.test(e.message));
  const huge = { ...resp(PNG), headers: { get: (k) => (k === 'content-length' ? String(13 * 1024 * 1024) : 'image/png') } };
  await assert.rejects(loadImages(['https://vidlab.ai/a.png'], { fetch: async () => huge, loadSharp: noSharp, env: {} }),
    (e) => e.code === 'image_unreadable');
  const streamed = {
    ok: true,
    headers: { get: () => 'image/png' },
    body: { getReader: () => { let n = 0; return { read: async () => (n++ < 14 ? { done: false, value: new Uint8Array(1024 * 1024) } : { done: true }), cancel: async () => {} }; } },
  };
  await assert.rejects(loadImages(['https://vidlab.ai/a.png'], { fetch: async () => streamed, loadSharp: noSharp, env: {} }),
    (e) => e.code === 'image_unreadable');
});

test('with sharp present, pictures are shrunk to jpeg and big ones pass', async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_PASSTHROUGH_BYTES + 10)]);
  const calls = [];
  const fakeSharp = (buf) => {
    const chain = {
      rotate() { return chain; },
      resize(o) { calls.push(o); return chain; },
      jpeg() { return chain; },
      toBuffer: async () => Buffer.from('SMALLJPEG'),
    };
    return chain;
  };
  const imgs = await loadImages(['https://vidlab.ai/a.png'], { fetch: async () => resp(big), loadSharp: async () => fakeSharp, env: {} });
  assert.equal(imgs[0].mediaType, 'image/jpeg');
  assert.equal(imgs[0].base64, Buffer.from('SMALLJPEG').toString('base64'));
  assert.equal(calls[0].width, 1568);
});

test('more than 4 pictures is a bad_request; empty list gives none', async () => {
  const urls = Array(5).fill('https://vidlab.ai/a.png');
  await assert.rejects(loadImages(urls, { fetch: async () => resp(PNG), loadSharp: noSharp, env: {} }), (e) => e.code === 'bad_request');
  assert.deepEqual(await loadImages([], { env: {} }), []);
  assert.equal(sniffType(Buffer.from('GIF89a')), null);
});

// ---------- Auto: up to 8 pictures ----------
test('loadImages: deps.max lets Auto load 8 (indexed 1-8) and still refuses 9', async () => {
  const urls = Array.from({ length: 8 }, (_, i) => `https://vidlab.ai/${i}.png`);
  const imgs = await loadImages(urls, { fetch: async () => resp(PNG), loadSharp: noSharp, env: {}, max: 8 });
  assert.deepEqual(imgs.map((i) => i.index), [1, 2, 3, 4, 5, 6, 7, 8]);
  await assert.rejects(loadImages([...urls, 'https://vidlab.ai/9.png'], { fetch: async () => resp(PNG), loadSharp: noSharp, env: {}, max: 8 }),
    (e) => e.code === 'bad_request' && /At most 8/.test(e.message));
});

test('8 pictures plus the rulebook-sized Auto brief fit under the default Opus per-call cap', () => {
  const inputTokens = estimateInputTokens(16000, 8); // ~10 KB rulebook + ~6 KB Auto brief
  const out = maxOutputTokensFor({ model: 'claude-opus-5-5', inputTokens, capUsd: perCallCapUsd({}), prices: getPrices({}) });
  assert.ok(out >= 1500 && out <= 8000, String(out));
});
