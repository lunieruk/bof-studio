// The Claude subscription writer (claude-sub): the real `claude` CLI on Haris's Max login.
// Spawn and the token file are faked: the real binary is never run here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  callClaudeCode, claudeSubArgs, claudeSubEnv, claudeSubUnavailableReason, createSubQueue,
  resetClaudeCodeState, claudeSubSignedOut, CLAUDE_CODE_KILL_MS,
} from '../lib/bof/prompt-writer/adapters/claudeCode.js';
import { listWriters, writePrompt, resetAvailabilityCache, LOG_NAME } from '../lib/bof/prompt-writer/index.js';
import { createLedger } from '../lib/bof/prompt-writer/cost.js';
import { resetAgyState, createAgyQueue } from '../lib/bof/prompt-writer/adapters/gemini.js';
import { pickWriter, writerKey } from '../packages/studio/src/promptWriter.js';

const TOKEN = 'fake-subscription-token-for-tests-0001';
const req = (extra = {}) => ({
  model: 'claude-opus-5-5', system: 'SYS TEXT', userText: 'USER TEXT',
  images: [
    { index: 1, mediaType: 'image/jpeg', base64: Buffer.from('JPG1').toString('base64') },
    { index: 3, mediaType: 'image/png', base64: Buffer.from('PNG3').toString('base64') },
  ],
  ...extra,
});
const ok = (result = '<prompt>hello</prompt>') => JSON.stringify({
  type: 'result', is_error: false, result, num_turns: 3, total_cost_usd: 0.41,
  usage: { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 50, output_tokens: 300 },
});

function makeSpawn({ stdout = ok(), stderr = '', code = 0, hang = false, onSpawn } = {}) {
  const log = { calls: [] };
  const spawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 5151;
    child.kill = () => {};
    log.calls.push({ bin, args, opts });
    Promise.resolve(onSpawn?.(opts.cwd, args)).then(() => {
      if (hang) return;
      setImmediate(() => {
        if (stdout) child.stdout.emit('data', stdout);
        if (stderr) child.stderr.emit('data', stderr);
        child.emit('close', code);
      });
    });
    return child;
  };
  return { spawn, log };
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pw-cc-'));
  const tmp = path.join(root, 'tmp');
  const tokenFile = path.join(root, 'token');
  await writeFile(tokenFile, `  ${TOKEN}\n`);
  await mkdir(tmp);
  const env = {
    BOF_CLAUDE_BIN: '/opt/claude', BOF_CLAUDE_OAUTH_TOKEN_FILE: tokenFile, PATH: '/usr/bin', HOME: '/h', LANG: 'en_GB.UTF-8',
    ANTHROPIC_API_KEY: 'paid-key', ANTHROPIC_BASE_URL: 'https://elsewhere', XAI_API_KEY: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'parent-token',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDECODE: '1', GITHUB_TOKEN: 'g', DB_PASSWORD: 'p',
  };
  return { root, tmp, tokenFile, env };
}

// ---------- adapter ----------
test('claude-sub: folder, args, scrubbed env with the token only as CLAUDE_CODE_OAUTH_TOKEN', async () => {
  resetClaudeCodeState();
  const f = await fixture();
  let seen;
  let task;
  const { spawn, log } = makeSpawn({
    onSpawn: async (cwd) => { seen = (await readdir(cwd)).sort(); task = await readFile(path.join(cwd, 'TASK.md'), 'utf8'); },
  });
  const r = await callClaudeCode(req(), { spawn, tmpdir: f.tmp, env: f.env });
  assert.deepEqual(r, { text: '<prompt>hello</prompt>', usage: { input_tokens: 2150, output_tokens: 300 }, stop: 'ok', model: 'claude-opus-5-5' });
  assert.deepEqual(seen, ['TASK.md', 'picture-1.jpg', 'picture-3.png']); // each picture keeps its own number
  assert.ok(task.includes('SYS TEXT') && task.includes('USER TEXT') && task.includes('picture-1.jpg, picture-3.png'));
  const { bin, args, opts } = log.calls[0];
  assert.equal(bin, '/opt/claude');
  assert.deepEqual(args, claudeSubArgs('claude-opus-5-5'));
  assert.equal(args[0], '-p');
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.ok(args.includes('--restricted'), 'Read is confined to the folder');
  assert.ok(!args.includes('--allowedTools'), 'no broad Read allow rule');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read');
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'));
  assert.ok(!args.some((a) => /dangerously|bypassPermissions|--bare/.test(a)));
  assert.ok(!args.some((a) => a.includes(TOKEN)));
  assert.equal(opts.shell, false);
  assert.equal(opts.detached, true);
  assert.equal(opts.stdio[0], 'ignore'); // stdin closed: no 3 s wait
  assert.ok(opts.cwd.startsWith(f.tmp));
  const e = opts.env;
  assert.equal(e.CLAUDE_CODE_OAUTH_TOKEN, TOKEN); // trimmed, from the file, not the parent's
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'XAI_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDECODE', 'GITHUB_TOKEN', 'DB_PASSWORD', 'BOF_CLAUDE_OAUTH_TOKEN_FILE']) {
    assert.ok(!(k in e), k);
  }
  assert.equal(e.PATH, '/usr/bin');
  assert.equal(e.HOME, '/h');
  assert.equal(e.LANG, 'en_GB.UTF-8');
  assert.deepEqual(Object.entries(e).filter(([, v]) => v === TOKEN).map(([k]) => k), ['CLAUDE_CODE_OAUTH_TOKEN']);
  assert.deepEqual(await readdir(f.tmp), []); // folder removed
  await rm(f.root, { recursive: true });
});

test('claudeSubEnv never lets ANTHROPIC_API_KEY through', () => {
  const e = claudeSubEnv({ ANTHROPIC_API_KEY: 'k', anthropic_api_key: 'k2', PATH: '/b' }, 't');
  assert.deepEqual(e, { PATH: '/b', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_OAUTH_TOKEN: 't' });
});

test('claude-sub: timeout kills the whole process group and cleans up', async () => {
  resetClaudeCodeState();
  const f = await fixture();
  const kills = [];
  const { spawn } = makeSpawn({ hang: true });
  await assert.rejects(
    callClaudeCode(req(), { spawn, tmpdir: f.tmp, env: f.env, killMs: 20, kill: (pid, sig) => kills.push([pid, sig]) }),
    (e) => e.code === 'timeout' && e.status === 504
  );
  assert.deepEqual(kills, [[-5151, 'SIGKILL']]);
  assert.deepEqual(await readdir(f.tmp), []);
  assert.ok(CLAUDE_CODE_KILL_MS >= 150000 && CLAUDE_CODE_KILL_MS < 180000);
  await rm(f.root, { recursive: true });
});

test('claude-sub: a 401 marks it unavailable until restart; the token never shows', async () => {
  resetClaudeCodeState();
  const f = await fixture();
  let spawned = 0;
  const stdout = JSON.stringify({ type: 'result', is_error: true, result: `Failed to authenticate. API Error: 401 {"error":"bad token ${TOKEN}"}` });
  const { spawn } = makeSpawn({ stdout, code: 1, onSpawn: () => { spawned++; } });
  let caught;
  await assert.rejects(callClaudeCode(req(), { spawn, tmpdir: f.tmp, env: f.env }), (e) => { caught = e; return true; });
  assert.equal(caught.code, 'writer_unavailable');
  assert.equal(caught.status, 503);
  assert.match(caught.message, /subscription login on this server has expired or been revoked/);
  assert.ok(!JSON.stringify({ m: caught.message, x: caught.extra }).includes(TOKEN));
  assert.equal(claudeSubSignedOut(), true);
  await assert.rejects(callClaudeCode(req(), { spawn, tmpdir: f.tmp, env: f.env }), (e) => e.code === 'writer_unavailable');
  assert.equal(spawned, 1);
  assert.match(await claudeSubUnavailableReason(f.env, { binExists: () => true }), /expired or been revoked/);
  resetClaudeCodeState();
  await rm(f.root, { recursive: true });
});

test('claude-sub: is_error, bad json, empty result and a token echo are provider errors without the token', async () => {
  const f = await fixture();
  const cases = [
    { stdout: JSON.stringify({ is_error: true, result: 'Overloaded' }), code: 1 },
    { stdout: 'not json', code: 0 },
    { stdout: ok('   '), code: 0 },
    { stdout: ok(`here it is ${TOKEN}`), code: 0 },
  ];
  for (const c of cases) {
    resetClaudeCodeState();
    const { spawn } = makeSpawn(c);
    await assert.rejects(callClaudeCode(req(), { spawn, tmpdir: f.tmp, env: f.env }), (e) => e.code === 'provider_error' && !e.message.includes(TOKEN));
    assert.equal(claudeSubSignedOut(), false);
  }
  // a good answer that mentions login words is not a sign-out
  resetClaudeCodeState();
  const { spawn } = makeSpawn({ stdout: ok('<prompt>a 401 sign, failed to authenticate poster</prompt>') });
  const r = await callClaudeCode(req(), { spawn, tmpdir: f.tmp, env: f.env });
  assert.match(r.text, /401 sign/);
  assert.equal(claudeSubSignedOut(), false);
  await rm(f.root, { recursive: true });
});

test('claude-sub: missing binary and missing token are writer_unavailable', async () => {
  resetClaudeCodeState();
  const f = await fixture();
  const spawn = () => {
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 1;
    setImmediate(() => c.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
    return c;
  };
  await assert.rejects(callClaudeCode(req(), { spawn, tmpdir: f.tmp, env: f.env }), (e) => e.code === 'writer_unavailable');
  let spawned = 0;
  await assert.rejects(
    callClaudeCode(req(), { spawn: () => { spawned++; }, tmpdir: f.tmp, env: { ...f.env, BOF_CLAUDE_OAUTH_TOKEN_FILE: path.join(f.root, 'nope') } }),
    (e) => e.code === 'writer_unavailable' && /token file/.test(e.message)
  );
  assert.equal(spawned, 0);
  assert.deepEqual(await readdir(f.tmp), []);
  await rm(f.root, { recursive: true });
});

test('claude-sub queue: one running + one queued, the third is busy (429)', async () => {
  const q = createSubQueue();
  let release;
  const first = q.run(() => new Promise((r) => { release = r; }));
  const second = q.run(async () => 'two');
  await assert.rejects(q.run(async () => 'three'), (e) => e.code === 'busy' && e.status === 429 && /Claude/.test(e.message));
  await new Promise((r) => setImmediate(r));
  release('one');
  assert.equal(await first, 'one');
  assert.equal(await second, 'two');
});

test('claudeSubUnavailableReason: unset, empty and missing token file, missing binary', async () => {
  resetClaudeCodeState();
  const f = await fixture();
  const yes = { binExists: () => true };
  assert.equal(await claudeSubUnavailableReason(f.env, yes), null);
  assert.match(await claudeSubUnavailableReason({ ...f.env, BOF_CLAUDE_OAUTH_TOKEN_FILE: '' }, yes), /BOF_CLAUDE_OAUTH_TOKEN_FILE is not set/);
  const empty = path.join(f.root, 'empty');
  await writeFile(empty, ' \n');
  assert.match(await claudeSubUnavailableReason({ ...f.env, BOF_CLAUDE_OAUTH_TOKEN_FILE: empty }, yes), /missing or empty/);
  assert.match(await claudeSubUnavailableReason({ ...f.env, BOF_CLAUDE_OAUTH_TOKEN_FILE: path.join(f.root, 'nope') }, yes), /missing or empty/);
  const noBin = await claudeSubUnavailableReason(f.env, { binExists: () => false });
  assert.match(noBin, /not installed/);
  assert.ok(!noBin.includes(TOKEN));
  await rm(f.root, { recursive: true });
});

// ---------- index ----------
const rulebookDeps = { readFile: async (p) => readFileSync(p), cwd: process.cwd() };
const IMG = (i) => ({ index: i, mediaType: 'image/png', base64: 'QUJD', bytes: 3 });
const AUTO_ANSWER = `<pictures>
1: face
2: product | top | white ribbed crop top | fitted | logo=none
</pictures>
<recipe>r</recipe><colour_word>blue</colour_word><pieces>p</pieces><self_check>s</self_check><eye_checks>e</eye_checks>
<wearing>She wears the white ribbed crop top tucked into blue jeans</wearing>
<feet>On her feet white trainers</feet><extras>No bag.</extras>
<metal>gold</metal><pose>weight on one hip</pose><setting>default</setting><conflicts>none</conflicts>`;
const vl = (n) => Array.from({ length: n }, (_, i) => `https://x.vidlab.ai/p${i + 1}.png`);

async function indexSetup(envOver = {}) {
  const f = await fixture();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pw-cc-idx-'));
  const calls = [];
  const deps = {
    env: { ANTHROPIC_API_KEY: 'x', BOF_CLAUDE_SUB_ENABLED: '1', BOF_CLAUDE_OAUTH_TOKEN_FILE: f.tokenFile, ...envOver },
    mediaDir: dir,
    ledger: createLedger({ dailyCap: 5 }),
    loadImages: async (urls) => urls.map((_, i) => IMG(i + 1)),
    rulebookDeps,
    claudeSubAvailabilityDeps: { binExists: () => true },
    callClaudeCode: async (r) => { calls.push(r); return { text: '<prompt>sub prompt</prompt>', usage: { input_tokens: 5000, output_tokens: 900 }, stop: 'ok', model: r.model }; },
    callClaude: async () => { throw new Error('the API adapter must not be called'); },
  };
  return { f, dir, deps, calls };
}

test('catalogue: claude-sub hidden unless BOF_CLAUDE_SUB_ENABLED=1; claude/gemini lists unchanged', async () => {
  resetAgyState();
  resetClaudeCodeState();
  resetAvailabilityCache();
  const base = await listWriters({ env: { ANTHROPIC_API_KEY: 'k' }, checkAgy: async () => false });
  assert.deepEqual(base.writers.map((w) => [w.id, w.model, !!w.default]), [
    ['claude', 'claude-opus-5-5', true], ['claude', 'claude-sonnet-5-5', false], ['gemini', 'gemini-4-neon-medium', false],
  ]);
  const { f, dir } = await indexSetup();
  resetAvailabilityCache();
  const on = await listWriters({ env: { ANTHROPIC_API_KEY: 'k', BOF_CLAUDE_SUB_ENABLED: '1', BOF_CLAUDE_OAUTH_TOKEN_FILE: f.tokenFile }, checkAgy: async () => false, claudeSubAvailabilityDeps: { binExists: () => true } });
  const sub = on.writers.find((w) => w.id === 'claude-sub');
  assert.deepEqual(sub, { id: 'claude-sub', model: 'claude-opus-5-5', label: 'Claude Opus 5.5 (your subscription)', available: true });
  assert.equal(on.writers.find((w) => w.default).id, 'claude');
  // no token file: listed, greyed out with a reason
  resetAvailabilityCache();
  const off = await listWriters({ env: { BOF_CLAUDE_SUB_ENABLED: '1' }, checkAgy: async () => false });
  const s2 = off.writers.find((w) => w.id === 'claude-sub');
  assert.equal(s2.available, false);
  assert.match(s2.reason, /BOF_CLAUDE_OAUTH_TOKEN_FILE/);
  await rm(dir, { recursive: true });
  await rm(f.root, { recursive: true });
});

test('BOF_PROMPT_DEFAULT_WRITER makes claude-sub the default; unknown value keeps Claude Opus', async () => {
  const { f, dir, deps, calls } = await indexSetup({ BOF_PROMPT_DEFAULT_WRITER: 'claude-sub' });
  resetAvailabilityCache();
  const l = await listWriters(deps);
  assert.deepEqual(l.writers.filter((w) => w.default).map((w) => w.id), ['claude-sub']);
  // a request with no writer goes to the default
  const r = await writePrompt({ mode: 'write', target: 'image', brief: 'x', image_urls: [] }, deps);
  assert.equal(r.writer, 'claude-sub');
  assert.equal(calls.length, 1);
  const other = await listWriters({ ...deps, env: { ...deps.env, BOF_PROMPT_DEFAULT_WRITER: 'nonsense' } });
  assert.deepEqual(other.writers.filter((w) => w.default).map((w) => [w.id, w.model]), [['claude', 'claude-opus-5-5']]);
  await rm(dir, { recursive: true });
  await rm(f.root, { recursive: true });
});

test('claude-sub write: not priced, no ledger reservation even under a tiny cap, plan note, no API adapter', async () => {
  const { f, dir, deps, calls } = await indexSetup({ BOF_PROMPT_MAX_COST_USD: '0.0001' });
  deps.ledger = createLedger({ dailyCap: 0.0001 });
  let reserved = 0;
  const realReserve = deps.ledger.reserve.bind(deps.ledger);
  deps.ledger.reserve = (x) => { reserved++; return realReserve(x); };
  const r = await writePrompt({ mode: 'write', target: 'video', writer: 'claude-sub', brief: 'a walk', image_urls: vl(2) }, deps);
  assert.equal(r.prompt, 'sub prompt');
  assert.equal(r.writer, 'claude-sub');
  assert.equal(r.model, 'claude-opus-5-5');
  assert.equal(r.cost_usd, null);
  assert.equal(r.cost_note, 'Claude Max subscription, no per-call charge');
  assert.equal(reserved, 0);
  assert.equal(deps.ledger.snapshot().reserved, 0);
  assert.ok(!r.warnings.some((w) => /backup model/.test(w)));
  assert.equal(calls[0].model, 'claude-opus-5-5');
  // the log line carries writer/model but never the token
  const logText = await readFile(path.join(dir, LOG_NAME), 'utf8');
  assert.match(logText, /"writer":"claude-sub"/);
  assert.match(logText, /"cost_usd":null/);
  assert.ok(!logText.includes(TOKEN));
  await rm(dir, { recursive: true });
  await rm(f.root, { recursive: true });
});

test('claude-sub works for stylist and auto; measured (42/42, 2 Dec) so no unmeasured warning', async () => {
  const { f, dir, deps } = await indexSetup();
  const st = await writePrompt({ mode: 'stylist', target: 'image', writer: 'claude-sub', brief: 'navy puffer', image_urls: vl(2) }, {
    ...deps,
    callClaudeCode: async (r) => ({ text: '<picture_roles>face=1 product=2</picture_roles><recipe>r</recipe><colour_word>navy</colour_word><pieces>p</pieces><self_check>s</self_check><eye_checks>e</eye_checks><product_noun>navy puffer</product_noun><product_details>d</product_details><wearing>She wears it.</wearing><feet>Barefoot.</feet><extras>No bag.</extras><metal>silver</metal><pose>hip</pose><logo>badge</logo>', usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok', model: r.model }),
  });
  assert.equal(st.writer, 'claude-sub');
  assert.equal(st.cost_usd, null);
  const au = await writePrompt({ mode: 'auto', target: 'image', writer: 'claude-sub', brief: 'style it', image_urls: vl(2), face_picture: 1 }, {
    ...deps,
    callClaudeCode: async (r) => ({ text: AUTO_ANSWER, usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok', model: r.model }),
  });
  assert.ok(!au.warnings.some((w) => /has not been measured/.test(w)));
  await rm(dir, { recursive: true });
  await rm(f.root, { recursive: true });
});

test('measured key is writer+model: Claude API Opus and Gemini stay measured', async () => {
  const { f, dir, deps } = await indexSetup({ BOF_GEMINI_ENABLED: '1' });
  const answer = async (r) => ({ text: AUTO_ANSWER, usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok', model: r.model });
  const c = await writePrompt({ mode: 'auto', target: 'image', writer: 'claude', model: 'claude-opus-5-5', brief: 'x', image_urls: vl(2), face_picture: 1 }, { ...deps, callClaude: answer });
  assert.ok(!c.warnings.some((w) => /not been measured/.test(w)), c.warnings.join(' | '));
  resetAgyState();
  resetAvailabilityCache();
  const g = await writePrompt({ mode: 'auto', target: 'image', writer: 'gemini', brief: 'x', image_urls: vl(2), face_picture: 1 }, { ...deps, queue: createAgyQueue({}), checkAgy: async () => true, callGemini: answer });
  assert.ok(!g.warnings.some((w) => /not been measured/.test(w)), g.warnings.join(' | '));
  await rm(dir, { recursive: true });
  await rm(f.root, { recursive: true });
});

test('validate: claude-sub accepts its model, rejects another; unknown when switched off', async () => {
  const { f, dir, deps } = await indexSetup();
  await assert.rejects(writePrompt({ mode: 'write', target: 'image', writer: 'claude-sub', model: 'claude-sonnet-5-5', brief: 'x' }, deps), (e) => e.code === 'bad_request' && /Unknown model/.test(e.message));
  const r = await writePrompt({ mode: 'write', target: 'image', writer: 'claude-sub', model: 'claude-opus-5-5', brief: 'x' }, deps);
  assert.equal(r.writer, 'claude-sub');
  await assert.rejects(writePrompt({ mode: 'write', target: 'image', writer: 'claude-sub', brief: 'x' }, { ...deps, env: { ...deps.env, BOF_CLAUDE_SUB_ENABLED: '0' } }), (e) => e.code === 'bad_request' && /Unknown writer/.test(e.message));
  await rm(dir, { recursive: true });
  await rm(f.root, { recursive: true });
});

// ---------- browser helper ----------
test('menu keys: claude-sub and Claude API Opus are separate picks and persist separately', () => {
  const writers = [
    { id: 'claude', model: 'claude-opus-5-5', label: 'Claude Opus 5.5', available: true, default: true },
    { id: 'claude-sub', model: 'claude-opus-5-5', label: 'Claude Opus 5.5 (your subscription)', available: true },
  ];
  assert.notEqual(writerKey(writers[0]), writerKey(writers[1]));
  assert.equal(pickWriter(writers, 'claude-sub|claude-opus-5-5').id, 'claude-sub');
  assert.equal(pickWriter(writers, null).id, 'claude');
  assert.equal(pickWriter([writers[0], { ...writers[1], available: false }], 'claude-sub|claude-opus-5-5').id, 'claude');
});

// ---------- eval script ----------
test('auto-label-eval accepts --writer claude-sub and refuses an unknown writer (argument check only, no call)', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (w) => spawnSync(process.execPath, ['scripts/auto-label-eval.mjs', path.join(os.tmpdir(), 'no-such-eval-folder'), '--writer', w], { encoding: 'utf8', env: {} });
  const bad = run('bogus');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--writer must be one of claude, claude-sub, grok, grok-sub, gemini/);
  const good = run('claude-sub');
  assert.equal(good.status, 1); // fails later, reading truth.json from the missing folder
  assert.doesNotMatch(good.stderr, /--writer must be/);
});

test('claude-sub: served model comes from modelUsage; 401 only from the API error text', async () => {
  const { servedModel } = await import('../lib/bof/prompt-writer/adapters/claudeCode.js');
  assert.equal(servedModel({}, 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(servedModel({ modelUsage: { 'claude-opus-5-5': {}, 'claude-haiku-5-5': {} } }, 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(servedModel({ modelUsage: { 'claude-sonnet-5-5': {} } }, 'claude-opus-5-5'), 'claude-sonnet-5-5');
});

test('Auto clash comment (Haris, 2 Dec 2026): shown as advice, never holds, every piece kept', async () => {
  const { f, dir, deps } = await indexSetup();
  const clashText = AUTO_ANSWER.replace('</conflicts>', '</conflicts><clash>Red coat and pink skirt fight each other; a cream base layer would tie them together.</clash>');
  const au = await writePrompt({ mode: 'auto', target: 'image', writer: 'claude-sub', brief: 'style it', image_urls: vl(2), face_picture: 1 }, {
    ...deps,
    callClaudeCode: async (r) => ({ text: clashText, usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok', model: r.model }),
  });
  const plain = await writePrompt({ mode: 'auto', target: 'image', writer: 'claude-sub', brief: 'style it', image_urls: vl(2), face_picture: 1 }, {
    ...deps,
    callClaudeCode: async (r) => ({ text: AUTO_ANSWER.replace('</conflicts>', '</conflicts><clash>none</clash>'), usage: { input_tokens: 1, output_tokens: 1 }, stop: 'ok', model: r.model }),
  });
  assert.equal(au.needs_check, false);
  assert.ok(au.warnings.includes('Styling note: Red coat and pink skirt fight each other; a cream base layer would tie them together.'));
  assert.equal(au.prompt, plain.prompt, 'the comment never changes the prompt');
  assert.ok(!plain.warnings.some((w) => /Styling note/.test(w)));
  await rm(dir, { recursive: true });
  await rm(f.root, { recursive: true });
});
