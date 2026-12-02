import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { writePrompt, LOG_NAME } from '../lib/bof/prompt-writer/index.js';
import { createLedger } from '../lib/bof/prompt-writer/cost.js';
import { pictureRefs, checkPictureRefs, changedSentences, buildChangeTask } from '../lib/bof/prompt-writer/change.js';

const rulebookDeps = { readFile: async (p) => readFileSync(p), cwd: process.cwd() };
const fakeImages = async (urls) => urls.map((_, i) => ({ index: i + 1, mediaType: 'image/png', base64: 'QUJD', bytes: 3 }));

const BEFORE = 'Use @image_1 for her face and hair exactly (same woman). Use @image_2 for the cream hoodie exactly. Hood down so the white earmuffs and gold hoops read. Hair in a sleek low bun. No text, no watermark, no logos.';
const AFTER = 'Use @image_1 for her face and hair exactly (same woman). Use @image_2 for the cream hoodie exactly. Hood up, framing her face, gold hoops visible. Hair in a sleek low bun. No text, no watermark, no logos.';

async function setup(answer, over = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pw-chg-'));
  const calls = [];
  const deps = {
    env: { ANTHROPIC_API_KEY: 'x' },
    mediaDir: dir,
    ledger: createLedger({ dailyCap: 5 }),
    loadImages: fakeImages,
    rulebookDeps,
    callClaude: async (r) => { calls.push(r); return { text: answer, usage: { input_tokens: 3000, output_tokens: 400 }, stop: 'ok', model: r.model }; },
    ...over,
  };
  return { dir, calls, deps };
}
const changeReq = (o = {}) => ({
  mode: 'write', target: 'image', writer: 'claude', model: 'claude-opus-5-5', brief: 'cream hoodie, earmuffs',
  image_urls: ['https://vidlab.ai/a.png', 'https://vidlab.ai/b.png'],
  change: { prompt: BEFORE, ask: 'hood up please' }, ...o,
});

test('pictureRefs / checkPictureRefs: same sequence passes, renumbered or dropped is flagged', () => {
  assert.deepEqual(pictureRefs(BEFORE), ['@image_1', '@image_2']);
  assert.equal(checkPictureRefs(BEFORE, AFTER), null);
  assert.match(checkPictureRefs(BEFORE, AFTER.replace('@image_2', '@image_3')), /picture references/);
  assert.match(checkPictureRefs(BEFORE, AFTER.replace('Use @image_2 for the cream hoodie exactly. ', '')), /after: @image_1\)/);
  assert.equal(checkPictureRefs('no pictures', 'still none'), null);
  // recased or padded refs are flagged, not silently accepted
  assert.match(checkPictureRefs(BEFORE, AFTER.replace('@image_2', '@Image_2')), /picture references/);
  assert.match(checkPictureRefs(BEFORE, AFTER.replace('@image_2', '@image_02')), /picture references/);
});

test('strict (Stylist/Auto): swapped roles with the same numbers are flagged; loose (Write) is not', () => {
  const a = 'Use @image_2 for the jeans exactly. Use @image_3 for the top exactly. She smiles.';
  const b = 'Use @image_2 for the top exactly. Use @image_3 for the jeans exactly. She smiles.';
  assert.match(checkPictureRefs(a, b, { strict: true }), /reworded 2 lines/);
  assert.equal(checkPictureRefs(a, b), null);
  assert.equal(checkPictureRefs(a, a.replace('She smiles.', 'She laughs.'), { strict: true }), null);
});

test('changedSentences lists only new sentences and counts removed ones', () => {
  const c = changedSentences(BEFORE, AFTER);
  assert.deepEqual(c.added, ['Hood up, framing her face, gold hoops visible.']);
  assert.equal(c.removed, 1);
  assert.equal(c.more, 0);
});

test('buildChangeTask carries the first ask, the current prompt and the change; strict picture rule in Auto', () => {
  const t = buildChangeTask({ prompt: BEFORE, ask: 'hood up', brief: 'cream hoodie', target: 'image', mode: 'auto', pictureCount: 2, rulebookText: 'RULES' });
  assert.ok(t.userText.includes('What he first asked for: cream hoodie'));
  assert.ok(t.userText.includes(BEFORE));
  assert.ok(t.userText.includes('What he wants changed: hood up'));
  assert.ok(t.system.includes('written by the app'));
  assert.ok(t.system.includes('<rulebook>\nRULES'));
  const w = buildChangeTask({ prompt: BEFORE, ask: 'x', target: 'video', mode: 'write' });
  assert.ok(!w.system.includes('<rulebook>'));
  assert.ok(!w.userText.includes('first asked'));
});

test('write-mode change: returns the revised prompt, what changed, the note, and logs the ask', async () => {
  const { dir, calls, deps } = await setup(`<prompt>${AFTER}</prompt><note>Hood up; earmuffs now hidden.</note>`);
  const r = await writePrompt(changeReq(), deps);
  assert.equal(r.ok, true);
  assert.equal(r.change, true);
  assert.equal(r.prompt, AFTER);
  assert.equal(r.needs_check, false);
  assert.deepEqual(r.changed.added, ['Hood up, framing her face, gold hoops visible.']);
  assert.deepEqual(r.warnings, ['Hood up; earmuffs now hidden.']);
  assert.equal(r.pictures, undefined, 'a change never re-labels pictures');
  assert.equal(calls[0].images.length, 2);
  assert.ok(calls[0].userText.includes('hood up please'));
  const row = JSON.parse((await readFile(path.join(dir, LOG_NAME), 'utf8')).trim());
  assert.equal(row.change, 'hood up please');
  assert.equal(row.prompt, AFTER);
});

test('auto-mode change that renumbers a picture is held for a check', async () => {
  const { calls, deps } = await setup(`<prompt>${AFTER.replace('@image_2', '@image_1')}</prompt>`);
  const r = await writePrompt(changeReq({ mode: 'auto' }), deps);
  assert.equal(r.needs_check, true);
  assert.match(r.warnings[0], /picture references/);
  assert.ok(calls[0].system.includes('<rulebook>'));
});

test('stylist change sees only the first two pictures, like a stylist write', async () => {
  const { calls, deps } = await setup(`<prompt>${AFTER}</prompt>`);
  await writePrompt(changeReq({ mode: 'stylist', image_urls: ['https://vidlab.ai/a.png', 'https://vidlab.ai/b.png', 'https://vidlab.ai/c.png'] }), deps);
  assert.equal(calls[0].images.length, 2);
});

test('change: auto with no pictures is allowed (the prompt already has its references)', async () => {
  const { deps } = await setup(`<prompt>${AFTER}</prompt>`);
  const r = await writePrompt(changeReq({ mode: 'auto', image_urls: [] }), deps);
  assert.equal(r.ok, true);
});

test('change validation: empty ask, empty prompt, too long', async () => {
  const { deps } = await setup('<prompt>x</prompt>');
  await assert.rejects(writePrompt(changeReq({ change: { prompt: BEFORE, ask: '  ' } }), deps), /Say what you want changed/);
  await assert.rejects(writePrompt(changeReq({ change: { prompt: '', ask: 'hood up' } }), deps), /no prompt to change/);
  await assert.rejects(writePrompt(changeReq({ change: { prompt: BEFORE, ask: 'x'.repeat(1001) } }), deps), /too long/);
  await assert.rejects(writePrompt(changeReq({ change: 'hood up' }), deps), /not understood/);
});

test('change: an answer with no prompt is bad_format with the raw text', async () => {
  const { deps } = await setup('');
  await assert.rejects(writePrompt(changeReq(), deps), (e) => e.code === 'bad_format');
});

test('change on the subscription writer is unpriced', async () => {
  const tdir = await mkdtemp(path.join(os.tmpdir(), 'pw-chg-tok-'));
  const tokenFile = path.join(tdir, 'token');
  await writeFile(tokenFile, 'tok', { mode: 0o600 });
  const { deps } = await setup('', {
    env: { BOF_CLAUDE_SUB_ENABLED: '1', BOF_CLAUDE_OAUTH_TOKEN_FILE: tokenFile },
    claudeSubAvailabilityDeps: { binExists: () => true },
    callClaudeCode: async () => ({ text: `<prompt>${AFTER}</prompt>`, usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok' }),
  });
  const r = await writePrompt(changeReq({ writer: 'claude-sub', model: undefined }), deps);
  assert.equal(r.cost_usd, null);
  assert.match(r.cost_note, /subscription/);
});

// ---------- writer menu: free ones only (Haris, 2 Dec 2026) ----------
import { listWriters } from '../lib/bof/prompt-writer/index.js';

test('hidden writers leave the menu and are refused on the server; labels carry the cost', async () => {
  const env = { ANTHROPIC_API_KEY: 'k', BOF_PROMPT_HIDDEN_WRITERS: 'claude, grok', BOF_PROMPT_FREE_LABELS: '1', BOF_GROK_ENABLED: '1', XAI_API_KEY: 'x' };
  const { writers } = await listWriters({ env, checkAgy: async () => true });
  assert.deepEqual(writers.map((w) => [w.id, w.label, !!w.default]), [['gemini', 'Gemini · Antigravity plan (free)', true]]);
  const { deps } = await setup('<prompt>x</prompt>', { env });
  await assert.rejects(writePrompt(changeReq(), deps), /Unknown writer/);
});

test('hiding one model keeps the other; unset keeps today\'s menu', async () => {
  const { writers } = await listWriters({ env: { ANTHROPIC_API_KEY: 'k', BOF_PROMPT_HIDDEN_WRITERS: 'claude:claude-sonnet-5-5' }, checkAgy: async () => false });
  assert.deepEqual(writers.map((w) => w.model), ['claude-opus-5-5', 'gemini-4-neon-medium']);
  const base = await listWriters({ env: { ANTHROPIC_API_KEY: 'k' }, checkAgy: async () => false });
  assert.equal(base.writers.length, 3);
  assert.equal(base.writers[0].label, 'Claude Opus 5.5');
});
