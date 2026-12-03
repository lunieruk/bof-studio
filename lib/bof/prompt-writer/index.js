// The prompt writer: validate, load pictures, build the task, check caps, call one writer,
// parse, assemble, price, log. Everything external (SDK client, fetch, spawn, fs, clock) is
// injected through `deps` with real defaults, so unit tests run with no node_modules.
// Nothing here imports next/*.

import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { WriterError } from './errors.js';
import { loadImages, MAX_PICTURES } from './images.js';
import { loadRulebook, RULEBOOK_VERSION } from './rulebook.js';
import { buildStylistTask, buildWriteTask, BRIEF_VERSION } from './briefs.js';
import {
  FIXED_BLOCKS_VERSION, parseStylistTags, assembleStylistPrompt, cleanWritePrompt, parseWriteNote,
} from './fixedBlocks.js';
import {
  AUTO_VERSION, MAX_AUTO_PICTURES, AUTO_MEASURED_MODELS, unmeasuredWarning,
  buildAutoTask, parseAutoTags, assembleAutoPrompt, parsePictureOverrides, clashAdvice,
} from './autoLabel.js';
import {
  CHANGE_VERSION, MAX_CHANGE_CHARS, MAX_CHANGE_PROMPT_CHARS, buildChangeTask, checkPictureRefs, changedSentences,
} from './change.js';
import {
  getPrices, perCallCapUsd, dailyCapUsd, estimateInputTokens, maxOutputTokensFor, costUsd, createLedger,
} from './cost.js';
import { callClaude, CLAUDE_TIMEOUT_MS } from './adapters/claude.js';
import { callGrok, GROK_TIMEOUT_MS } from './adapters/grok.js';
import {
  callGemini, checkAgy, agySignedOut, createAgyQueue, DEFAULT_AGY_MODEL, DEFAULT_AGY_DAILY_MAX, AGY_KILL_MS,
} from './adapters/gemini.js';
import {
  callClaudeCode, claudeSubUnavailableReason, createSubQueue, CLAUDE_SUB_MODEL,
} from './adapters/claudeCode.js';
import { callGrokSub, grokSubUnavailableReason, GROK_SUB_MODEL } from './adapters/grokSub.js';

export const MAX_BRIEF_CHARS = 4000;
export const MAX_FACE_NAME = 40;
export const LOG_NAME = 'prompt-writer-log.jsonl';
const PALE = /\b(cream|white|ivory|beige|oat(meal)?|light gr[ae]y|pastel)\b/i;

const CLAUDE_LABELS = { 'claude-opus-5-5': 'Claude Opus 5.5', 'claude-sonnet-5-5': 'Claude Sonnet 5.5' };

const writerLabel = (writer) => ({ claude: 'Claude', 'claude-sub': 'Claude (subscription)', 'grok-sub': 'Grok (membership)', grok: 'Grok', gemini: 'Gemini' })[writer] || writer;

// claude-sub runs on Haris's Claude Max login: never priced (even though its model has an API
// price), never held against the API daily cap or the per-call cap.
const SUBSCRIPTION_NOTE = 'Claude Max subscription, no per-call charge';
// grok-sub runs on Haris's grok.com membership: never priced either.
const MEMBERSHIP_NOTE = 'Grok membership, no per-call charge';
const PLAN_WRITERS = new Set(['claude-sub', 'grok-sub']);
const planNote = (id) => (id === 'claude-sub' ? SUBSCRIPTION_NOTE : id === 'grok-sub' ? MEMBERSHIP_NOTE : 'Antigravity plan, no per-call charge');

function catalogue(env) {
  const list = [
    { id: 'claude', model: 'claude-opus-5-5', label: CLAUDE_LABELS['claude-opus-5-5'] },
    { id: 'claude', model: 'claude-sonnet-5-5', label: CLAUDE_LABELS['claude-sonnet-5-5'] },
    { id: 'grok', model: 'grok-4.7', label: 'Grok 4.7' },
    { id: 'gemini', model: env.BOF_AGY_MODEL || DEFAULT_AGY_MODEL, label: 'Gemini (Antigravity)' },
  ];
  // Claude Code CLI on Haris's own Max login; hidden until switched on.
  if (env.BOF_CLAUDE_SUB_ENABLED === '1') {
    list.push({ id: 'claude-sub', model: CLAUDE_SUB_MODEL, label: 'Claude Opus 5.5 (your subscription)' });
  }
  // Grok Build CLI on Haris's own grok.com login; hidden until switched on.
  if (env.BOF_GROK_SUB_ENABLED === '1') {
    list.push({ id: 'grok-sub', model: GROK_SUB_MODEL, label: 'Grok 4.7 (your membership)' });
  }
  // BOF_PROMPT_FREE_LABELS=1 puts what each writer costs in its name (Haris, 2 Dec 2026: free ones only).
  if (env.BOF_PROMPT_FREE_LABELS === '1') {
    for (const e of list) {
      if (e.id === 'claude-sub') e.label = 'Claude Opus 5.5 · your Max plan (free)';
      else if (e.id === 'grok-sub') e.label = 'Grok 4.7 · your Grok membership (free)';
      else if (e.id === 'gemini') e.label = 'Gemini · Antigravity plan (free)';
      else e.label = `${e.label} · pay per use`;
    }
  }
  // BOF_PROMPT_HIDDEN_WRITERS hides writers from the menu AND refuses them on the server, so a
  // saved browser choice cannot reach them. Comma list of writer ids ("claude,grok") or
  // id:model ("claude:claude-sonnet-5-5"). Reversible: clear the line and restart.
  const hidden = String(env.BOF_PROMPT_HIDDEN_WRITERS || '').split(',').map((x) => x.trim()).filter(Boolean);
  const shown = list.filter((e) => !hidden.includes(e.id) && !hidden.includes(`${e.id}:${e.model}`));
  // BOF_PROMPT_DEFAULT_WRITER names the default writer id (its first model); unknown -> the first shown.
  const want = env.BOF_PROMPT_DEFAULT_WRITER;
  // Grok switched off is not shown, so it can never be the default.
  const usable = shown.filter((e) => !(e.id === 'grok' && env.BOF_GROK_ENABLED !== '1'));
  const def = (want && usable.find((e) => e.id === want)) || usable[0];
  if (def) def.default = true;
  // With the free-only menu on, the default leads it; otherwise today's order is kept.
  const tidy = hidden.length > 0 || env.BOF_PROMPT_FREE_LABELS === '1';
  return def && tidy ? [def, ...shown.filter((e) => e !== def)] : shown;
}

// ---------- availability ----------
let agyCache = { at: 0, ok: false };
export function resetAvailabilityCache() {
  agyCache = { at: 0, ok: false };
}

/** Why a writer can't be used right now, or null when it can. Never reveals a key value. */
async function unavailableReason(entry, deps, env) {
  if (entry.id === 'claude') {
    return env.ANTHROPIC_API_KEY ? null : 'Claude unavailable: ANTHROPIC_API_KEY is not set on this server';
  }
  if (entry.id === 'claude-sub') {
    if (env.BOF_CLAUDE_SUB_ENABLED !== '1') return 'Claude subscription writer is switched off on this server';
    return claudeSubUnavailableReason(env, deps.claudeSubAvailabilityDeps || {});
  }
  if (entry.id === 'grok-sub') {
    if (env.BOF_GROK_SUB_ENABLED !== '1') return 'Grok membership writer is switched off on this server';
    return grokSubUnavailableReason(env, deps.grokSubAvailabilityDeps || {});
  }
  if (entry.id === 'grok') {
    if (env.BOF_GROK_ENABLED !== '1') return 'Grok is switched off on this server until it has been proven';
    return env.XAI_API_KEY ? null : 'Grok unavailable: XAI_API_KEY is not set on this server';
  }
  if (entry.id === 'gemini') {
    if (env.BOF_GEMINI_ENABLED !== '1') return 'Gemini is switched off on this server until its safety test has passed';
    if (agySignedOut()) return 'Gemini unavailable: Antigravity signed out on this server';
    const now = (deps.now || Date.now)();
    if (now - agyCache.at > 60000) {
      const ok = await (deps.checkAgy || checkAgy)({ env, spawn: deps.spawn });
      agyCache = { at: now, ok };
    }
    return agyCache.ok ? null : 'Gemini unavailable: agy is not installed on this server';
  }
  return 'Unknown writer';
}

/** GET: the picker list. Grok is left out entirely until BOF_GROK_ENABLED=1 (R16). */
export async function listWriters(deps = {}) {
  const env = deps.env || process.env;
  const writers = [];
  for (const entry of catalogue(env)) {
    if (entry.id === 'grok' && env.BOF_GROK_ENABLED !== '1') continue;
    const reason = await unavailableReason(entry, deps, env);
    const w = { id: entry.id, model: entry.model, label: entry.label, available: reason === null };
    if (entry.default) w.default = true;
    if (reason) w.reason = reason;
    writers.push(w);
  }
  return { writers, caps: { per_call_usd: perCallCapUsd(env), daily_usd: dailyCapUsd(env) } };
}

/** Cross-site guard (R13): block when Sec-Fetch-Site is present and not same-origin / none. */
export function isCrossSite(headers) {
  const get = (k) => (typeof headers?.get === 'function' ? headers.get(k) : headers?.[k]);
  const v = get('sec-fetch-site');
  return !!v && v !== 'same-origin' && v !== 'none';
}

// ---------- request validation ----------
function validate(req, env) {
  const bad = (m) => new WriterError('bad_request', m, 400);
  if (!req || typeof req !== 'object') throw bad('The request was not understood.');
  const mode = req.mode;
  const target = req.target;
  if (mode !== 'write' && mode !== 'stylist' && mode !== 'auto') throw bad('Unknown mode. Use Write or Stylist.');
  if (target !== 'image' && target !== 'video') throw bad('Unknown target. Use image or video.');
  if (mode === 'stylist' && target === 'video') throw bad('The Stylist works for images only.');
  if (mode === 'auto' && target === 'video') throw bad('Auto works for images only.');
  const cat = catalogue(env);
  const candidates = cat.filter((e) => e.id === (req.writer || cat.find((e2) => e2.default)?.id));
  if (!candidates.length) throw bad('Unknown writer.');
  // Gemini's model comes from BOF_AGY_MODEL on the server, not from the browser.
  const entry = candidates[0].id === 'gemini'
    ? candidates[0]
    : req.model
      ? candidates.find((e) => e.model === req.model)
      : candidates.find((e) => e.default) || candidates[0];
  if (!entry) throw bad('Unknown model for that writer.');
  const brief = req.brief == null ? '' : req.brief;
  if (typeof brief !== 'string') throw bad('The brief must be text.');
  if (brief.length > MAX_BRIEF_CHARS) throw bad(`The brief is too long (max ${MAX_BRIEF_CHARS} characters).`);
  const urls = req.image_urls == null ? [] : req.image_urls;
  if (!Array.isArray(urls) || urls.some((u) => typeof u !== 'string')) throw bad('The picture list was not understood.');
  const modelNameEarly = String(req.model_name || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 100).trim();
  if (req.change != null) return validateChange(req.change, { mode, target, entry, brief: brief.trim(), urls, modelName: modelNameEarly, bad });
  if (mode === 'auto') {
    // Auto never slices: every attached picture is labelled or the request is refused.
    if (urls.length > MAX_AUTO_PICTURES) {
      throw bad(`Auto reads at most ${MAX_AUTO_PICTURES} pictures, the most the image model takes. Remove ${urls.length - MAX_AUTO_PICTURES}.`);
    }
    if (urls.length === 0) throw bad('Auto labels the attached pictures: attach at least one, or use Write.');
    // The generator drops repeated links (providers.js de-dupes images_list), which would shift every
    // later @image number, so a repeat is refused rather than numbered.
    if (new Set(urls).size !== urls.length) throw bad('The same picture is attached twice. Remove one and press Write prompt again.');
  } else if (urls.length > MAX_PICTURES) throw bad(`At most ${MAX_PICTURES} pictures can be sent to the prompt writer.`);
  if (!brief.trim() && urls.length === 0) throw bad('Type what you want first, or attach a picture.');
  const modelName = String(req.model_name || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 100).trim();
  // face_picture: the app already knows which attached picture is Chelsea's face (1-based).
  let facePicture = null;
  if (req.face_picture != null) {
    if (mode === 'write') throw bad('A face picture only applies to the Stylist.');
    const n = req.face_picture;
    if (mode === 'auto') {
      if (!Number.isInteger(n) || n < 1 || n > urls.length) throw bad(`The face picture must be one of the attached pictures (1 to ${urls.length}).`);
    } else {
      const sent = Math.min(urls.length, 2); // the Stylist shows the writer the first two pictures
      if (!Number.isInteger(n) || n < 1 || n > sent) throw bad(`The face picture must be picture 1${sent > 1 ? ' or 2' : ''}, one the prompt writer is shown.`);
    }
    facePicture = n;
  }
  // face_name: the persona's display name for the writer's wording. Default "Chelsea" (today's text).
  let faceName = 'Chelsea';
  if (req.face_name != null && req.face_name !== '') {
    // Lenient: a persona name never blocks a write. Too long is cut; no usable letters falls back to a neutral word.
    const raw = typeof req.face_name === 'string' ? req.face_name : '';
    const clean = raw.replace(/[^\p{L} '\u2019-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, MAX_FACE_NAME).trim();
    faceName = /\p{L}/u.test(clean) ? clean : 'the persona';
  }
  // room_picture: the app already knows which attached picture is the room (1-based).
  let roomPicture = null;
  if (req.room_picture != null) {
    if (mode === 'write') throw bad('A room picture only applies to the Stylist and Auto.');
    const n = req.room_picture;
    if (!Number.isInteger(n) || n < 1 || n > urls.length) throw bad(`The room picture must be one of the attached pictures (1 to ${urls.length}).`);
    if (n === facePicture) throw bad('The room picture and the face picture cannot be the same picture.');
    roomPicture = n;
  }
  return { mode, target, entry, brief: brief.trim(), urls, modelName, facePicture, faceName, roomPicture };
}

/** "Change it": the prompt as it is now plus what Haris wants changed. Pictures are optional. */
function validateChange(change, { mode, target, entry, brief, urls, modelName, bad }) {
  if (typeof change !== 'object' || Array.isArray(change)) throw bad('The change was not understood.');
  const ask = typeof change.ask === 'string' ? change.ask.trim() : '';
  const prompt = typeof change.prompt === 'string' ? change.prompt.trim() : '';
  if (!ask) throw bad('Say what you want changed first.');
  if (ask.length > MAX_CHANGE_CHARS) throw bad(`The change is too long (max ${MAX_CHANGE_CHARS} characters).`);
  if (!prompt) throw bad('There is no prompt to change yet. Write one first.');
  if (prompt.length > MAX_CHANGE_PROMPT_CHARS) throw bad(`The prompt is too long to change (max ${MAX_CHANGE_PROMPT_CHARS} characters).`);
  const max = mode === 'auto' ? MAX_AUTO_PICTURES : MAX_PICTURES;
  if (urls.length > max) throw bad(`At most ${max} pictures can be sent with a change.`);
  return { mode, target, entry, brief, urls, modelName, facePicture: null, faceName: 'Chelsea', roomPicture: null, change: { ask, prompt } };
}

// ---------- logging ----------
function logLine(entry) {
  return `${JSON.stringify(entry)}\n`;
}

let singleton = null;
async function mediaDir(deps) {
  if (deps.mediaDir) return deps.mediaDir;
  const mod = await import('../providers.js');
  return mod.MEDIA_DIR;
}

/** Process-wide state: daily ledger seeded from the log, and the agy queue. */
async function getState(deps, env) {
  if (deps.ledger) return { ledger: deps.ledger, queue: deps.queue, subQueue: deps.subQueue };
  // Share one promise so two first calls after a restart can't build two ledgers/queues.
  if (!singleton) singleton = buildState(deps, env);
  return singleton;
}
async function buildState(deps, env) {
  const ledger = createLedger({ dailyCap: dailyCapUsd(env) });
  const queue = createAgyQueue({ dailyMax: Number(env.BOF_AGY_DAILY_MAX) || DEFAULT_AGY_DAILY_MAX });
  const subQueue = createSubQueue();
  try {
    const dir = await mediaDir(deps);
    const text = await (deps.fs || fsPromises).readFile(path.join(dir, LOG_NAME), 'utf8');
    const rows = text.split('\n').filter(Boolean).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
    ledger.seed(rows);
    const today = new Date().toISOString().slice(0, 10);
    queue.seedUsed(rows.filter((r) => r.writer === 'gemini' && r.code == null && String(r.time).slice(0, 10) === today).length);
  } catch {
    // no log yet
  }
  return { ledger, queue, subQueue };
}
export function resetState() {
  singleton = null;
}

// ---------- one writer call: caps, adapter, price, refusal/truncation ----------
async function callWriter({ entry, task, images, req, deps, env, noteSpend, retry = 'Press Redo, or shorten the brief.' }) {
  // Caps (R6): reserve the per-call cap against today's total, settle with the real cost.
  const prices = getPrices(env);
  const capUsd = perCallCapUsd(env);
  const inputTokens = estimateInputTokens(task.system.length + task.userText.length, images.length);
  const priced = !PLAN_WRITERS.has(entry.id) && !!prices[entry.model];
  const maxOutputTokens = maxOutputTokensFor({ model: priced ? entry.model : null, inputTokens, capUsd, prices });
  const { ledger, queue, subQueue } = await getState(deps, env);
  const reservation = priced ? ledger.reserve(capUsd) : null;

  const adapterReq = {
    model: entry.model,
    system: task.system,
    userText: task.userText,
    images,
    maxOutputTokens,
    effort: env.BOF_PROMPT_EFFORT || 'medium',
    signal: req.signal,
  };

  let result;
  try {
    if (entry.id === 'claude') {
      result = await (deps.callClaude || callClaude)({ ...adapterReq, timeoutMs: CLAUDE_TIMEOUT_MS }, deps.claudeDeps || { env });
    } else if (entry.id === 'grok') {
      result = await (deps.callGrok || callGrok)({ ...adapterReq, timeoutMs: GROK_TIMEOUT_MS }, deps.grokDeps || { env, fetch: deps.fetch });
    } else if (entry.id === 'grok-sub') {
      result = await (deps.callGrokSub || callGrokSub)(adapterReq, deps.grokSubDeps || { env });
    } else if (entry.id === 'claude-sub') {
      result = await (deps.callClaudeCode || callClaudeCode)(adapterReq, deps.claudeSubDeps || { env, queue: subQueue });
    } else {
      result = await (deps.callGemini || callGemini)(adapterReq, deps.geminiDeps || { env, queue });
    }
  } catch (err) {
    // A timeout may still be billed by the provider: keep the hold counted
    // against today's cap instead of releasing it.
    if (reservation != null && err?.code !== 'timeout') ledger.release(reservation);
    throw err;
  }

  // Price from the model that actually answered (a refusal fallback may have run).
  const served = result.model || entry.model;
  const priceModel = prices[served] ? served : entry.model;
  const cost_usd = priced ? costUsd({ model: priceModel, usage: result.usage, prices }) : null;
  if (reservation != null) ledger.settle(reservation, cost_usd);
  noteSpend(cost_usd, result.usage);

  const label = writerLabel(entry.id);
  if (result.stop === 'refusal') {
    throw new WriterError('refusal', `${label} declined to write this prompt. Reword it or pick another writer.`, 422);
  }
  if (result.stop === 'truncated') {
    throw new WriterError('truncated', `${label}'s answer was cut off before it finished. ${retry}`, 502);
  }

  return { result, served, priceModel, cost_usd, priced, label };
}

// ---------- "Change it" ----------
async function runChange({ req, deps, env, t0, noteSpend, mode, target, entry, brief, urls, modelName, change, loadDeps }) {
  const now = deps.now || Date.now;
  const images = await (deps.loadImages || loadImages)(urls, loadDeps);
  let rulebookText = null;
  if (mode === 'stylist' || mode === 'auto') rulebookText = (await loadRulebook(deps.rulebookDeps)).text;
  const task = buildChangeTask({ prompt: change.prompt, ask: change.ask, brief, target, mode, modelName, pictureCount: urls.length, rulebookText });
  const { result, served, priceModel, cost_usd, priced, label } = await callWriter({ entry, task, images, req, deps, env, noteSpend, retry: 'Press Change again, or say the change more briefly.' });

  const prompt = cleanWritePrompt(result.text);
  if (!prompt) throw new WriterError('bad_format', `${label} did not return a changed prompt. Press Change again.`, 502, { raw: result.text });
  const warnings = [];
  const refs = checkPictureRefs(change.prompt, prompt, { strict: mode === 'stylist' || mode === 'auto' });
  if (refs) warnings.push(refs);
  const advice = [];
  const note = parseWriteNote(result.text);
  if (note) advice.push(note);
  if (entry.id === 'claude' && served !== entry.model) {
    advice.push(`Claude's backup model answered (${served}) because ${CLAUDE_LABELS[entry.model] || entry.model} declined.`);
  }
  let cost_note;
  if (!priced) cost_note = planNote(entry.id);
  else if (priceModel !== served) cost_note = `estimated at ${entry.model} price (${served} price unknown)`;
  else cost_note = entry.id === 'grok' ? 'list price (unverified)' : 'list price';
  return {
    ok: true,
    change: true,
    // A picture reference moved: Haris looks before it goes in the box (same fail-closed rule as Auto).
    needs_check: !!refs,
    changed: changedSentences(change.prompt, prompt),
    unchanged: prompt === change.prompt,
    mode,
    target,
    writer: entry.id,
    model: served,
    prompt,
    notes: null,
    warnings: [...warnings, ...advice],
    usage: result.usage,
    cost_usd,
    cost_note,
    ms: now() - t0,
    change_version: CHANGE_VERSION,
  };
}

// ---------- main ----------
export async function writePrompt(req, deps = {}) {
  const env = deps.env || process.env;
  const now = deps.now || Date.now;
  const t0 = now();
  const log = { time: new Date(t0).toISOString(), mode: req?.mode, target: req?.target, writer: req?.writer, model: req?.model, picture_count: Array.isArray(req?.image_urls) ? req.image_urls.length : 0, brief: typeof req?.brief === 'string' ? req.brief : null };
  if (typeof req?.change?.ask === 'string') {
    log.change = req.change.ask.slice(0, MAX_CHANGE_CHARS);
    // The prompt that was changed, so a change can be replayed from the log.
    if (typeof req.change.prompt === 'string') log.change_from = req.change.prompt.slice(0, MAX_CHANGE_PROMPT_CHARS);
  }
  let cost = null;
  let tokens = null;
  try {
    const out = await run(req, deps, env, t0, log, (c, u) => { cost = c; tokens = u; });
    await appendLog(deps, { ...log, tokens: out.usage, cost_usd: out.cost_usd, ms: out.ms, code: null, prompt: out.prompt });
    return out;
  } catch (err) {
    const code = err instanceof WriterError ? err.code : 'internal';
    await appendLog(deps, { ...log, tokens, cost_usd: cost, ms: now() - t0, code, prompt: null });
    throw err;
  }
}

async function appendLog(deps, entry) {
  try {
    const dir = await mediaDir(deps);
    const fs = deps.fs || fsPromises;
    await fs.mkdir(dir, { recursive: true });
    await fs.appendFile(path.join(dir, LOG_NAME), logLine(entry));
  } catch {
    // logging must never break a request
  }
}

async function run(req, deps, env, t0, log, noteSpend) {
  const now = deps.now || Date.now;
  const { mode, target, entry, brief, urls, modelName, facePicture, faceName, roomPicture, change } = validate(req, env);
  log.writer = entry.id;
  log.model = entry.model;

  const reason = await unavailableReason(entry, deps, env);
  if (reason) throw new WriterError('writer_unavailable', `${reason}.`, 503);

  // Pictures: the Stylist shows the writer only the first two.
  // Auto shows every picture (validate() already capped it at MAX_AUTO_PICTURES).
  const toLoad = mode === 'stylist' ? urls.slice(0, roomPicture ? Math.max(3, roomPicture) : 2) : urls;
  const loadDeps = { env, fetch: deps.fetch, loadSharp: deps.loadSharp };
  if (mode === 'auto') loadDeps.max = MAX_AUTO_PICTURES;
  if (change) return runChange({ req, deps, env, t0, noteSpend, mode, target, entry, brief, urls: toLoad, modelName, change, loadDeps });
  const images = await (deps.loadImages || loadImages)(toLoad, loadDeps);

  let task;
  let overrides = {};
  const shown = urls.map((_, i) => i + 1);
  if (mode === 'auto') {
    const rb = await loadRulebook(deps.rulebookDeps);
    overrides = parsePictureOverrides(brief);
    task = buildAutoTask({ brief, shown, rulebookText: rb.text, facePicture, overrides, faceName, roomPicture });
  } else if (mode === 'stylist') {
    const rb = await loadRulebook(deps.rulebookDeps);
    task = buildStylistTask({ brief, pictureCount: urls.length, rulebookText: rb.text, facePicture, faceName, roomPicture });
  } else {
    task = buildWriteTask({ brief, target, modelName, pictureCount: urls.length });
  }

  const { result, served, priceModel, cost_usd, priced, label } = await callWriter({ entry, task, images, req, deps, env, noteSpend });

  const warnings = [];
  let prompt;
  let notes = null;
  let auto = null;
  const autoAdvice = [];
  if (mode === 'auto') {
    const tags = parseAutoTags(result.text);
    auto = assembleAutoPrompt({ tags, shown, facePicture, overrides, raw: result.text, faceName, roomPicture });
    prompt = auto.prompt;
    warnings.push(...auto.warnings);
    notes = {
      recipe: tags.recipe, colour_word: tags.colour_word, pieces: tags.pieces,
      self_check: tags.self_check, eye_checks: tags.eye_checks,
    };
    if (auto.defaultSetting && tags.colour_word && PALE.test(tags.colour_word)) {
      // Styling advice, not doubt about the picture numbers: shown, but does not hold the result.
      autoAdvice.push('Pale outfit: the rulebook says a warmer room; the setting is fixed to the white bedroom.');
    }
    // Clashing pieces (Haris, 2 Dec 2026): one comment, advice only; every piece stays on her.
    const clash = clashAdvice(tags.clash);
    if (clash) autoAdvice.push(clash);
    // Measured per writer route AND model: the same model through another route is unmeasured.
    if (!AUTO_MEASURED_MODELS.includes(`${entry.id}:${served}`)) {
      warnings.push(unmeasuredWarning((entry.id === 'claude' && CLAUDE_LABELS[served]) || entry.label || served));
    }
    // Roles only (no image data) so labelling can be audited from the log.
    log.auto_pictures = auto.pictures.map((p) => ({ n: p.n, role: p.role, label: p.label }));
  } else if (mode === 'stylist') {
    const tags = parseStylistTags(result.text);
    const assembled = assembleStylistPrompt({
      slots: tags, rolesText: tags.picture_roles, pictureCount: urls.length, raw: result.text, facePicture, faceName, roomPicture,
    });
    prompt = assembled.prompt;
    warnings.push(...assembled.warnings);
    notes = {
      recipe: tags.recipe, colour_word: tags.colour_word, pieces: tags.pieces,
      self_check: tags.self_check, eye_checks: tags.eye_checks,
    };
    if (!roomPicture && tags.colour_word && PALE.test(tags.colour_word)) {
      warnings.push('Pale outfit: the rulebook says a warmer room; the setting is fixed to the white bedroom.');
    }
  } else {
    prompt = cleanWritePrompt(result.text);
    if (!prompt) throw new WriterError('bad_format', `${label} did not return a prompt. Press Redo.`, 502, { raw: result.text });
    const note = parseWriteNote(result.text);
    if (note) warnings.push(note);
  }
  if (entry.id === 'claude' && served !== entry.model) {
    warnings.push(`Claude's backup model answered (${served}) because ${CLAUDE_LABELS[entry.model] || entry.model} declined.`);
  }

  let cost_note;
  if (!priced) cost_note = planNote(entry.id);
  else if (priceModel !== served) cost_note = `estimated at ${entry.model} price (${served} price unknown)`;
  else cost_note = entry.id === 'grok' ? 'list price (unverified)' : 'list price';

  const autoFields = auto
    ? { pictures: auto.pictures, auto_version: AUTO_VERSION, needs_check: warnings.length > 0 }
    : {};
  warnings.push(...autoAdvice);
  return {
    ok: true,
    ...autoFields,
    mode,
    target,
    writer: entry.id,
    model: served,
    prompt,
    notes,
    warnings,
    usage: result.usage,
    cost_usd,
    cost_note,
    ms: now() - t0,
    rulebook_version: RULEBOOK_VERSION,
    fixed_blocks_version: FIXED_BLOCKS_VERSION,
    brief_version: BRIEF_VERSION,
  };
}

export { WriterError };
