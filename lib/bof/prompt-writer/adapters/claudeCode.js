// Claude via the unmodified Claude Code CLI (`claude -p`), on Haris's own Claude Max subscription.
//
// Why: a subscription login has no per-call charge, where the API key costs per write. Anthropic's
// docs allow the real `claude` binary with the user's own login in scripts (`claude setup-token`
// gives CLAUDE_CODE_OAUTH_TOKEN "for CI pipelines and scripts"). So we only ever SPAWN the real
// binary; the token is handed to it through its environment and is never used in our own HTTP
// calls, never logged, never returned and never put in an error message.
//
// Same shape as the Gemini adapter: a throwaway folder per call,
//   <tmp>/bof-prompt-<uuid>/TASK.md        full instructions (system + user text)
//   <tmp>/bof-prompt-<uuid>/picture-N.ext  the attached pictures, N = the picture's own number
// started with cwd = that folder, detached, stdin ignored, whole process group killed on timeout.
//
// Measured on bof-01 on 1-2 Dec 2026 (claude 2.1.331): with CLAUDE_CODE_OAUTH_TOKEN set,
// `claude -p "<read the pictures>" --output-format json --allowedTools Read --model claude-opus-5-5
// < /dev/null` labelled 7/7 pictures. JSON fields used: is_error, result, num_turns, usage.
// total_cost_usd is NOTIONAL on a subscription and is ignored. A bad login answers is_error true,
// result "Failed to authenticate. API Error: 401 ...". Without stdin closed it waits 3 s for stdin.
//
// Extra isolation flags (present in claude 2.1.332 --help on the Mac, not yet run on the server):
// --setting-sources "" (no user/project/local settings or hooks), --strict-mcp-config (no MCP
// servers), --tools Read (Read is the only built-in tool), --no-session-persistence.
// --bare is NOT usable: it never reads OAuth, only ANTHROPIC_API_KEY.

import { spawn as nodeSpawn } from 'node:child_process';
import { promises as fsPromises, accessSync, constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WriterError } from '../errors.js';
import { createAgyQueue } from './gemini.js';

export const CLAUDE_CODE_KILL_MS = 170000; // inside the browser's 180 s wait
export const CLAUDE_SUB_MODEL = 'claude-opus-5-5';
const LABEL = 'Claude (subscription)';

const ANSWER_INSTRUCTION =
  'Read TASK.md in this folder with the Read tool and do the task it describes. Open every picture file it names with the Read tool. Reply with the tagged answer only.';
const AUTH_RE = /failed to authenticate|authentication_error|invalid (api key|bearer token|x-api-key)|oauth token (has )?(expired|been revoked)|please run \/login|not logged in/i;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE/i;
// Anything that could re-route or re-bill the CLI (base URL, Bedrock/Vertex switches, a parent
// Claude Code session's own variables) is dropped too.
const CLAUDE_ROUTING = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_CONFIG_DIR$)/;
export const UNAVAILABLE_MSG = 'Claude subscription login on this server has expired or been revoked';

const state = { signedOut: false };
let defaultQueue = createSubQueue();
export function resetClaudeCodeState() {
  state.signedOut = false;
  defaultQueue = createSubQueue();
}
export const claudeSubSignedOut = () => state.signedOut;

/** One running + one queued, then 429 busy. No daily request cap (the plan's own limits apply). */
export function createSubQueue(opts = {}) {
  const q = createAgyQueue({ maxQueued: 1, dailyMax: Infinity, ...opts });
  return {
    ...q,
    run(fn, signal) {
      return q.run(fn, signal).catch((e) => {
        if (e?.code === 'busy') throw new WriterError('busy', `${LABEL} is busy with another prompt. Try again in a minute.`, 429);
        throw e;
      });
    },
  };
}

export const claudeBin = (env = process.env) => env.BOF_CLAUDE_BIN || 'claude';

/** The token, trimmed, or '' when the file is missing/unreadable/empty. Never logged. */
export async function readToken(env, fs = fsPromises) {
  const file = env.BOF_CLAUDE_OAUTH_TOKEN_FILE;
  if (!file) return '';
  try {
    return String(await fs.readFile(file, 'utf8')).trim();
  } catch {
    return '';
  }
}

/**
 * Why the subscription writer can't run, or null. Checks the token file has content and the
 * binary resolves (an absolute BOF_CLAUDE_BIN must be executable; a bare name is looked up on PATH).
 */
export async function claudeSubUnavailableReason(env, deps = {}) {
  if (state.signedOut) return UNAVAILABLE_MSG;
  if (!env.BOF_CLAUDE_OAUTH_TOKEN_FILE) return 'Claude subscription unavailable: BOF_CLAUDE_OAUTH_TOKEN_FILE is not set on this server';
  if (!(await readToken(env, deps.fs))) return 'Claude subscription unavailable: the login token file is missing or empty on this server';
  const found = (deps.binExists || binExists)(claudeBin(env), env);
  if (!found) return 'Claude subscription unavailable: the claude program is not installed on this server';
  return null;
}

export function binExists(bin, env = process.env) {
  const ok = (p) => {
    try {
      accessSync(p, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (bin.includes('/')) return ok(bin);
  return String(env.PATH || '').split(path.delimiter).filter(Boolean).some((d) => ok(path.join(d, bin)));
}

/** Child environment: no secrets, no Anthropic/Claude routing vars; then the subscription token only. */
export function claudeSubEnv(env, token) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v == null || SECRET_NAME.test(k) || CLAUDE_ROUTING.test(k)) continue;
    out[k] = v;
  }
  out.DISABLE_AUTOUPDATER = '1';
  out.CLAUDE_CODE_OAUTH_TOKEN = token;
  return out;
}

export function claudeSubArgs(model) {
  return [
    '-p', ANSWER_INSTRUCTION,
    '--output-format', 'json',
    '--model', model || CLAUDE_SUB_MODEL,
    '--tools', 'Read',
    // --restricted confines Read to the working directory (the throwaway folder). Measured on
    // bof-01, 2 Dec 2026 (claude 2.1.331): without it, a bare "Read" allow rule read /etc/hostname;
    // with --restricted (and no broad allow rule) that read was refused while the folder's
    // pictures were still read correctly.
    '--restricted',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
  ];
}

const extFor = (mediaType) => (mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp' : 'jpg');

/**
 * req: { model, system, userText, images, signal? }  (maxOutputTokens/effort are not used)
 * deps: { spawn, fs, tmpdir, uuid, env, queue, kill, killMs }
 * returns { text, usage, stop, model }
 */
export async function callClaudeCode(req, deps = {}) {
  const env = deps.env || process.env;
  const queue = deps.queue || defaultQueue;
  if (state.signedOut) throw new WriterError('writer_unavailable', `${UNAVAILABLE_MSG}.`, 503);
  return queue.run(() => runClaude(req, deps, env), req.signal);
}

async function runClaude(req, deps, env) {
  const spawn = deps.spawn || nodeSpawn;
  const fs = deps.fs || fsPromises;
  const kill = deps.kill || ((pid, sig) => process.kill(pid, sig));
  const token = await readToken(env, fs);
  if (!token) {
    throw new WriterError('writer_unavailable', 'Claude subscription unavailable: the login token file is missing or empty on this server.', 503);
  }
  const model = req.model || CLAUDE_SUB_MODEL;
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
          kill(-child.pid, 'SIGKILL'); // whole process group
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      };
      const timer = setTimeout(() => {
        killGroup();
        done({ timedOut: true });
      }, deps.killMs || CLAUDE_CODE_KILL_MS);
      const onAbort = () => {
        killGroup();
        done({ aborted: true });
      };
      if (req.signal?.aborted) {
        done({ aborted: true });
        return;
      }
      try {
        child = spawn(claudeBin(env), claudeSubArgs(model), {
          cwd: dir,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: claudeSubEnv(env, token),
        });
      } catch {
        done({ spawnError: true });
        return;
      }
      req.signal?.addEventListener?.('abort', onAbort, { once: true });
      child.stdout?.on('data', (d) => {
        if (out.length < 2_000_000) out += d;
      });
      child.stderr?.on('data', (d) => {
        if (err.length < 200_000) err += d;
      });
      child.on('error', () => done({ spawnError: true }));
      child.on('close', (c) => done({ code: c }));
    });

    if (spawnError) {
      throw new WriterError('writer_unavailable', 'Claude subscription unavailable: the claude program could not be started on this server.', 503);
    }
    if (timedOut) throw new WriterError('timeout', `${LABEL} took too long to answer. Try again, or pick another writer.`, 504);
    if (aborted) throw new WriterError('cancelled', 'Cancelled.', 499);

    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    // Only error channels count: a successful answer is never scanned for login words.
    const errText = `${stderr}\n${json?.is_error ? json.result ?? '' : ''}`;
    const api401 = !!json?.is_error && /API Error:\s*401\b/.test(String(json.result ?? ''));
    if (api401 || ((json?.is_error || !json || code !== 0) && AUTH_RE.test(errText))) {
      state.signedOut = true;
      throw new WriterError('writer_unavailable', `${UNAVAILABLE_MSG}.`, 503);
    }
    if (!json || json.is_error || (code !== 0 && code !== null)) {
      throw new WriterError('provider_error', `${LABEL} returned an error. Try again, or pick another writer.`, 502);
    }
    const text = typeof json.result === 'string' ? json.result : '';
    // Belt and braces: if the answer somehow echoes the login token, it is never passed on.
    if (token && text.includes(token)) {
      throw new WriterError('provider_error', `${LABEL} returned an unusable answer. Try again, or pick another writer.`, 502);
    }
    if (!text.trim()) {
      throw new WriterError('provider_error', `${LABEL} returned an empty answer. Try again, or pick another writer.`, 502);
    }
    return { text, usage: usageOf(json), stop: 'ok', model: servedModel(json, model) };
  } finally {
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch {}
  }
}

/** The model that actually answered, from the CLI's modelUsage; the requested one if it was used or nothing is reported. */
export function servedModel(json, requested) {
  const used = Object.keys(json?.modelUsage || {});
  if (!used.length || used.some((m) => m === requested || m.startsWith(`${requested}-`) || m.startsWith(`${requested}[`))) return requested;
  return used[0];
}

function usageOf(json) {
  const u = json?.usage || {};
  const n = (x) => (Number.isFinite(x) ? x : 0);
  // The CLI counts cached input apart; together they are what the model read.
  const input = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
  return {
    input_tokens: Number.isFinite(u.input_tokens) ? input : null,
    output_tokens: Number.isFinite(u.output_tokens) ? u.output_tokens : null,
  };
}
