import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  callGemini, checkAgy, createAgyQueue, scrubbedEnv, resetAgyState, agySignedOut,
} from '../lib/bof/prompt-writer/adapters/gemini.js';

const success = readFileSync('tests/fixtures/prompt-writer/agy-success.json', 'utf8');
const denied = readFileSync('tests/fixtures/prompt-writer/agy-denied.json', 'utf8');
const deniedErr = readFileSync('tests/fixtures/prompt-writer/agy-denied-stderr.txt', 'utf8');

const req = (extra = {}) => ({
  model: 'gemini-4-neon-medium', system: 'SYS TEXT', userText: 'USER TEXT',
  images: [{ index: 1, mediaType: 'image/png', base64: Buffer.from('PNGDATA').toString('base64') }], ...extra,
});

// A fake spawn: scripted stdout/stderr/exit, records args, options and what was in the folder.
function makeSpawn({ stdout = '', stderr = '', code = 0, hang = false, onSpawn } = {}) {
  const log = { calls: [] };
  const spawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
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

async function tmpRoot() {
  return mkdtemp(path.join(os.tmpdir(), 'pw-test-'));
}

test('success: parses the real agy json, args are an array without shell or the permission-skipping flag', async () => {
  resetAgyState();
  const root = await tmpRoot();
  let seen;
  const { spawn, log } = makeSpawn({
    stdout: success,
    onSpawn: async (cwd) => { seen = await readdir(cwd); },
  });
  const r = await callGemini(req(), { spawn, tmpdir: root, env: { BOF_AGY_BIN: '/opt/agy', HOME: '/h', ANTHROPIC_API_KEY: 'x', XAI_API_KEY: 'y' } });
  assert.equal(r.text, '<answer>red</answer>\n');
  assert.equal(r.stop, 'ok');
  assert.deepEqual(r.usage, { input_tokens: 41602, output_tokens: 324 });
  const { bin, args, opts } = log.calls[0];
  assert.equal(bin, '/opt/agy');
  assert.ok(Array.isArray(args));
  assert.equal(opts.shell, false);
  assert.equal(opts.detached, true);
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  for (const f of ['--sandbox', '--mode', 'plan', '--output-format', 'json', '--print-timeout', '120s', '--add-dir']) assert.ok(args.includes(f), f);
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-medium');
  assert.equal(opts.cwd, args[args.indexOf('--add-dir') + 1]);
  assert.ok(opts.cwd.startsWith(root));
  assert.deepEqual(seen.sort(), ['TASK.md', 'picture-1.png']);
  assert.ok(!('ANTHROPIC_API_KEY' in opts.env) && !('XAI_API_KEY' in opts.env) && opts.env.HOME === '/h');
  assert.deepEqual(await readdir(root), []); // temp folder removed
  await rm(root, { recursive: true });
});

test('TASK.md holds system and user text', async () => {
  resetAgyState();
  const root = await tmpRoot();
  let task;
  const { spawn } = makeSpawn({ stdout: success, onSpawn: async (cwd) => { task = readFileSync(path.join(cwd, 'TASK.md'), 'utf8'); } });
  await callGemini(req(), { spawn, tmpdir: root, env: {} });
  assert.ok(task.includes('SYS TEXT') && task.includes('USER TEXT') && task.includes('picture-1.png'));
  await rm(root, { recursive: true });
});

test('sandbox denial (real captured shape) is a provider error, and the folder is removed', async () => {
  resetAgyState();
  const root = await tmpRoot();
  const { spawn } = makeSpawn({ stdout: denied, stderr: deniedErr });
  await assert.rejects(callGemini(req(), { spawn, tmpdir: root, env: {} }), (e) => e.code === 'provider_error' && /sandbox/.test(e.message));
  assert.deepEqual(await readdir(root), []);
  await rm(root, { recursive: true });
});

test('missing binary is writer_unavailable', async () => {
  resetAgyState();
  const root = await tmpRoot();
  const spawn = () => {
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 1;
    setImmediate(() => c.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })));
    return c;
  };
  await assert.rejects(callGemini(req(), { spawn, tmpdir: root, env: {} }), (e) => e.code === 'writer_unavailable' && e.status === 503);
  assert.deepEqual(await readdir(root), []);
  await rm(root, { recursive: true });
});

test('timeout kills the whole process group and cleans up', async () => {
  resetAgyState();
  const root = await tmpRoot();
  const kills = [];
  const { spawn } = makeSpawn({ hang: true });
  await assert.rejects(
    callGemini(req(), { spawn, tmpdir: root, env: {}, killMs: 20, kill: (pid, sig) => kills.push([pid, sig]) }),
    (e) => e.code === 'timeout' && e.status === 504
  );
  assert.deepEqual(kills, [[-4242, 'SIGKILL']]);
  assert.deepEqual(await readdir(root), []);
  await rm(root, { recursive: true });
});

test('R9: an authentication error marks Gemini unavailable until restart', async () => {
  resetAgyState();
  const root = await tmpRoot();
  let spawned = 0;
  const { spawn } = makeSpawn({ stdout: '', stderr: 'error: authentication required, run agy to sign in', code: 1, onSpawn: () => { spawned++; } });
  await assert.rejects(callGemini(req(), { spawn, tmpdir: root, env: {} }), (e) => e.code === 'writer_unavailable' && /signed out/.test(e.message));
  assert.equal(agySignedOut(), true);
  await assert.rejects(callGemini(req(), { spawn, tmpdir: root, env: {} }), (e) => /signed out/.test(e.message));
  assert.equal(spawned, 1);
  resetAgyState();
  await rm(root, { recursive: true });
});

test('a good answer that mentions sign-in words is not mistaken for signed out', async () => {
  resetAgyState();
  const root = await tmpRoot();
  const out = JSON.stringify({ status: 'SUCCESS', response: '<prompt>A sign in sheet, login required</prompt>', usage: {} });
  const { spawn } = makeSpawn({ stdout: out });
  const r = await callGemini(req(), { spawn, tmpdir: root, env: {} });
  assert.equal(r.stop, 'ok');
  assert.equal(agySignedOut(), false);
  await rm(root, { recursive: true });
});

test('R15 queue: one running + one queued, third gets 429; quota; cancel while queued', async () => {
  const q = createAgyQueue({ maxQueued: 1, dailyMax: 3 });
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const a = q.run(async () => { order.push('a'); await gate; return 'A'; });
  const b = q.run(async () => { order.push('b'); return 'B'; });
  await assert.rejects(q.run(async () => 'C'), (e) => e.code === 'busy' && e.status === 429);
  release();
  assert.deepEqual([await a, await b], ['A', 'B']);
  assert.deepEqual(order, ['a', 'b']);
  // quota: 2 used, a third is allowed, a fourth is refused
  assert.equal(await q.run(async () => 'ok'), 'ok');
  await assert.rejects(q.run(async () => 'no'), (e) => e.code === 'daily_cap' && e.status === 429);

  const q2 = createAgyQueue({});
  let rel2;
  const g2 = new Promise((r) => { rel2 = r; });
  const first = q2.run(() => g2);
  const ac = new AbortController();
  const queued = q2.run(async () => 'never', ac.signal);
  ac.abort();
  await assert.rejects(queued, (e) => e.code === 'cancelled');
  rel2();
  await first;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(q2.snapshot(), { running: false, queued: 0, used: 1 });
});

test('checkAgy: exit 0 is available, non-zero or error is not', async () => {
  const mk = (code, err) => () => {
    const c = new EventEmitter(); c.kill = () => {};
    setImmediate(() => (err ? c.emit('error', new Error('ENOENT')) : c.emit('close', code)));
    return c;
  };
  assert.equal(await checkAgy({ spawn: mk(0), env: {} }), true);
  assert.equal(await checkAgy({ spawn: mk(1), env: {} }), false);
  assert.equal(await checkAgy({ spawn: mk(0, true), env: {} }), false);
});

test('scrubbedEnv drops secrets', () => {
  const e = scrubbedEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'a', GITHUB_TOKEN: 'b', MY_SECRET: 'c', VIDLAB_API_KEY: 'd' });
  assert.deepEqual(Object.keys(e).sort(), ['HOME', 'PATH']);
});
