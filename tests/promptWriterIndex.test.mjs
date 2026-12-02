import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { listWriters, writePrompt, isCrossSite, resetAvailabilityCache, LOG_NAME } from '../lib/bof/prompt-writer/index.js';
import { createLedger } from '../lib/bof/prompt-writer/cost.js';
import { createAgyQueue, resetAgyState } from '../lib/bof/prompt-writer/adapters/gemini.js';

const rulebookDeps = { readFile: async (p) => readFileSync(p), cwd: process.cwd() };
const IMG = (i) => ({ index: i, mediaType: 'image/png', base64: 'QUJD', bytes: 3 });
const fakeImages = async (urls) => urls.map((_, i) => IMG(i + 1));

const STYLIST_ANSWER = `<picture_roles>face=1 product=2</picture_roles>
<recipe>ffg</recipe><colour_word>navy</colour_word><pieces>coat, base</pieces><self_check>ok</self_check><eye_checks>quilting</eye_checks>
<product_noun>navy puffer</product_noun><product_details>shape, colour, details (chevron quilting)</product_details>
<wearing>She wears it open over a navy bodysuit and navy leggings.</wearing><feet>Barefoot.</feet>
<extras>No bag, no hat, no scarf, no belt.</extras><metal>silver</metal><pose>weight on one hip</pose><logo>badge</logo>`;

async function setup(over = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pw-idx-'));
  const calls = [];
  const deps = {
    env: { ANTHROPIC_API_KEY: 'x' },
    mediaDir: dir,
    ledger: createLedger({ dailyCap: 5 }),
    loadImages: fakeImages,
    rulebookDeps,
    callClaude: async (r) => { calls.push(r); return { text: STYLIST_ANSWER, usage: { input_tokens: 4100, output_tokens: 2300 }, stop: 'ok', model: r.model }; },
    ...over,
  };
  return { dir, calls, deps };
}
const stylistReq = (o = {}) => ({ mode: 'stylist', target: 'image', writer: 'claude', model: 'claude-opus-5-5', brief: 'navy jacket', image_urls: ['https://vidlab.ai/a.png', 'https://vidlab.ai/b.png'], ...o });

test('stylist: returns prompt, notes, cost, versions; log line has no image data', async () => {
  const { dir, calls, deps } = await setup();
  const r = await writePrompt(stylistReq(), deps);
  assert.equal(r.ok, true);
  assert.equal(r.writer, 'claude');
  assert.equal(r.model, 'claude-opus-5-5');
  assert.ok(r.prompt.startsWith('Use @image_1 for her face and hair exactly (same woman). Use @image_2 for the navy puffer exactly'));
  assert.ok(r.prompt.includes('plain white phone case') && r.prompt.includes('stitching and badge exactly as @image_2'));
  assert.equal(r.notes.colour_word, 'navy');
  assert.equal(r.cost_usd, 0.0624);
  assert.equal(r.cost_note, 'list price');
  assert.deepEqual(r.usage, { input_tokens: 4100, output_tokens: 2300 });
  assert.equal(r.rulebook_version, '2026-12-01');
  assert.equal(r.fixed_blocks_version, 1);
  assert.equal(calls[0].images.length, 2);
  assert.equal(calls[0].effort, 'medium');
  assert.ok(calls[0].maxOutputTokens >= 1500 && calls[0].maxOutputTokens <= 8000);
  assert.ok(calls[0].system.includes('S1'));
  const lines = (await readFile(path.join(dir, LOG_NAME), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.cost_usd, 0.0624);
  assert.equal(row.picture_count, 2);
  assert.equal(row.brief, 'navy jacket');
  assert.ok(row.prompt.startsWith('Use @image_1'));
  assert.ok(!lines[0].includes('QUJD')); // no image data
  assert.ok(!lines[0].includes('ANTHROPIC'));
  await rm(dir, { recursive: true });
});

test('stylist shows the writer only the first two pictures but counts all', async () => {
  const { dir, calls, deps } = await setup();
  const urls = ['https://vidlab.ai/1.png', 'https://vidlab.ai/2.png', 'https://vidlab.ai/3.png'];
  const loaded = [];
  const r = await writePrompt(stylistReq({ image_urls: urls }), { ...deps, loadImages: async (u) => { loaded.push(u); return fakeImages(u); } });
  assert.equal(loaded[0].length, 2);
  assert.equal(calls[0].images.length, 2);
  assert.ok(r.warnings.includes('Pictures 3+ are not named in the prompt.'));
  await rm(dir, { recursive: true });
});

test('write mode: cleans the prompt, no notes, sends all pictures', async () => {
  const { dir, calls, deps } = await setup({
    callClaude: async (r) => { calls.push(r); return { text: '<prompt>Make the coat navy, keep everything else exactly as in @image_1.</prompt><note>Check the badge.</note>', usage: { input_tokens: 2000, output_tokens: 500 }, stop: 'ok', model: r.model }; },
  });
  const r = await writePrompt({ mode: 'write', target: 'image', writer: 'claude', model: 'claude-sonnet-5-5', brief: 'make the coat navy', image_urls: ['https://vidlab.ai/a.png'], model_name: 'Nano Banana Pro' }, deps);
  assert.equal(r.prompt, 'Make the coat navy, keep everything else exactly as in @image_1.');
  assert.equal(r.notes, null);
  assert.deepEqual(r.warnings, ['Check the badge.']);
  assert.equal(r.cost_usd, 0.009); // 2000*2 + 500*10 = 9000 / 1e6
  assert.ok(calls[0].system.includes('Nano Banana Pro'));
  await rm(dir, { recursive: true });
});

test('refusal becomes 422 and the spend is still counted; truncated 502', async () => {
  const { dir, deps } = await setup({
    callClaude: async (r) => ({ text: '', usage: { input_tokens: 100, output_tokens: 10 }, stop: 'refusal', model: r.model }),
  });
  await assert.rejects(writePrompt(stylistReq(), deps), (e) => e.code === 'refusal' && e.status === 422 && /Claude declined/.test(e.message));
  assert.ok(deps.ledger.snapshot().spent > 0);
  const trunc = { ...deps, callClaude: async (r) => ({ text: 'half', usage: { input_tokens: 1, output_tokens: 1 }, stop: 'truncated', model: r.model }) };
  await assert.rejects(writePrompt(stylistReq(), trunc), (e) => e.code === 'truncated' && e.status === 502);
  const row = (await readFile(path.join(dir, LOG_NAME), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(row.map((r) => r.code), ['refusal', 'truncated']);
  await rm(dir, { recursive: true });
});

test('bad_format returns raw text and still counts the spend', async () => {
  const { dir, deps } = await setup({
    callClaude: async (r) => ({ text: 'I could not do that, sorry <feet>x</feet>', usage: { input_tokens: 100, output_tokens: 10 }, stop: 'ok', model: r.model }),
  });
  await assert.rejects(writePrompt(stylistReq(), deps), (e) => e.code === 'bad_format' && e.status === 502 && e.extra.raw.includes('sorry'));
  assert.ok(deps.ledger.snapshot().spent > 0);
  await rm(dir, { recursive: true });
});

test('R6 failure releases the reservation; daily cap 429; per-call cap 402 makes no provider call', async () => {
  const { dir, deps } = await setup({ callClaude: async () => { throw new Error('net'); } });
  await assert.rejects(writePrompt(stylistReq(), deps));
  assert.equal(deps.ledger.snapshot().reserved, 0);
  assert.equal(deps.ledger.snapshot().spent, 0);

  let called = 0;
  const capped = { ...deps, env: { ...deps.env, BOF_PROMPT_MAX_COST_USD: '0.001' }, callClaude: async () => { called++; } };
  await assert.rejects(writePrompt(stylistReq(), capped), (e) => e.code === 'cost_cap' && e.status === 402);
  assert.equal(called, 0);

  const full = { ...deps, ledger: createLedger({ dailyCap: 0.1 }), callClaude: async () => { called++; } };
  await assert.rejects(writePrompt(stylistReq(), full), (e) => e.code === 'daily_cap' && e.status === 429);
  assert.equal(called, 0);
  await rm(dir, { recursive: true });
});

test('validation errors are bad_request', async () => {
  const { dir, deps } = await setup();
  const bad = [
    { ...stylistReq(), mode: 'chat' }, { ...stylistReq(), target: 'audio' }, { ...stylistReq(), writer: 'bing' },
    { ...stylistReq(), model: 'claude-9' }, { ...stylistReq(), brief: '', image_urls: [] },
    { ...stylistReq(), brief: 'x'.repeat(4001) }, { ...stylistReq(), target: 'video' },
    { ...stylistReq(), image_urls: Array(5).fill('https://vidlab.ai/a.png') }, { ...stylistReq(), image_urls: [1] },
  ];
  for (const b of bad) await assert.rejects(writePrompt(b, deps), (e) => e.code === 'bad_request' && e.status === 400, JSON.stringify(b).slice(0, 80));
  // write mode with a video target is fine
  const ok = await writePrompt({ mode: 'write', target: 'video', writer: 'claude', model: 'claude-opus-5-5', brief: 'a walk', image_urls: [] }, { ...deps, callClaude: async (r) => ({ text: '<prompt>p</prompt>', usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok', model: r.model }) });
  assert.equal(ok.prompt, 'p');
  await rm(dir, { recursive: true });
});

test('missing key is writer_unavailable naming the variable; Grok and Gemini are gated', async () => {
  const { dir, deps } = await setup({ env: {} });
  await assert.rejects(writePrompt(stylistReq(), deps), (e) => e.code === 'writer_unavailable' && e.status === 503 && /ANTHROPIC_API_KEY/.test(e.message));
  const g = { ...deps, env: { XAI_API_KEY: 'x' } };
  await assert.rejects(writePrompt(stylistReq({ writer: 'grok', model: 'grok-4.7' }), g), (e) => e.code === 'writer_unavailable' && /switched off/.test(e.message));
  await assert.rejects(writePrompt(stylistReq({ writer: 'gemini' }), g), (e) => e.code === 'writer_unavailable' && /switched off/.test(e.message));
  await rm(dir, { recursive: true });
});

test('pale colour word adds the R8 warning', async () => {
  const { dir, deps } = await setup({
    callClaude: async (r) => ({ text: STYLIST_ANSWER.replace('<colour_word>navy', '<colour_word>cream'), usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok', model: r.model }),
  });
  const r = await writePrompt(stylistReq(), deps);
  assert.ok(r.warnings.includes('Pale outfit: the rulebook says a warmer room; the setting is fixed to the white bedroom.'));
  await rm(dir, { recursive: true });
});

test('R10 fallback: priced and labelled from the model that answered', async () => {
  const { dir, deps } = await setup({
    callClaude: async () => ({ text: STYLIST_ANSWER, usage: { input_tokens: 1000, output_tokens: 1000 }, stop: 'ok', model: 'claude-sonnet-5-5' }),
  });
  const r = await writePrompt(stylistReq(), deps);
  assert.equal(r.model, 'claude-sonnet-5-5');
  assert.equal(r.cost_usd, 0.012); // sonnet 2/10
  assert.ok(r.warnings.some((w) => /backup model answered/.test(w)));
  await rm(dir, { recursive: true });
});

test('gemini: enabled writer returns no cost and a note; usage passes through', async () => {
  resetAgyState();
  const { dir, deps } = await setup({
    env: { BOF_GEMINI_ENABLED: '1' },
    checkAgy: async () => true,
    queue: createAgyQueue({}),
    callGemini: async (r) => ({ text: '<prompt>from gemini</prompt>', usage: { input_tokens: null, output_tokens: null }, stop: 'ok', model: r.model }),
  });
  resetAvailabilityCache();
  const r = await writePrompt({ mode: 'write', target: 'image', writer: 'gemini', brief: 'x', image_urls: [] }, deps);
  assert.equal(r.cost_usd, null);
  assert.equal(r.cost_note, 'Antigravity plan, no per-call charge');
  assert.equal(r.model, 'gemini-4-neon-medium');
  assert.equal(deps.ledger.snapshot().reserved, 0);
  await rm(dir, { recursive: true });
});

test('listWriters: availability, reasons, Grok hidden until enabled, caps', async () => {
  resetAgyState();
  resetAvailabilityCache();
  let l = await listWriters({ env: {}, checkAgy: async () => false });
  assert.deepEqual(l.writers.map((w) => [w.model, w.available]), [['claude-opus-5-5', false], ['claude-sonnet-5-5', false], ['gemini-4-neon-medium', false]]);
  assert.match(l.writers[0].reason, /ANTHROPIC_API_KEY/);
  assert.deepEqual(l.caps, { per_call_usd: 0.25, daily_usd: 5 });
  resetAvailabilityCache();
  l = await listWriters({ env: { ANTHROPIC_API_KEY: 'k', XAI_API_KEY: 'k', BOF_GROK_ENABLED: '1', BOF_GEMINI_ENABLED: '1' }, checkAgy: async () => true });
  assert.deepEqual(l.writers.map((w) => w.available), [true, true, true, true]);
  assert.equal(l.writers[0].default, true);
  assert.ok(!JSON.stringify(l).includes('"k"'));
  resetAvailabilityCache();
  l = await listWriters({ env: { BOF_GEMINI_ENABLED: '1' }, checkAgy: async () => false });
  assert.match(l.writers.at(-1).reason, /agy is not installed/);
});

test('isCrossSite: Sec-Fetch-Site rules', () => {
  const h = (v) => new Headers(v ? { 'sec-fetch-site': v } : {});
  assert.equal(isCrossSite(h('cross-site')), true);
  assert.equal(isCrossSite(h('same-site')), true);
  assert.equal(isCrossSite(h('same-origin')), false);
  assert.equal(isCrossSite(h('none')), false);
  assert.equal(isCrossSite(h(null)), false);
});

// ---------- face_picture (persona picker) ----------
const SWAPPED_ANSWER = STYLIST_ANSWER.replace('face=1 product=2', 'face=2 product=1'); // writer's own roles: must be ignored
const NO_ROLES_ANSWER = STYLIST_ANSWER.replace(/<picture_roles>.*?<\/picture_roles>\n/, '');

test('face_picture 1 with two pictures: face is @image_1, product @image_2, brief names the face, no warning', async () => {
  const { dir, calls, deps } = await setup({
    callClaude: async (r) => { calls.push(r); return { text: NO_ROLES_ANSWER, usage: { input_tokens: 10, output_tokens: 10 }, stop: 'ok', model: r.model }; },
  });
  const r = await writePrompt(stylistReq({ face_picture: 1 }), deps);
  assert.ok(r.prompt.startsWith('Use @image_1 for her face and hair exactly (same woman). Use @image_2 for the navy puffer exactly'));
  assert.deepEqual(r.warnings, []);
  assert.match(calls[0].userText, /Picture 1 is Chelsea's face/);
  assert.match(calls[0].userText, /Picture 2 is the product photo/);
  assert.match(calls[0].userText, /do not re-identify/);
  assert.equal(r.brief_version, 2);
  await rm(dir, { recursive: true });
});

test('face_picture 2 swaps the roles, and the writer\'s own roles are ignored', async () => {
  const { dir, calls, deps } = await setup();
  const r = await writePrompt(stylistReq({ face_picture: 2 }), deps); // STYLIST_ANSWER says face=1 product=2
  assert.ok(r.prompt.startsWith('Use @image_2 for her face and hair exactly (same woman). Use @image_1 for the navy puffer exactly'));
  assert.deepEqual(r.warnings, []);
  assert.match(calls[0].userText, /Picture 2 is Chelsea's face/);
  assert.match(calls[0].userText, /Picture 1 is the product photo/);
  const r2 = await writePrompt(stylistReq({ face_picture: 1 }), { ...deps, callClaude: async (q) => ({ text: SWAPPED_ANSWER, usage: { input_tokens: 10, output_tokens: 10 }, stop: 'ok', model: q.model }) });
  assert.ok(r2.prompt.startsWith('Use @image_1 for her face and hair exactly'));
  await rm(dir, { recursive: true });
});

test('face_picture with one picture: face only, product described in words, no "could not tell" warning', async () => {
  const { dir, calls, deps } = await setup();
  const r = await writePrompt(stylistReq({ face_picture: 1, image_urls: ['https://vidlab.ai/a.png'] }), deps);
  assert.ok(r.prompt.startsWith('Use @image_1 for her face and hair exactly (same woman). She wears shape, colour'));
  assert.ok(!r.warnings.some((w) => /Could not tell/.test(w)));
  assert.match(calls[0].userText, /There is no product photo/);
  await rm(dir, { recursive: true });
});

test('face_picture out of range, wrong type or in write mode is a 400 and nothing is spent', async () => {
  const { dir, deps } = await setup();
  const two = ['https://vidlab.ai/a.png', 'https://vidlab.ai/b.png'];
  const cases = [
    stylistReq({ face_picture: 0 }), stylistReq({ face_picture: 3 }), stylistReq({ face_picture: 1.5 }),
    stylistReq({ face_picture: '1' }), stylistReq({ face_picture: -1 }),
    stylistReq({ face_picture: 2, image_urls: ['https://vidlab.ai/a.png'] }),
    // 3 pictures sent, writer only sees 2: picture 3 can't be the face
    stylistReq({ face_picture: 3, image_urls: [...two, 'https://vidlab.ai/c.png'] }),
    { mode: 'write', target: 'image', brief: 'x', face_picture: 1, image_urls: ['https://vidlab.ai/a.png'] },
  ];
  for (const c of cases) {
    await assert.rejects(writePrompt(c, deps), (e) => e.code === 'bad_request' && e.status === 400, JSON.stringify(c.face_picture));
  }
  assert.equal(deps.ledger.snapshot().spent, 0);
  await rm(dir, { recursive: true });
});

test('face_picture with 3 pictures sent: face 1, product 2, third not named', async () => {
  const { dir, deps } = await setup();
  const r = await writePrompt(stylistReq({ face_picture: 1, image_urls: ['https://vidlab.ai/1.png', 'https://vidlab.ai/2.png', 'https://vidlab.ai/3.png'] }), deps);
  assert.ok(r.prompt.startsWith('Use @image_1 for her face'));
  assert.deepEqual(r.warnings, ['Pictures 3+ are not named in the prompt.']);
  await rm(dir, { recursive: true });
});

test('without face_picture the writer decides the roles as before', async () => {
  const { dir, calls, deps } = await setup();
  const r = await writePrompt(stylistReq(), deps);
  assert.match(calls[0].userText, /One may be Chelsea's face/);
  assert.ok(r.prompt.startsWith('Use @image_1 for her face'));
  await rm(dir, { recursive: true });
});
