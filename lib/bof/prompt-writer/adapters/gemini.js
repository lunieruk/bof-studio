// Gemini adapter, through the Antigravity CLI (`agy`) in headless mode.
//
// agy is given a whole task in its own throwaway folder, never a bare text pipe:
//   <tmp>/bof-prompt-<uuid>/TASK.md        full instructions (system + user text; rulebook inline)
//   <tmp>/bof-prompt-<uuid>/picture-N.ext  the attached pictures
// It is started with --sandbox --mode plan, without a shell, without the permission-skipping
// flag, with a scrubbed environment (no *KEY/*TOKEN/*SECRET variables), and its login/config
// files are never read, copied or referenced by us.
//
// Measured on the Mac on 1 Dec 2026 (agy 1.5.21, 3 runs, fixtures in tests/fixtures/prompt-writer):
//  - `--output-format json` prints ONE object:
//      { conversation_id, status: "SUCCESS", response: "<text>", duration_seconds, num_turns,
//        usage: { input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens },
//        denied_actions?: [{ action, display_name }] }
//  - Reading TASK.md and a picture inside the folder worked with no approval prompt.
//  - Reading a file OUTSIDE the folder was auto-denied in headless mode: response was "",
//    denied_actions listed read_file, stderr said "a tool required the read_file permission".
//  - `--disable-slash-commands` makes `--mode plan` a no-op (agy warns), so we leave slash
//    commands enabled and keep plan mode effective. Our prompt has no slash commands.
//
// R7: spawned detached, whole process group killed on timeout. R9: an authentication error marks
// Gemini unavailable until restart. R15: one running + one queued, then 429; daily request quota.

import { spawn as nodeSpawn } from 'node:child_process';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WriterError } from '../errors.js';

export const AGY_TIMEOUT_MS = 120000; // --print-timeout
export const AGY_KILL_MS = 130000;
export const DEFAULT_AGY_MODEL = 'gemini-4-neon-medium';
export const DEFAULT_AGY_DAILY_MAX = 40;

const ANSWER_INSTRUCTION =
  'Read TASK.md in this folder and do the task it describes. Look at the picture files it names. Reply with the tagged answer only.';
const AUTH_RE = /authentication required|not (logged|signed) in|please (log|sign) ?in|login required|unauthenticated/i;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE/i;

// Module state: signed-out flag (R9) and the shared queue (R15).
const state = { signedOut: false };
export function resetAgyState() {
  state.signedOut = false;
  defaultQueue = createAgyQueue();
}
export const agySignedOut = () => state.signedOut;

export function createAgyQueue({ maxQueued = 1, dailyMax = DEFAULT_AGY_DAILY_MAX, now = () => Date.now() } = {}) {
  let running = false;
  const waiting = [];
  let day = new Date(now()).toISOString().slice(0, 10);
  let used = 0;
  const roll = () => {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) {
      day = d;
      used = 0;
    }
  };
  const next = () => {
    const w = waiting.shift();
    if (w) w.start();
    else running = false;
  };
  return {
    seedUsed(n) {
      roll();
      used += n;
    },
    snapshot: () => ({ running, queued: waiting.length, used }),
    /** Runs fn() when it's this request's turn. signal cancels it while it waits. */
    run(fn, signal) {
      roll();
      if (used >= dailyMax) {
        return Promise.reject(new WriterError('daily_cap', `Gemini has reached today's request limit (${dailyMax}). It resets at midnight UTC.`, 429));
      }
      if (running && waiting.length >= maxQueued) {
        return Promise.reject(new WriterError('busy', 'Gemini is busy with another prompt. Try again in a minute.', 429));
      }
      if (signal?.aborted) return Promise.reject(new WriterError('cancelled', 'Cancelled.', 499));
      return new Promise((resolve, reject) => {
        const go = () => {
          used += 1;
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(next);
        };
        if (!running) {
          running = true;
          go();
          return;
        }
        const entry = { start: go };
        waiting.push(entry);
        signal?.addEventListener(
          'abort',
          () => {
            const i = waiting.indexOf(entry);
            if (i >= 0) {
              waiting.splice(i, 1);
              reject(new WriterError('cancelled', 'Cancelled.', 499));
            }
          },
          { once: true }
        );
      });
    },
  };
}
let defaultQueue = createAgyQueue();

export function scrubbedEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!SECRET_NAME.test(k) && v != null) out[k] = v;
  return out;
}

export function agyBin(env = process.env) {
  return env.BOF_AGY_BIN || 'agy';
}

const extFor = (mediaType) => (mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp' : 'jpg');

/** Availability check: `$BOF_AGY_BIN --version` exits 0 within 3 s. deps.spawn for tests. */
export function checkAgy(deps = {}) {
  const env = deps.env || process.env;
  const spawn = deps.spawn || nodeSpawn;
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(ok);
      }
    };
    let child;
    const timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL');
      } catch {}
      finish(false);
    }, 3000);
    try {
      child = spawn(agyBin(env), ['--version'], { shell: false, stdio: 'ignore', env: scrubbedEnv(env) });
      child.on('error', () => finish(false));
      child.on('close', (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
}

/**
 * req: { model, system, userText, images, signal? }  (maxOutputTokens/effort are not used by agy)
 * deps: { spawn, fs, tmpdir, uuid, env, queue, kill }
 * returns { text, usage, stop, model }
 */
export async function callGemini(req, deps = {}) {
  const env = deps.env || process.env;
  const queue = deps.queue || defaultQueue;
  if (state.signedOut) {
    throw new WriterError('writer_unavailable', 'Gemini is unavailable: Antigravity signed out on this server.', 503);
  }
  return queue.run(() => runAgy(req, deps, env), req.signal);
}

async function runAgy(req, deps, env) {
  const spawn = deps.spawn || nodeSpawn;
  const fs = deps.fs || fsPromises;
  const kill = deps.kill || ((pid, sig) => process.kill(pid, sig));
  const dir = path.join(deps.tmpdir || os.tmpdir(), `bof-prompt-${(deps.uuid || randomUUID)()}`);
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const names = (req.images || []).map((img) => `picture-${img.index}.${extFor(img.mediaType)}`);
    const task = [
      '# Task for the prompt writer',
      names.length ? `The attached pictures are in this folder, numbered in order: ${names.join(', ')}.` : 'No pictures are attached.',
      '## Instructions',
      req.system,
      '## The request',
      req.userText,
    ].join('\n\n');
    await fs.writeFile(path.join(dir, 'TASK.md'), task);
    for (let i = 0; i < (req.images || []).length; i++) {
      await fs.writeFile(path.join(dir, names[i]), Buffer.from(req.images[i].base64, 'base64'));
    }
    const args = [
      '-p', ANSWER_INSTRUCTION,
      '--output-format', 'json',
      '--print-timeout', `${AGY_TIMEOUT_MS / 1000}s`,
      '--model', req.model || env.BOF_AGY_MODEL || DEFAULT_AGY_MODEL,
      '--add-dir', dir,
      '--mode', 'plan',
      '--sandbox',
    ];
    const { code, stdout, stderr, timedOut, spawnError, aborted } = await new Promise((resolve) => {
      let child;
      let out = '';
      let err = '';
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener?.('abort', onAbort);
        resolve({ code: null, stdout: out, stderr: err, ...v });
      };
      const killGroup = () => {
        try {
          kill(-child.pid, 'SIGKILL'); // whole process group (R7)
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      };
      const timer = setTimeout(() => {
        killGroup();
        done({ timedOut: true });
      }, deps.killMs || AGY_KILL_MS);
      const onAbort = () => {
        killGroup();
        done({ aborted: true });
      };
      try {
        child = spawn(agyBin(env), args, {
          cwd: dir,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: scrubbedEnv(env),
        });
      } catch (e) {
        done({ spawnError: e });
        return;
      }
      req.signal?.addEventListener?.('abort', onAbort, { once: true });
      child.stdout?.on('data', (d) => {
        if (out.length < 2_000_000) out += d;
      });
      child.stderr?.on('data', (d) => {
        if (err.length < 200_000) err += d;
      });
      child.on('error', (e) => done({ spawnError: e }));
      child.on('close', (c) => done({ code: c }));
    });

    if (spawnError) {
      throw new WriterError('writer_unavailable', 'Gemini is unavailable: agy could not be started on this server.', 503);
    }
    if (timedOut) throw new WriterError('timeout', 'Gemini took too long to answer. Try again, or pick another writer.', 504);
    if (aborted) throw new WriterError('cancelled', 'Cancelled.', 499);

    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    // Only error channels count: never scan a successful answer for sign-in words.
    const authText = `${stderr}\n${json?.error ?? ''}\n${json && json.status !== 'SUCCESS' ? json.response ?? '' : ''}`;
    if (AUTH_RE.test(authText)) {
      state.signedOut = true; // R9
      throw new WriterError('writer_unavailable', 'Gemini is unavailable: Antigravity signed out on this server.', 503);
    }
    if (!json || (code !== 0 && code !== null)) {
      throw new WriterError('provider_error', 'Gemini (Antigravity) returned an error. Try again, or pick another writer.', 502);
    }
    const text = typeof json.response === 'string' ? json.response : '';
    if (!text.trim()) {
      if (Array.isArray(json.denied_actions) && json.denied_actions.length) {
        throw new WriterError('provider_error', 'Gemini could not read its task files (blocked by the sandbox). Try again, or pick another writer.', 502);
      }
      return { text: '', usage: usageOf(json), stop: 'refusal', model: req.model };
    }
    if (json.status && json.status !== 'SUCCESS') {
      throw new WriterError('provider_error', 'Gemini (Antigravity) did not finish the prompt. Try again, or pick another writer.', 502);
    }
    return { text, usage: usageOf(json), stop: 'ok', model: req.model };
  } finally {
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch {}
  }
}

function usageOf(json) {
  const u = json?.usage || {};
  return {
    input_tokens: Number.isFinite(u.input_tokens) ? u.input_tokens : null,
    output_tokens: Number.isFinite(u.output_tokens) ? u.output_tokens : null,
  };
}
