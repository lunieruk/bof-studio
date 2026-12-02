// GPT Image through Codex (`codex exec`) on Haris's ChatGPT plan: free, slow, one job at a time.
//
// Each job runs in its own fresh temp folder with the reference pictures copied in. Codex is
// started with an argument array (no shell), `-s workspace-write`, no permission-skipping flag,
// nothing on stdin, and a child environment that holds ONLY the allowlisted variables below (no
// provider keys). It runs in its own process group so a timeout kills Codex and everything it
// started. We move the picture Codex wrote to MEDIA_DIR and delete the temp folder on every exit
// path. We never read Codex's own login or config files.
//
// Spawn, fetch, fs and the clock are injected (tests mock them all); real defaults are used
// otherwise. No next/* imports.
//
// MEASURED (bof-01, 2 Dec 2026, codex-cli 0.172.0, one real run): Codex's image tool saves into
// <CODEX_HOME>/generated_images/<thread id>/, and the workspace sandbox blocks copying it into the
// working folder. So we run with --json, read the thread id from the `thread.started` event, and
// collect the picture from THAT folder only (then delete it there; bof-01's disk is tight). If no
// thread id is reported the job fails clearly: there is deliberately no "newest picture in the
// folder" fallback, because that folder also holds the user's own Codex pictures.
//
// Reference pictures come from /api/media/<name> (this server's own folder) or an https link on a
// trusted host, never redirected, within 20 s and 20 MB, and only if the server says it is an image.
// Fetching counts inside the job's time limit.

import { promises as fsPromises } from 'node:fs';
import { spawn as realSpawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { ProviderError } from './errors.js';

export const CODEX_TIMEOUT_MS = 6 * 60 * 1000;
export const REF_FETCH_TIMEOUT_MS = 20 * 1000;
export const REF_MAX_BYTES = 20 * 1024 * 1024;
/** The only environment variables Codex gets. Nothing else from the server's env is passed on. */
export const CODEX_ENV_ALLOWLIST = ['PATH', 'HOME', 'CODEX_HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER'];
/** Hosts a reference picture may come from: [exact host or "*.suffix"]. */
export const REF_HOSTS = ['vidlab.ai', '*.vidlab.ai', '*.wavespeed.ai', 'wavespeed.ai', '*.kie.ai', 'kie.ai', '*.aiquickdraw.com', 'aiquickdraw.com'];
const REF_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
export const DEFAULT_DAILY_CAP = 30;
export const USAGE_FILE = 'codex-usage.json';
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const LOCAL_REF_EXT = /\.(png|jpe?g|webp|gif)$/i;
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

export function childEnv(env) {
  const out = {};
  for (const k of CODEX_ENV_ALLOWLIST) if (env[k] !== undefined && env[k] !== '') out[k] = env[k];
  return out;
}

/** True when `url` is https, has no credentials or odd port, and its host is on the allowlist. */
export function isTrustedRefUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  return REF_HOSTS.some((h) => (h.startsWith('*.') ? host.endsWith(h.slice(1)) && host.length > h.length - 1 : host === h));
}

export function createCodexImage(deps = {}) {
  const env = deps.env || process.env;
  const fs = deps.fs || fsPromises;
  const spawn = deps.spawn || realSpawn;
  const killProc = deps.kill || process.kill.bind(process);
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

  /** Copies or downloads one reference picture to `dest` (no extension) and returns the extension used. */
  async function fetchRef(url, destBase, remainingMs) {
    if (typeof url !== 'string') throw new ProviderError('Bad reference picture', 400);
    if (url.startsWith('/api/media/')) {
      const name = path.basename(url);
      if (!/^[\w][\w.-]*$/.test(name) || !LOCAL_REF_EXT.test(name)) throw new ProviderError('Bad reference picture', 400);
      const ext = name.split('.').pop().toLowerCase().replace('jpeg', 'jpg');
      await fs.copyFile(path.join(mediaDir, name), `${destBase}.${ext}`);
      return ext;
    }
    if (!isTrustedRefUrl(url)) {
      throw new ProviderError('Reference pictures must be a studio upload or an https link from a trusted picture host', 400);
    }
    const ms = Math.min(REF_FETCH_TIMEOUT_MS, remainingMs);
    if (ms <= 0) throw new ProviderError(`Codex took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped`);
    let r;
    let bytes;
    try {
      r = await fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(ms) });
      if (!r.ok) throw new ProviderError(`Could not fetch a reference picture (${r.status})`, 400);
      const type = String(r.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!REF_TYPES[type]) throw new ProviderError('A reference link did not return a picture (png, jpg, webp or gif)', 400);
      const len = Number(r.headers?.get?.('content-length'));
      if (Number.isFinite(len) && len > REF_MAX_BYTES) throw new ProviderError('A reference picture is over 20 MB', 400);
      if (r.body?.getReader) {
        const reader = r.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > REF_MAX_BYTES) { await reader.cancel().catch(() => {}); throw new ProviderError('A reference picture is over 20 MB', 400); }
          chunks.push(Buffer.from(value));
        }
        bytes = Buffer.concat(chunks);
      } else {
        bytes = Buffer.from(await r.arrayBuffer());
        if (bytes.length > REF_MAX_BYTES) throw new ProviderError('A reference picture is over 20 MB', 400);
      }
      const ext = REF_TYPES[type];
      await fs.writeFile(`${destBase}.${ext}`, bytes);
      return ext;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(`Could not fetch a reference picture (${err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timed out' : 'blocked or failed'})`, 400);
    }
  }

  async function newestImage(dir) {
    const found = [];
    const walk = async (d) => {
      for (const ent of await fs.readdir(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) await walk(full);
        else if (IMAGE_EXT.test(ent.name)) found.push({ full, mtime: (await fs.stat(full)).mtimeMs });
      }
    };
    await walk(dir);
    found.sort((x, y) => y.mtime - x.mtime);
    return found[0]?.full || null;
  }

  function killTree(child) {
    try {
      if (child.pid) { killProc(-child.pid, 'SIGKILL'); return; }
    } catch { /* group already gone, or not a group leader: fall through */ }
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  function runCodex(args, cwd, limitMs) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(bin(), args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(env), detached: true });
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
        killTree(child);
        reject(new ProviderError(`Codex took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped`));
      }, Math.max(1, limitMs));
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
        else {
          console.error(`[codex-image] codex exited ${code}: ${tail.trim().slice(-300)}`);
          reject(new ProviderError(`Codex stopped with code ${code}. See the studio server log for details.`));
        }
      });
    });
  }

  async function runJob(id, { prompt, images, aspectRatio, name }) {
    const job = jobs.get(id);
    job.state = 'running';
    let tmp = null;
    // One time limit covers fetching the references and running Codex.
    const deadline = Date.now() + timeoutMs;
    try {
      tmp = await fs.mkdtemp(path.join(tmpRoot, 'bof-codex-'));
      const refNames = [];
      for (let i = 0; i < images.length; i++) {
        const ext = await fetchRef(images[i], path.join(tmp, `ref-${i + 1}`), deadline - Date.now());
        refNames.push(`ref-${i + 1}.${ext}`);
      }
      const args = ['exec', '--json', '-s', 'workspace-write', '--skip-git-repo-check'];
      if (model()) args.push('-m', model());
      args.push(buildPrompt({ prompt, aspectRatio, refNames }));
      for (const r of refNames) args.push('-i', r);
      if (deadline - Date.now() <= 0) throw new ProviderError(`Codex took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped`);
      const { threadId } = (await runCodex(args, tmp, deadline - Date.now())) || {};
      if (!threadId || !/^[0-9a-f-]+$/i.test(threadId)) {
        throw new ProviderError('Codex finished but did not report which job it was, so the picture could not be collected safely');
      }
      const out = await newestImage(path.join(codexHome(), 'generated_images', threadId)).catch(() => null);
      if (!out) throw new ProviderError('Codex finished but did not write an image');
      const file = `${name}-0${path.extname(out).toLowerCase() || '.png'}`;
      await fs.mkdir(mediaDir, { recursive: true });
      await fs.copyFile(out, path.join(mediaDir, file));
      await fs.rm(out, { force: true }).catch(() => {});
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
