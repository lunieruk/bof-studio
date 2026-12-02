// GPT Image through Codex (`codex exec`) on Haris's ChatGPT plan: free, slow, one job at a time.
//
// Each job runs in its own fresh temp folder with the reference pictures copied in. Codex is
// started with an argument array (no shell), `-s workspace-write`, no permission-skipping flag, and
// nothing on stdin. We collect the newest image Codex wrote, move it to MEDIA_DIR and delete the
// temp folder on every exit path. We never read Codex's own login or config files.
//
// Spawn, fetch, fs and the clock are injected (tests mock them all); real defaults are used
// otherwise. No next/* imports.
//
// MEASURED (bof-01, 2 Dec 2026, codex-cli 0.172.0, one real run): Codex's image tool saves into
// <CODEX_HOME>/generated_images/<thread id>/, and the workspace sandbox blocks copying it into the
// working folder. So we run with --json, read the thread id from the `thread.started` event, and
// collect the picture from that folder (then delete it there; bof-01's disk is tight). If no thread
// id is found we fall back to the newest picture written there since the job started (jobs run one
// at a time, so this is safe for Studio's own jobs).

import { promises as fsPromises } from 'node:fs';
import { spawn as realSpawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { ProviderError } from './errors.js';

export const CODEX_TIMEOUT_MS = 6 * 60 * 1000;
export const DEFAULT_DAILY_CAP = 30;
export const USAGE_FILE = 'codex-usage.json';
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const MAX_REFS = 8;

function dayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function buildPrompt({ prompt, aspectRatio, refNames }) {
  const lines = [
    'Use your image generation tool to create ONE image. Do not copy, move or write any files; the image tool saves it for us.',
    `Image request: ${prompt}`,
  ];
  if (aspectRatio) lines.push(`Aspect ratio: ${aspectRatio}.`);
  if (refNames.length) {
    lines.push(`Reference pictures are in the current folder: ${refNames.join(', ')}. Use them as visual references; ${refNames[0]} is picture 1.`);
  }
  return lines.join('\n');
}

export function createCodexImage(deps = {}) {
  const env = deps.env || process.env;
  const fs = deps.fs || fsPromises;
  const spawn = deps.spawn || realSpawn;
  const fetchFn = deps.fetch || globalThis.fetch;
  const now = deps.now || Date.now;
  const mediaDir = deps.mediaDir;
  const timeoutMs = deps.timeoutMs || CODEX_TIMEOUT_MS;
  const tmpRoot = deps.tmpRoot || os.tmpdir();
  const codexHome = () => deps.codexHome || env.CODEX_HOME || path.join(os.homedir(), '.codex');

  const bin = () => env.BOF_CODEX_BIN || 'codex';
  const model = () => env.BOF_CODEX_MODEL || '';
  const cap = () => {
    const n = Number(env.BOF_CODEX_DAILY_CAP);
    return Number.isFinite(n) && n >= 0 && env.BOF_CODEX_DAILY_CAP !== undefined && env.BOF_CODEX_DAILY_CAP !== '' ? n : DEFAULT_DAILY_CAP;
  };

  const jobs = new Map(); // id -> { state, file, error }
  let queue = Promise.resolve();
  let capLock = Promise.resolve();

  // ---- daily cap, counted in a small JSON file in MEDIA_DIR ----
  async function takeSlot() {
    const run = async () => {
      const today = dayOf(now());
      let used = 0;
      try {
        const j = JSON.parse(await fs.readFile(path.join(mediaDir, USAGE_FILE), 'utf8'));
        if (j.date === today) used = Number(j.count) || 0;
      } catch { /* no file yet */ }
      if (used >= cap()) {
        throw new ProviderError(`Codex image limit reached for today (${cap()} a day). Pick another model, or try again tomorrow.`, 429);
      }
      await fs.mkdir(mediaDir, { recursive: true });
      await fs.writeFile(path.join(mediaDir, USAGE_FILE), JSON.stringify({ date: today, count: used + 1 }));
    };
    const p = capLock.then(run);
    capLock = p.catch(() => {});
    return p;
  }

  async function fetchRef(url, dest) {
    if (url.startsWith('/api/media/')) {
      const name = path.basename(url);
      if (!/^[\w.-]+$/.test(name)) throw new ProviderError('Bad reference picture', 400);
      await fs.copyFile(path.join(mediaDir, name), dest);
      return;
    }
    if (!/^https?:\/\//i.test(url)) throw new ProviderError('Reference pictures must be web links', 400);
    const r = await fetchFn(url);
    if (!r.ok) throw new ProviderError(`Could not fetch a reference picture (${r.status})`, 400);
    await fs.writeFile(dest, Buffer.from(await r.arrayBuffer()));
  }

  async function newestImage(dir, sinceMs = 0) {
    const found = [];
    const walk = async (d) => {
      for (const ent of await fs.readdir(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) await walk(full);
        else if (IMAGE_EXT.test(ent.name) && !/^ref-\d+\./.test(ent.name)) {
          const mtime = (await fs.stat(full)).mtimeMs;
          if (mtime >= sinceMs) found.push({ full, mtime });
        }
      }
    };
    await walk(dir);
    found.sort((a, b) => b.mtime - a.mtime);
    return found[0]?.full || null;
  }

  function runCodex(args, cwd) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(bin(), args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
      } catch (err) {
        reject(new ProviderError(`Could not start Codex: ${err.message}`));
        return;
      }
      let tail = '';
      let threadId = null;
      let head = '';
      const keep = (b) => { tail = (tail + String(b)).slice(-1500); };
      child.stdout?.on('data', (b) => {
        keep(b);
        if (!threadId && head.length < 20000) {
          head += String(b);
          const m = /"thread_id"\s*:\s*"([0-9a-f-]{16,})"/i.exec(head);
          if (m) threadId = m[1];
        }
      });
      child.stderr?.on('data', keep);
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        reject(new ProviderError(`Codex took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped`));
      }, timeoutMs);
      child.on('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new ProviderError(`Could not start Codex: ${err.message}`));
      });
      child.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (code === 0) resolve({ threadId });
        else reject(new ProviderError(`Codex stopped with code ${code}. ${tail.trim().slice(-300)}`));
      });
    });
  }

  async function runJob(id, { prompt, images, aspectRatio, name }) {
    const job = jobs.get(id);
    job.state = 'running';
    let tmp = null;
    try {
      tmp = await fs.mkdtemp(path.join(tmpRoot, 'bof-codex-'));
      const refNames = [];
      for (let i = 0; i < images.length; i++) {
        const ext = (/\.(png|jpe?g|webp)(?:\?|$)/i.exec(images[i]) || [, 'png'])[1].toLowerCase();
        const refName = `ref-${i + 1}.${ext}`;
        await fetchRef(images[i], path.join(tmp, refName));
        refNames.push(refName);
      }
      const args = ['exec', '--json', '-s', 'workspace-write', '--skip-git-repo-check'];
      if (model()) args.push('-m', model());
      args.push(buildPrompt({ prompt, aspectRatio, refNames }));
      for (const r of refNames) args.push('-i', r);
      const startedAt = now() - 2000;
      const { threadId } = (await runCodex(args, tmp)) || {};
      const gen = path.join(codexHome(), 'generated_images');
      let out = null;
      if (threadId && /^[0-9a-f-]+$/i.test(threadId)) {
        out = await newestImage(path.join(gen, threadId)).catch(() => null);
      }
      if (!out) out = await newestImage(gen, startedAt).catch(() => null);
      if (!out) out = await newestImage(tmp);
      if (!out) throw new ProviderError('Codex finished but did not write an image');
      const file = `${name}-0${path.extname(out).toLowerCase() || '.png'}`;
      await fs.mkdir(mediaDir, { recursive: true });
      await fs.copyFile(out, path.join(mediaDir, file));
      if (!out.startsWith(tmp)) await fs.rm(out, { force: true }).catch(() => {});
      job.file = file;
      job.state = 'done';
    } catch (err) {
      job.state = 'failed';
      job.error = err.message || 'Codex failed';
    } finally {
      if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Accepts a job (or throws 429 past the daily cap) and queues it. Returns the job id. */
  async function submit({ requestId, prompt, images = [], aspectRatio }) {
    if (!prompt || !String(prompt).trim()) throw new ProviderError('A prompt is required', 400);
    if (images.length > MAX_REFS) throw new ProviderError(`Too many reference images: ${images.length} (max ${MAX_REFS})`, 400);
    await takeSlot();
    jobs.set(requestId, { state: 'queued', file: null, error: null });
    queue = queue.then(() => runJob(requestId, { prompt: String(prompt).trim(), images, aspectRatio, name: requestId }));
    return requestId;
  }

  /** { state: 'queued'|'running' } | { state: 'done', file } | { state: 'failed', error } */
  function status(id) {
    const j = jobs.get(id);
    if (!j) return { state: 'failed', error: 'This Codex job was lost (the studio server restarted). Please run it again.' };
    if (j.state === 'done') return { state: 'done', file: j.file };
    if (j.state === 'failed') return { state: 'failed', error: j.error };
    return { state: 'running', queued: j.state === 'queued' };
  }

  return { submit, status, forget: (id) => jobs.delete(id), idle: () => queue };
}
