import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCodexImage, buildPrompt } from '../lib/bof/codex-image.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const TID = '01a234a3-f72e-7290-b4c0-50863cbb83b5';
const imageHeaders = (type = 'image/png', extra = {}) => ({ get: (k) => ({ 'content-type': type, ...extra })[k.toLowerCase()] ?? null });
const okFetch = async () => ({ ok: true, headers: imageHeaders(), arrayBuffer: async () => PNG });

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
    child.pid = over.pid;
    child.kill = (sig) => { child.killed = sig; };
    setImmediate(async () => {
      if (over.hang) return;
      const tid = over.threadId === null ? null : over.threadId || TID;
      if (tid) {
        child.stdout.emit('data', JSON.stringify({ type: 'thread.started', thread_id: tid }) + '\n');
        if (over.write !== false) {
          const d = path.join(codexHome, 'generated_images', tid);
          await mkdir(d, { recursive: true });
          await writeFile(path.join(d, 'exec-1.png'), PNG);
        }
      }
      if (over.decoy) {
        const d = path.join(codexHome, 'generated_images', 'someone-elses-thread');
        await mkdir(d, { recursive: true });
        await writeFile(path.join(d, 'theirs.png'), PNG);
      }
      if (over.stderr) child.stderr.emit('data', over.stderr);
      child.emit('close', over.code ?? 0);
    });
    return child;
  };
  const fetch = over.fetch || okFetch;
  const env = { BOF_CODEX_BIN: '/opt/codex', ...over.env };
  const cx = createCodexImage({ mediaDir, tmpRoot, spawn, fetch, env, codexHome, ...(over.kill ? { kill: over.kill } : {}), now: () => Date.UTC(2026, 11, 2, 12), ...over.deps });
  const clean = async () => { for (const d of [mediaDir, tmpRoot, codexHome]) await rm(d, { recursive: true, force: true }); };
  return { cx, calls, mediaDir, tmpRoot, codexHome, clean };
}

test('runs codex exec with an argument array, safe flags, prompt before -i, no stdin, in a fresh folder', async () => {
  const s = await setup({ fetch: async (u) => ({ ok: true, headers: imageHeaders(/\.jpg$/.test(u) ? 'image/jpeg' : 'image/png'), arrayBuffer: async () => PNG }) });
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
      mediaDir: s.mediaDir, tmpRoot: s.tmpRoot, codexHome: s.codexHome, env: {}, fetch: okFetch,
      spawn: (bin, args, opts) => {
        running++; peak = Math.max(peak, running); order.push(args.find((x) => x.includes('request: ')).split('request: ')[1].split('\n')[0]);
        const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
        setTimeout(async () => { const d = path.join(s.codexHome, 'generated_images', TID); await mkdir(d, { recursive: true }); await writeFile(path.join(d, `r-${order.length}.png`), PNG); running--; child.stdout.emit('data', `{"thread_id":"${TID}"}`); child.emit('close', 0); }, 15);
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

test('a failed run reports the exit code but never the output from Codex, and still removes the temp folder', async () => {
  const s = await setup({ code: 3, write: false, stderr: 'not signed in' });
  try {
    await s.cx.submit({ requestId: 'bof-f1', prompt: 'x' });
    await s.cx.idle();
    const st = s.cx.status('bof-f1');
    assert.equal(st.state, 'failed');
    assert.match(st.error, /code 3/);
    assert.doesNotMatch(st.error, /not signed in/, 'Codex output stays in the server log');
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
  const s = await setup({ threadId: TID });
  try {
    await s.cx.submit({ requestId: 'bof-t1', prompt: 'x' });
    await s.cx.idle();
    assert.deepEqual(s.cx.status('bof-t1'), { state: 'done', file: 'bof-t1-0.png' });
    assert.deepEqual(await readFile(path.join(s.mediaDir, 'bof-t1-0.png')), PNG);
    assert.deepEqual(await readdir(path.join(s.codexHome, 'generated_images', TID)), []);
  } finally { await s.clean(); }
});

// ---------------- round 2 (2 Dec): env allowlist, reference fetching, collection, process group ----------------

test('Codex gets only the allowlisted environment: no provider keys, however they are named', async () => {
  const secret = {
    PATH: '/usr/bin', HOME: '/home/x', CODEX_HOME: '/home/x/.codex', LANG: 'en_GB.UTF-8', LC_ALL: 'en_GB.UTF-8', TMPDIR: '/tmp', USER: 'x',
    VIDLAB_API_KEY: 'k1', KIE_API_KEY: 'k2', WAVESPEED_API_KEY: 'k3', ANTHROPIC_API_KEY: 'k4', XAI_API_KEY: 'k5',
    BOF_CODEX_BIN: '/opt/codex', BOF_STUDIO_MAX_COST_USD: '3', SHELL: '/bin/zsh', NODE_OPTIONS: '--x',
  };
  const s = await setup({ env: secret });
  try {
    await s.cx.submit({ requestId: 'bof-e1', prompt: 'x' });
    await s.cx.idle();
    const childEnv = s.calls[0].opts.env;
    assert.deepEqual(Object.keys(childEnv).sort(), ['CODEX_HOME', 'HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'USER']);
    for (const k of ['VIDLAB_API_KEY', 'KIE_API_KEY', 'WAVESPEED_API_KEY', 'ANTHROPIC_API_KEY', 'XAI_API_KEY']) assert.ok(!(k in childEnv), `${k} must not reach Codex`);
    assert.equal(s.cx.status('bof-e1').state, 'done');
  } finally { await s.clean(); }
});

test('only variables that are set are passed (an empty env gives an empty child env)', async () => {
  const s = await setup({ env: { PATH: '/bin' } });
  try {
    await s.cx.submit({ requestId: 'bof-e2', prompt: 'x' });
    await s.cx.idle();
    assert.deepEqual(s.calls[0].opts.env, { PATH: '/bin' });
  } finally { await s.clean(); }
});

test('reference fetch: loopback, private, http, userinfo and look-alike hosts are refused without any fetch', async () => {
  let fetched = 0;
  const s = await setup({ fetch: async () => { fetched++; return okFetch(); } });
  try {
    const bad = [
      'http://127.0.0.1/a.png', 'https://127.0.0.1/a.png', 'https://localhost/a.png', 'http://vidlab.ai/a.png', 'https://169.254.169.254/latest/meta-data',
      'https://example.com/a.png', 'https://evilvidlab.ai/a.png', 'https://vidlab.ai.evil.com/a.png', 'https://user:pw@vidlab.ai/a.png', 'https://vidlab.ai:8443/a.png',
      'https://notcloudfront.net/a.png', 'https://d3adwkbyhxyrtq.cloudfront.net/x/a.png', 'file:///etc/passwd', 'ftp://vidlab.ai/a.png',
    ];
    for (const [i, url] of bad.entries()) {
      const id = `bof-x${i}`;
      await s.cx.submit({ requestId: id, prompt: 'x', images: [url] });
      await s.cx.idle();
      const st = s.cx.status(id);
      assert.equal(st.state, 'failed', url);
      assert.match(st.error, /trusted picture host|studio upload/, url);
    }
    assert.equal(fetched, 0);
    assert.equal(s.calls.length, 0, 'Codex was never started');
  } finally { await s.clean(); }
});

test('reference fetch: trusted hosts pass, with redirect:error and a timeout signal', async () => {
  const seen = [];
  const s = await setup({ fetch: async (u, init) => { seen.push({ u, init }); return okFetch(); }, env: { BOF_CODEX_DAILY_CAP: '99' } });
  try {
    const good = [
      'https://vidlab.ai/a.png', 'https://cdn.vidlab.ai/a.png', 'https://api.wavespeed.ai/a.png', 'https://file.wavespeed.ai/a.png',
      'https://tempfile.aiquickdraw.com/a.png', 'https://cdn.kie.ai/a.png',
    ];
    for (const [i, url] of good.entries()) {
      await s.cx.submit({ requestId: `bof-g${i}`, prompt: 'x', images: [url] });
      await s.cx.idle();
      assert.equal(s.cx.status(`bof-g${i}`).state, 'done', url);
    }
    assert.equal(seen.length, good.length);
    for (const { init } of seen) {
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal, 'has a timeout signal');
    }
  } finally { await s.clean(); }
});

test('reference fetch: a redirect (fetch throws under redirect:error) fails the job', async () => {
  const s = await setup({ fetch: async () => { throw new TypeError('fetch failed: redirect mode is set to error'); } });
  try {
    await s.cx.submit({ requestId: 'bof-rd', prompt: 'x', images: ['https://vidlab.ai/a.png'] });
    await s.cx.idle();
    assert.equal(s.cx.status('bof-rd').state, 'failed');
    assert.match(s.cx.status('bof-rd').error, /Could not fetch a reference picture/);
    assert.equal(s.calls.length, 0);
  } finally { await s.clean(); }
});

test('reference fetch: an oversize body (by header, by buffer and by stream) and a non-image type are refused', async () => {
  const big = 20 * 1024 * 1024 + 1;
  const cases = {
    'by content-length': async () => ({ ok: true, headers: imageHeaders('image/png', { 'content-length': String(big) }), arrayBuffer: async () => PNG }),
    'by buffer': async () => ({ ok: true, headers: imageHeaders(), arrayBuffer: async () => new ArrayBuffer(big) }),
    'by stream': async () => ({ ok: true, headers: imageHeaders(), body: { getReader: () => { let n = 0; return { read: async () => (n++ < 3 ? { done: false, value: new Uint8Array(8 * 1024 * 1024) } : { done: true }), cancel: async () => {} }; } } }),
  };
  for (const [name, fetch] of Object.entries(cases)) {
    const s = await setup({ fetch });
    try {
      await s.cx.submit({ requestId: 'bof-big', prompt: 'x', images: ['https://vidlab.ai/a.png'] });
      await s.cx.idle();
      assert.equal(s.cx.status('bof-big').state, 'failed', name);
      assert.match(s.cx.status('bof-big').error, /over 20 MB/, name);
      assert.equal(s.calls.length, 0, name);
    } finally { await s.clean(); }
  }
  for (const type of ['text/html', 'application/json', 'application/octet-stream', 'image/svg+xml', '']) {
    const s = await setup({ fetch: async () => ({ ok: true, headers: imageHeaders(type), arrayBuffer: async () => PNG }) });
    try {
      await s.cx.submit({ requestId: 'bof-ty', prompt: 'x', images: ['https://vidlab.ai/a.png'] });
      await s.cx.idle();
      assert.match(s.cx.status('bof-ty').error, /did not return a picture/, type);
    } finally { await s.clean(); }
  }
});

test('reference fetch: /api/media/<safe name> is copied from MEDIA_DIR; traversal and odd names are refused', async () => {
  const s = await setup();
  try {
    await writeFile(path.join(s.mediaDir, 'bof-abc-0.png'), PNG);
    await s.cx.submit({ requestId: 'bof-m1', prompt: 'x', images: ['/api/media/bof-abc-0.png'] });
    await s.cx.idle();
    assert.equal(s.cx.status('bof-m1').state, 'done');
    for (const [i, url] of ['/api/media/../secret.png', '/api/media/..', '/api/media/.env', '/api/media/a b.png', '/api/media/x.txt', '/api/media/x.png?x=1'].entries()) {
      await s.cx.submit({ requestId: `bof-m${i + 2}`, prompt: 'x', images: [url] });
      await s.cx.idle();
      assert.equal(s.cx.status(`bof-m${i + 2}`).state, 'failed', url);
    }
  } finally { await s.clean(); }
});

test('no thread id: the job fails clearly and never collects the newest picture in the folder', async () => {
  const s = await setup({ threadId: null, decoy: true });
  try {
    await s.cx.submit({ requestId: 'bof-nt', prompt: 'x' });
    await s.cx.idle();
    const st = s.cx.status('bof-nt');
    assert.equal(st.state, 'failed');
    assert.match(st.error, /did not report which job/);
    assert.deepEqual(await readdir(s.mediaDir).then((f) => f.filter((n) => n.startsWith('bof-nt'))), []);
    assert.deepEqual(await readdir(path.join(s.codexHome, 'generated_images', 'someone-elses-thread')), ['theirs.png'], 'the other picture is untouched');
  } finally { await s.clean(); }
});

test('with a thread id, another thread\'s newer picture is never taken', async () => {
  const s = await setup({ decoy: true });
  try {
    await s.cx.submit({ requestId: 'bof-th', prompt: 'x' });
    await s.cx.idle();
    assert.equal(s.cx.status('bof-th').state, 'done');
    assert.deepEqual(await readdir(path.join(s.codexHome, 'generated_images', 'someone-elses-thread')), ['theirs.png']);
  } finally { await s.clean(); }
});

test('spawned detached in its own process group; a timeout kills the whole group', async () => {
  const kills = [];
  const s = await setup({ hang: true, pid: 4242, deps: { timeoutMs: 20 }, kill: (pid, sig) => { kills.push([pid, sig]); } });
  try {
    await s.cx.submit({ requestId: 'bof-k1', prompt: 'x' });
    await s.cx.idle();
    assert.equal(s.calls[0].opts.detached, true);
    assert.deepEqual(kills, [[-4242, 'SIGKILL']]);
    assert.match(s.cx.status('bof-k1').error, /longer than/);
  } finally { await s.clean(); }
});

test('reference fetching counts inside the job time limit: a fetch that eats the budget stops the job before Codex starts', async () => {
  const s = await setup({
    deps: { timeoutMs: 30 },
    fetch: async () => { await new Promise((r) => setTimeout(r, 60)); return okFetch(); },
  });
  try {
    await s.cx.submit({ requestId: 'bof-b1', prompt: 'x', images: ['https://vidlab.ai/a.png'] });
    await s.cx.idle();
    assert.equal(s.cx.status('bof-b1').state, 'failed');
    assert.match(s.cx.status('bof-b1').error, /longer than/);
    assert.equal(s.calls.length, 0);
  } finally { await s.clean(); }
});
