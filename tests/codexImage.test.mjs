import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCodexImage, buildPrompt } from '../lib/bof/codex-image.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

async function setup(over = {}) {
  const mediaDir = await mkdtemp(path.join(os.tmpdir(), 'cx-media-'));
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'cx-tmp-'));
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cx-home-'));
  const calls = [];
  // A fake `codex`: writes result.png in the cwd, then closes with `code`.
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = (sig) => { child.killed = sig; };
    setImmediate(async () => {
      if (over.hang) return;
      if (over.threadId) {
        child.stdout.emit('data', JSON.stringify({ type: 'thread.started', thread_id: over.threadId }) + '\n');
        const d = path.join(codexHome, 'generated_images', over.threadId);
        await mkdir(d, { recursive: true });
        await writeFile(path.join(d, 'exec-1.png'), PNG);
      } else if (over.write !== false) await writeFile(path.join(opts.cwd, over.writeName || 'result.png'), PNG);
      if (over.stderr) child.stderr.emit('data', over.stderr);
      child.emit('close', over.code ?? 0);
    });
    return child;
  };
  const fetch = async () => ({ ok: true, arrayBuffer: async () => PNG });
  const env = { BOF_CODEX_BIN: '/opt/codex', ...over.env };
  const cx = createCodexImage({ mediaDir, tmpRoot, spawn, fetch, env, codexHome, now: () => Date.UTC(2026, 11, 2, 12), ...over.deps });
  const clean = async () => { for (const d of [mediaDir, tmpRoot, codexHome]) await rm(d, { recursive: true, force: true }); };
  return { cx, calls, mediaDir, tmpRoot, codexHome, clean };
}

test('runs codex exec with an argument array, safe flags, prompt before -i, no stdin, in a fresh folder', async () => {
  const s = await setup();
  try {
    await s.cx.submit({ requestId: 'bof-1', prompt: 'a red coat', images: ['https://vidlab.ai/a.png', 'https://vidlab.ai/b.jpg'], aspectRatio: '9:16' });
    await s.cx.idle();
    const c = s.calls[0];
    assert.equal(c.bin, '/opt/codex');
    assert.deepEqual(c.args.slice(0, 5), ['exec', '--json', '-s', 'workspace-write', '--skip-git-repo-check']);
    const promptAt = c.args.findIndex((a) => a.includes('a red coat'));
    const firstI = c.args.indexOf('-i');
    assert.ok(promptAt > 0 && promptAt < firstI, 'prompt must come before -i');
    assert.deepEqual(c.args.slice(firstI), ['-i', 'ref-1.png', '-i', 'ref-2.jpg']);
    assert.ok(!c.args.some((a) => /dangerously|bypass|full-auto|yolo/i.test(a)), 'no permission-skipping flag');
    assert.ok(!c.args.includes('-m'), 'model unset unless BOF_CODEX_MODEL');
    assert.deepEqual(c.opts.stdio, ['ignore', 'pipe', 'pipe']);
    assert.ok(c.opts.cwd.startsWith(s.tmpRoot) && c.opts.cwd !== s.tmpRoot);
    assert.match(c.args[5], /Aspect ratio: 9:16/);
  } finally { await s.clean(); }
});

test('moves the newest image to MEDIA_DIR, deletes the temp folder, reports done', async () => {
  const s = await setup();
  try {
    await s.cx.submit({ requestId: 'bof-2', prompt: 'x' });
    await s.cx.idle();
    assert.deepEqual(s.cx.status('bof-2'), { state: 'done', file: 'bof-2-0.png' });
    assert.deepEqual(await readFile(path.join(s.mediaDir, 'bof-2-0.png')), PNG);
    assert.deepEqual(await readdir(s.tmpRoot), [], 'temp folder removed');
  } finally { await s.clean(); }
});

test('BOF_CODEX_MODEL is passed with -m only when set', async () => {
  const s = await setup({ env: { BOF_CODEX_MODEL: 'gpt-image-x' } });
  try {
    await s.cx.submit({ requestId: 'bof-3', prompt: 'x' });
    await s.cx.idle();
    const a = s.calls[0].args;
    assert.deepEqual(a.slice(5, 7), ['-m', 'gpt-image-x']);
  } finally { await s.clean(); }
});

test('jobs run one at a time, in order', async () => {
  const s = await setup();
  try {
    let running = 0;
    let peak = 0;
    const base = s.cx;
    // wrap spawn indirectly: count overlap through the calls array timing
    const order = [];
    const cx = createCodexImage({
      mediaDir: s.mediaDir, tmpRoot: s.tmpRoot, codexHome: s.codexHome, env: {}, fetch: async () => ({ ok: true, arrayBuffer: async () => PNG }),
      spawn: (bin, args, opts) => {
        running++; peak = Math.max(peak, running); order.push(args.find((x) => x.includes('request: ')).split('request: ')[1].split('\n')[0]);
        const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
        setTimeout(async () => { await writeFile(path.join(opts.cwd, 'result.png'), PNG); running--; child.emit('close', 0); }, 15);
        return child;
      },
    });
    await Promise.all([1, 2, 3].map((n) => cx.submit({ requestId: `bof-q${n}`, prompt: `job${n}` })));
    assert.equal(cx.status('bof-q3').state, 'running');
    assert.equal(cx.status('bof-q3').queued, true);
    await cx.idle();
    assert.equal(peak, 1);
    assert.deepEqual(order, ['job1', 'job2', 'job3']);
    void base;
  } finally { await s.clean(); }
});

test('daily cap: the 31st request of the day is a clear 429; a new day resets', async () => {
  let day = Date.UTC(2026, 11, 2, 9);
  const s = await setup({ env: { BOF_CODEX_DAILY_CAP: '2' }, deps: { now: () => day } });
  try {
    await s.cx.submit({ requestId: 'bof-c1', prompt: 'x' });
    await s.cx.submit({ requestId: 'bof-c2', prompt: 'x' });
    await assert.rejects(s.cx.submit({ requestId: 'bof-c3', prompt: 'x' }), (e) => e.status === 429 && /limit reached for today/.test(e.message));
    assert.equal(JSON.parse(await readFile(path.join(s.mediaDir, 'codex-usage.json'), 'utf8')).count, 2);
    day += 86400000;
    await s.cx.submit({ requestId: 'bof-c4', prompt: 'x' });
    await s.cx.idle();
  } finally { await s.clean(); }
});

test('default cap is 30 a day', async () => {
  const s = await setup();
  try {
    for (let i = 0; i < 30; i++) await s.cx.submit({ requestId: `bof-d${i}`, prompt: 'x' });
    await assert.rejects(s.cx.submit({ requestId: 'bof-d30', prompt: 'x' }), (e) => e.status === 429);
    await s.cx.idle();
  } finally { await s.clean(); }
});

test('a failed run reports the reason and still removes the temp folder', async () => {
  const s = await setup({ code: 3, write: false, stderr: 'not signed in' });
  try {
    await s.cx.submit({ requestId: 'bof-f1', prompt: 'x' });
    await s.cx.idle();
    const st = s.cx.status('bof-f1');
    assert.equal(st.state, 'failed');
    assert.match(st.error, /code 3.*not signed in/);
    assert.deepEqual(await readdir(s.tmpRoot), []);
  } finally { await s.clean(); }
});

test('exit 0 with no image is a failure, not a success', async () => {
  const s = await setup({ write: false });
  try {
    await s.cx.submit({ requestId: 'bof-n1', prompt: 'x' });
    await s.cx.idle();
    assert.match(s.cx.status('bof-n1').error, /did not write an image/);
  } finally { await s.clean(); }
});

test('timeout kills the process and fails the job', async () => {
  const s = await setup({ hang: true, deps: { timeoutMs: 20 } });
  try {
    await s.cx.submit({ requestId: 'bof-t1', prompt: 'x' });
    await s.cx.idle();
    assert.equal(s.cx.status('bof-t1').state, 'failed');
    assert.match(s.cx.status('bof-t1').error, /longer than/);
    assert.deepEqual(await readdir(s.tmpRoot), []);
  } finally { await s.clean(); }
});

test('reference pictures are never picked up as the result, and bad input is refused', async () => {
  const s = await setup({ write: false });
  try {
    await s.cx.submit({ requestId: 'bof-r1', prompt: 'x', images: ['https://vidlab.ai/a.png'] });
    await s.cx.idle();
    assert.match(s.cx.status('bof-r1').error, /did not write an image/);
    await assert.rejects(s.cx.submit({ requestId: 'bof-r2', prompt: '   ' }), (e) => e.status === 400);
    await assert.rejects(s.cx.submit({ requestId: 'bof-r3', prompt: 'x', images: Array(9).fill('https://vidlab.ai/a.png') }), (e) => e.status === 400);
  } finally { await s.clean(); }
});

test('buildPrompt lists the references in order', () => {
  const p = buildPrompt({ prompt: 'hi', aspectRatio: '1:1', refNames: ['ref-1.png', 'ref-2.png'] });
  assert.match(p, /ref-1\.png, ref-2\.png/);
  assert.match(p, /ref-1\.png is picture 1/);
});

test('collects the picture from CODEX_HOME/generated_images/<thread id> (real Codex behaviour) and removes it there', async () => {
  const s = await setup({ threadId: '01a234a3-f72e-7290-b4c0-50863cbb83b5' });
  try {
    await s.cx.submit({ requestId: 'bof-t1', prompt: 'x' });
    await s.cx.idle();
    assert.deepEqual(s.cx.status('bof-t1'), { state: 'done', file: 'bof-t1-0.png' });
    assert.deepEqual(await readFile(path.join(s.mediaDir, 'bof-t1-0.png')), PNG);
    assert.deepEqual(await readdir(path.join(s.codexHome, 'generated_images', '01a234a3-f72e-7290-b4c0-50863cbb83b5')), []);
  } finally { await s.clean(); }
});
