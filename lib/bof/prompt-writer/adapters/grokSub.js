// Grok via the unmodified Grok Build CLI (`grok -p`), on Haris's own grok.com membership.
//
// Why: a membership login has no per-call charge, where the xAI API key costs per write (Haris,
// 2 Dec 2026: free writers only). We only ever SPAWN the real binary; its login lives in its own
// ~/.grok/auth.json, which we read only to make sure an answer never echoes it back. It is never
// logged, returned, copied or put in an error message.
//
// Same shape as the Claude subscription adapter: a throwaway folder per call,
//   /tmp/bofgrok-<uuid>/TASK.md        full instructions (system + user text)
//   /tmp/bofgrok-<uuid>/picture-N.ext  the attached pictures
// started with cwd = that folder, detached, stdin ignored, whole process group killed on timeout.
//
// Measured on bof-01, 3 Dec 2026 (grok 1.0.92, grok.com login copied from the Mac):
//  - `--output-format json` puts the narration before each file read into `text` too, so we use
//    `streaming-json` (one event per line) and keep only the text after the last tool_call.
//    The `end` event carries stopReason, usage and modelUsage; cost fields are NOTIONAL on a
//    membership and are ignored. read_file read a PNG in the folder and described it.
//  - Grok's own --sandbox needs bubblewrap, which Ubuntu 24.04's AppArmor blocks for normal users,
//    so confinement is done with --deny rules instead: every path that is not on the way to the
//    task folder is denied (readDenyRules). With them, /etc/hostname, ~/.grok/auth.json, a file in
//    /tmp and ../ out of the folder were REFUSED; without them /etc/hostname was read (control).
//  - Not signed in: exit non-zero, stderr "Not signed in. ...", no JSON.
//  - grok 2.0.7 ("unified" channel) only signs in through Cursor and did not read this login, so
//    the server runs 1.0.92 and every call passes --no-auto-update.

import { spawn as nodeSpawn } from 'node:child_process';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WriterError } from '../errors.js';
import { createSubQueue, binExists } from './claudeCode.js';

export const GROK_SUB_KILL_MS = 170000; // inside the browser's 180 s wait
export const GROK_SUB_MODEL = 'grok-4.7';
export const GROK_SUB_ROOT = '/tmp';
export const GROK_SUB_PREFIX = 'bofgrok-';
// Measured on bof-01, 3 Dec 2026 (Auto, 7 pictures): medium thinking took 103-285 s, past the
// browser's 180 s wait; low took 65 s with every label still right. Studio's shared effort is not used.
export const GROK_SUB_EFFORT = 'low';
const LABEL = 'Grok (membership)';

const ANSWER_INSTRUCTION =
  'Read TASK.md in this folder with read_file and do the task it describes. Open every picture file it names with read_file. Reply with the tagged answer only.';
const AUTH_RE = /not signed in|not logged in|please (log|sign) ?in|unauthenticated|authentication (failed|required)|token (has )?(expired|been revoked)/i;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE/i;
// Anything that could re-route, re-bill or re-configure the CLI is dropped too.
const GROK_ROUTING = /^(GROK_|XAI_)/;
export const UNAVAILABLE_MSG = 'Grok membership login on this server has expired or been revoked';

const state = { signedOut: false };
let defaultQueue = createSubQueue();
export function resetGrokSubState() {
  state.signedOut = false;
  defaultQueue = createSubQueue();
}
export const grokSubSignedOut = () => state.signedOut;

export const grokBin = (env = process.env) => env.BOF_GROK_BIN || 'grok';
/**
 * Grok runs with its OWN settings folder (GROK_HOME), not ~/.grok: it holds only the membership
 * login and what Grok writes there itself. Codex re-check, 7 Dec 2026: a native ~/.grok config
 * could name a paid key in TOML forms a pattern misses, start its own MCP servers, or load rule
 * files before any read rule applies. A sealed folder that is checked against a fixed list before
 * every write closes all three. bof-01: /home/haris/.bof-grok (BOF_GROK_SUB_HOME overrides).
 */
export const grokSubHome = (env) => env.BOF_GROK_SUB_HOME || path.join(env.HOME || os.homedir(), '.bof-grok');
const authFile = (env) => path.join(grokSubHome(env), 'auth.json');

// What Grok 1.0.92 put in a fresh folder that held only auth.json (measured on bof-01, 7 Dec 2026).
export const SEALED_ENTRIES = new Set([
  'auth.json', 'auth.json.lock', 'agent_id', 'bundled', 'bundles', '.config-init.lock', 'config.toml', 'docs',
  'experiments_remote.json', 'installed-plugins', 'logs', 'managed_config.lock', '.metadata_version',
  'models_cache.json', 'models_cache.json.lock', 'README.md', 'sessions', 'settings_cache.json', 'worktrees.db',
]);
// The only config Grok writes there itself. Any other line (a key in any TOML spelling, an MCP
// server, extra rule folders, a plugin) stops the writer, so nothing is parsed or guessed.
export const SEALED_CONFIG_LINES = new Set([
  '[marketplace]', 'default_skills_installs_purged = true', 'official_marketplace_auto_installed = true',
  '[[marketplace.sources]]', 'name = "xAI Official"', 'git = "https://github.com/xai-org/plugin-marketplace.git"',
]);
// Read by every Grok whatever GROK_HOME says: rules, skills and settings that could not be switched off.
const OUTSIDE_SOURCES = ['/etc/grok'];

// Only "it is not there" counts as absent: any other error (no permission, a broken disk) refuses,
// because Grok may still reach a path we cannot list (Codex confirm pass N1, 7 Dec 2026).
const absent = (e) => e?.code === 'ENOENT';

/**
 * Why the sealed folder is not safe to run in, or null. Fails closed on anything unexpected.
 * Threat model: the attacker controls picture content (prompt injection), not a program running as
 * the server's own user. Such a program could already read Studio's keys and every writer's login,
 * so races on this folder from the same user are out of scope here, as for claude-sub and Gemini.
 */
export async function sealedHomeProblem(env, fs = fsPromises) {
  const home = grokSubHome(env);
  let names;
  try {
    names = await fs.readdir(home);
  } catch {
    return `its settings folder ${home} is missing`;
  }
  const extra = names.filter((n) => !SEALED_ENTRIES.has(n));
  if (extra.length) return `its settings folder has unexpected entries (${extra.slice(0, 5).join(', ')})`;
  try {
    const plugins = (await fs.readdir(path.join(home, 'installed-plugins'))).filter((n) => n !== 'registry.lock');
    if (plugins.length) return 'a plugin is installed in its settings folder';
  } catch (e) {
    if (!absent(e)) return 'its plugin folder could not be checked';
  }
  try {
    const text = String(await fs.readFile(path.join(home, 'config.toml'), 'utf8'));
    const odd = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !SEALED_CONFIG_LINES.has(l));
    if (odd.length) return 'its config.toml has a setting it should not (it could bill a paid key or load tools)';
  } catch (e) {
    if (!absent(e)) return 'its config.toml could not be checked';
  }
  for (const p of [...OUTSIDE_SOURCES, path.join(env.HOME || os.homedir(), '.agents')]) {
    try {
      await fs.lstat(p);
      return `${p} exists, and Grok would load it`;
    } catch (e) {
      if (!absent(e)) return `${p} could not be checked`;
    }
  }
  return null;
}

const CREDENTIAL_KEY = /^(key|api_key|access_token|refresh_token|id_token|token|secret)$/i;
/** The login's credential values only (not its issuer URL or names), so an answer that echoes one is refused. */
export async function loginSecrets(env, fs = fsPromises) {
  try {
    const out = [];
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'string' && CREDENTIAL_KEY.test(k) && v.length >= 16) out.push(v);
        else walk(v);
      }
    };
    walk(JSON.parse(String(await fs.readFile(authFile(env), 'utf8'))));
    return out;
  } catch {
    return [];
  }
}

/** Why the membership writer can't run, or null. */
export async function grokSubUnavailableReason(env, deps = {}) {
  if (state.signedOut) return UNAVAILABLE_MSG;
  if (!(await loginSecrets(env, deps.fs)).length) return 'Grok membership unavailable: Grok is not signed in on this server';
  const sealed = await sealedHomeProblem(env, deps.fs);
  if (sealed) return `Grok membership unavailable: ${sealed}`;
  if (!(deps.binExists || binExists)(grokBin(env), env)) return 'Grok membership unavailable: the grok program is not installed on this server';
  return null;
}

/** Child environment: no secrets and no GROK_/XAI_ variables (so XAI_API_KEY can never bill). */
export function grokSubEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v == null || SECRET_NAME.test(k) || GROK_ROUTING.test(k)) continue;
    out[k] = v;
  }
  out.GROK_HOME = grokSubHome(env);
  // Nothing from Claude Code or Cursor setups on this server (instructions, skills, hooks, MCP
  // servers, agents) is loaded into a write: set AFTER the scrub, so they always apply.
  for (const vendor of ['CLAUDE', 'CURSOR']) {
    for (const part of ['AGENTS', 'RULES', 'SKILLS', 'HOOKS', 'MCPS']) out[`GROK_${vendor}_${part}_ENABLED`] = 'false';
  }
  return out;
}

const esc = (c) => (/[[\]*?!\\{}]/.test(c) ? `[${c}]` : c);
/**
 * Deny rules that leave read_file only the path to `dir` and the folders under `keep` (a prefix
 * of the last folder's name). For each level, every name that does not start with the wanted
 * name is denied by prefix ("/[!t]*", "/t[!m]*", ...), plus names that continue past it.
 * Each pattern is denied as an entry and as a folder ("X" and "X/**"), and the home folder by name.
 */
export function readDenyRules(dir) {
  const parts = path.resolve(dir).split('/').filter(Boolean);
  // "~/" and "~user" spellings are matched literally (expanded only after the check): deny both.
  const rules = new Set(['Read(~/**)', 'Read(~*)', 'Read(~*/**)']);
  let base = '';
  parts.forEach((want) => {
    const lit = (s) => s.split('').map(esc).join('');
    const pats = [];
    // Names that leave the wanted name at some letter, names that run on past it, and names that
    // stop short of it (exact prefixes like "/t" or "/tmp/bofgrok-1234").
    for (let k = 0; k < want.length; k++) pats.push(`${lit(want.slice(0, k))}[!${want[k] === '!' ? '\\!' : want[k]}]*`);
    pats.push(`${lit(want)}?*`);
    for (let k = 1; k < want.length; k++) pats.push(lit(want.slice(0, k)));
    // Names starting with a dot are denied explicitly as well, in case "*" skips them.
    pats.push('.*');
    for (const p of pats) {
      rules.add(`Read(${base}/${p})`);
      rules.add(`Read(${base}/${p}/**)`);
    }
    base += `/${want}`;
  });
  return [...rules];
}

export function grokSubArgs(model, dir, effort) {
  // dontAsk refuses every tool call that needs approval; read_file is read-only and still runs.
  const args = [
    '-p', ANSWER_INSTRUCTION,
    '--output-format', 'streaming-json',
    '--model', model || GROK_SUB_MODEL,
    '--tools', 'read_file',
    '--disable-web-search',
    '--no-memory',
    '--no-subagents',
    '--no-plan',
    '--no-auto-update',
    '--max-turns', '16',
    ...(effort ? ['--reasoning-effort', effort] : []),
    '--permission-mode', 'dontAsk',
    // MCP meta-tools survive --tools: remove them, and no MCP tool may run at all. MEASURED (bof-01,
    // 7 Dec 2026): without --disallowed-tools search_tool still ran (empty list); with it, "NO_TOOL".
    '--disallowed-tools', 'search_tool,use_tool',
    '--deny', 'MCPTool(*)',
  ];
  // Only this run's own folder (full name, uuid included) is readable: not other runs' folders.
  for (const r of readDenyRules(dir)) args.push('--deny', r);
  return args;
}

const extFor = (mediaType) => (mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp' : 'jpg');

/**
 * req: { model, system, userText, images, signal? }
 * deps: { spawn, fs, root, uuid, env, queue, kill, killMs }
 * returns { text, usage, stop, model }
 */
export async function callGrokSub(req, deps = {}) {
  const env = deps.env || process.env;
  const queue = deps.queue || defaultQueue;
  if (state.signedOut) throw new WriterError('writer_unavailable', `${UNAVAILABLE_MSG}.`, 503);
  return queue.run(() => runGrok(req, deps, env), req.signal).catch((e) => {
    if (e?.code === 'busy') throw new WriterError('busy', `${LABEL} is busy with another prompt. Try again in a minute.`, 429);
    throw e;
  });
}

async function runGrok(req, deps, env) {
  const spawn = deps.spawn || nodeSpawn;
  const fs = deps.fs || fsPromises;
  const kill = deps.kill || ((pid, sig) => process.kill(pid, sig));
  const secrets = await loginSecrets(env, fs);
  if (!secrets.length) {
    throw new WriterError('writer_unavailable', 'Grok membership unavailable: Grok is not signed in on this server.', 503);
  }
  const sealed = await sealedHomeProblem(env, fs);
  if (sealed) throw new WriterError('writer_unavailable', `Grok membership unavailable: ${sealed}.`, 503);
  const model = req.model || GROK_SUB_MODEL;
  const dir = path.join(deps.root || GROK_SUB_ROOT, `${GROK_SUB_PREFIX}${(deps.uuid || randomUUID)()}`);
  try {
    await fs.mkdir(dir, { recursive: false, mode: 0o700 });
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
          kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      };
      const timer = setTimeout(() => {
        killGroup();
        done({ timedOut: true });
      }, deps.killMs || GROK_SUB_KILL_MS);
      const onAbort = () => {
        killGroup();
        done({ aborted: true });
      };
      if (req.signal?.aborted) {
        done({ aborted: true });
        return;
      }
      try {
        child = spawn(grokBin(env), grokSubArgs(model, dir, env.BOF_GROK_SUB_EFFORT || GROK_SUB_EFFORT), {
          cwd: dir,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: grokSubEnv(env),
        });
      } catch {
        done({ spawnError: true });
        return;
      }
      req.signal?.addEventListener?.('abort', onAbort, { once: true });
      let partial = '';
      child.stdout?.on('data', (d) => {
        const lines = (partial + d).split('\n');
        partial = lines.pop();
        for (const line of lines) if (keepLine(line) && out.length < 2_000_000) out += `${line}\n`;
        if (partial.length > 50_000_000) partial = ''; // a runaway line is dropped, never buffered
      });
      const flush = () => {
        if (keepLine(partial) && out.length < 2_000_000) out += partial;
        partial = '';
      };
      child.stdout?.on('end', flush);
      child.stderr?.on('data', (d) => {
        if (err.length < 200_000) err += d;
      });
      child.on('error', () => done({ spawnError: true }));
      child.on('close', (c) => {
        flush(); // a last line with no newline still counts
        done({ code: c });
      });
    });

    if (spawnError) {
      throw new WriterError('writer_unavailable', 'Grok membership unavailable: the grok program could not be started on this server.', 503);
    }
    if (timedOut) throw new WriterError('timeout', `${LABEL} took too long to answer. Try again, or pick another writer.`, 504);
    if (aborted) throw new WriterError('cancelled', 'Cancelled.', 499);

    const json = parseStream(stdout);
    // Only error channels count: a successful answer is never scanned for login words.
    if ((!json || code !== 0) && AUTH_RE.test(stderr)) {
      state.signedOut = true;
      throw new WriterError('writer_unavailable', `${UNAVAILABLE_MSG}.`, 503);
    }
    const stop = json?.stopReason;
    if (!json || json.error || (code !== 0 && code !== null) || stop !== 'end_turn') {
      throw new WriterError('provider_error', `${LABEL} returned an error. Try again, or pick another writer.`, 502);
    }
    const text = typeof json.text === 'string' ? json.text : '';
    // Belt and braces: an answer that echoes any part of the login is never passed on.
    if (secrets.some((s) => text.includes(s) || text.includes(s.slice(0, 24)))) {
      throw new WriterError('provider_error', `${LABEL} returned an unusable answer. Try again, or pick another writer.`, 502);
    }
    if (!text.trim()) {
      throw new WriterError('provider_error', `${LABEL} returned an empty answer. Try again, or pick another writer.`, 502);
    }
    return { text, usage: usageOf(json), stop: 'ok', model: servedModel(json, model) };
  } finally {
    // Grok keeps a session per working folder; each write's folder is new, so remove its session too.
    // A failed removal is logged (no paths beyond these two, nothing secret), never silent.
    for (const p of [dir, path.join(grokSubHome(env), 'sessions', encodeURIComponent(dir))]) {
      try {
        await fs.rm(p, { recursive: true, force: true });
      } catch (e) {
        console.warn(`grok-sub: could not remove ${p}: ${e?.code || 'error'}`);
      }
    }
  }
}

// Grok's tool results echo every picture as base64 (many MB): only these events are kept.
const KEEP = /^\{"type":"(text|tool_call|end|error)"/;
export const keepLine = (line) => KEEP.test(String(line || '').trimStart());

/**
 * The run's streaming-json lines -> { text, stopReason, usage, modelUsage, error } or null when
 * there is no end/error line. Only the text after the LAST tool call is the answer: Grok narrates
 * ("I'll read TASK.md ...") before and between its file reads.
 */
export function parseStream(stdout) {
  let text = '';
  let end = null;
  let error = null;
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'tool_call') text = '';
    else if (ev.type === 'text' && typeof ev.data === 'string') text += ev.data;
    else if (ev.type === 'end') end = ev;
    else if (ev.type === 'error') error = ev;
  }
  if (!end && !error) return null;
  const src = end || error;
  return { text, stopReason: end?.stopReason, usage: src.usage, modelUsage: src.modelUsage, error: error ? true : !!end?.error };
}

/** The model that answered. The CLI reports e.g. "grok-4.7-build" for grok-4.7: that counts as asked. */
export function servedModel(json, requested) {
  const used = Object.keys(json?.modelUsage || {});
  if (!used.length || used.some((m) => m === requested || m.startsWith(`${requested}-`))) return requested;
  return used[0];
}

function usageOf(json) {
  const u = json?.usage || {};
  const n = (x) => (Number.isFinite(x) ? x : 0);
  const input = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
  return {
    input_tokens: Number.isFinite(u.input_tokens) ? input : null,
    output_tokens: Number.isFinite(u.output_tokens) ? u.output_tokens : null,
  };
}
