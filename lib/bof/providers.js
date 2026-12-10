// BOF Studio provider layer: replaces the Muapi backend.
//
// The studio UI still speaks the Muapi request shape (POST /api/api/v1/<endpoint>,
// then poll /api/api/v1/predictions/<id>/result). This module answers those calls
// with VidLab first and kie.ai as the fallback, and saves every finished file to
// local disk so links never expire (VidLab output links last ~6 hours).
//
// Keys come from the server environment only (VIDLAB_API_KEY, KIE_API_KEY);
// the browser never sees them.

import { promises as fs } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ProviderError } from './errors.js';
import { createWavespeed, normaliseCap } from './wavespeed.js';
import { createFal } from './fal.js';
import { createCodexImage } from './codex-image.js';
import { createFavouriteStore } from './catalogue/favourites.js';
import {
  OMNI_ENDPOINT, OMNI_KIE_MODEL, submitOmni, parseOmniPayload, omniFingerprint, UNCERTAIN_MESSAGE,
  createJobRecord, readJob, updateJob, listJobs, findRecentDuplicate, removeJob, ownerStamp, ownerAlive, OWNER_GONE_MESSAGE, persistJob,
} from './omni.js';

const VIDLAB = 'https://vidlab.ai';
const KIE = 'https://api.kie.ai/api/v1';

export const MEDIA_DIR = process.env.BOF_STUDIO_MEDIA_DIR || path.join(process.cwd(), '.bof-media');
// Hard cap per generation, in USD. VidLab refuses a job that would cost more.
// A missing, zero or non-numeric value means 3, never "no cap".
const MAX_COST_USD = normaliseCap(process.env.BOF_STUDIO_MAX_COST_USD);

// Muapi endpoint (what the UI sends) -> where we run it.
// kie: only routes whose kie model id and input shape are proven in our own pipelines.
const NBP_KIE = { model: 'nano-banana-pro', shape: 'kie-image' };
const NB2_KIE = { model: 'nano-banana-2', shape: 'kie-image' };
const SEEDANCE_MINI_KIE = { model: 'bytedance/seedance-2-mini', shape: 'kie-seedance' };
const OMNI_KIE = { model: OMNI_KIE_MODEL, shape: 'kie-omni' };

export const ROUTES = {
  // Images
  'nano-banana-pro': { kind: 'image', vidlab: 'nano-banana-pro', kie: NBP_KIE },
  'nano-banana-pro-edit': { kind: 'image', vidlab: 'nano-banana-pro', kie: NBP_KIE },
  'nano-banana-2': { kind: 'image', vidlab: 'nano-banana-2', kie: NB2_KIE },
  'nano-banana-2-edit': { kind: 'image', vidlab: 'nano-banana-2', kie: NB2_KIE },
  'nano-banana-2-1': { kind: 'image', vidlab: 'nano-banana-2.1' },
  'nano-banana-2-1-edit': { kind: 'image', vidlab: 'nano-banana-2.1' },
  'seedream-5.5': { kind: 'image', vidlab: 'seedream-5.5' },
  'gpt-image-2-text-to-image': { kind: 'image', vidlab: 'gpt-image-2' },
  'gpt-image-2-image-to-image': { kind: 'image', vidlab: 'gpt-image-2' },
  // Video
  'seedance-2-text-to-video': { kind: 'video', vidlab: 'seedance-2.0' },
  'seedance-2-image-to-video': { kind: 'video', vidlab: 'seedance-2.0' },
  'seedance-2-omni-reference-no-video': { kind: 'video', vidlab: 'seedance-2.0' },
  'seedance-2-text-to-video-fast': { kind: 'video', vidlab: 'seedance-2.0-fast' },
  'seedance-2-image-to-video-fast': { kind: 'video', vidlab: 'seedance-2.0-fast' },
  'seedance-2-mini-text-to-video': { kind: 'video', vidlab: 'seedance-2.0-mini', kie: SEEDANCE_MINI_KIE },
  'seedance-2-mini-omni-reference': { kind: 'video', vidlab: 'seedance-2.0-mini', kie: SEEDANCE_MINI_KIE },
  // Kling 3.0 Omni transformation (copy a clip with a face-locked element): kie only, no VidLab attempt. See omni.js.
  [OMNI_ENDPOINT]: { kind: 'video', kie: OMNI_KIE, kieOnly: true },
};

export const SUPPORTED_MODEL_IDS = Object.keys(ROUTES);

export { ProviderError };

function vidlabKey() {
  const k = process.env.VIDLAB_API_KEY;
  if (!k) throw new ProviderError('VIDLAB_API_KEY is not set on the server', 500);
  return k;
}
function kieKey() {
  return process.env.KIE_API_KEY || null;
}

// ---------- VidLab ----------

const modelCache = new Map();
async function vidlabModel(model) {
  if (modelCache.has(model)) return modelCache.get(model);
  const r = await fetch(`${VIDLAB}/v1/models/${encodeURIComponent(model)}`);
  if (!r.ok) throw new ProviderError(`VidLab model ${model} not found (${r.status})`);
  const j = await r.json();
  const d = j.data || j;
  const meta = { params: d.params || {}, kind: d.kind === 'video' ? 'video' : 'image' };
  modelCache.set(model, meta);
  return meta;
}
async function vidlabParams(model) {
  return (await vidlabModel(model)).params;
}

function pickEnum(field, value, allowed) {
  if (value === undefined || value === null || value === '') return undefined;
  if (!allowed) return value;
  const hit = allowed.find((v) => String(v).toLowerCase() === String(value).toLowerCase());
  if (hit === undefined) {
    throw new ProviderError(`${field} "${value}" is not offered for this model. Choose one of: ${allowed.join(', ')}`, 400);
  }
  return hit;
}

function collectImages(p) {
  const list = [];
  if (Array.isArray(p.images_list)) list.push(...p.images_list);
  if (p.image_url) list.push(p.image_url);
  return [...new Set(list.filter((u) => typeof u === 'string' && u))];
}

// Studio payload fields that carry pictures, videos or sound under several names. Catalogue models
// get every one of these the model's own live `params` declares; the 16 old ids never read them.
const VIDEO_FIELDS = ['video', 'video_url', 'videos_list', 'video_files'];
const AUDIO_FIELDS = ['audio', 'audio_url', 'audios_list', 'audio_files'];
const END_IMAGE_FIELDS = ['end_image', 'end_image_url', 'last_image', 'last_image_url'];
// Fields the studio itself uses; they are never copied across by name.
const HANDLED = new Set(['prompt', 'aspect_ratio', 'resolution', 'images', 'duration', 'seed', 'generate_audio', 'negative_prompt',
  'video', 'videos', 'audio', 'audios', 'end_image']);
const NEVER_COPY = new Set(['model', 'request_id', 'name', 'options', 'quality', 'api_key', 'image_url', 'images_list', 'strength', 'batch_size', 'num_images', 'onRequestId',
  ...VIDEO_FIELDS, ...AUDIO_FIELDS, ...END_IMAGE_FIELDS]);

function urlsOf(p, fields) {
  const list = [];
  for (const f of fields) {
    const v = p[f];
    if (Array.isArray(v)) list.push(...v);
    else if (typeof v === 'string' && v) list.push(v);
  }
  return [...new Set(list.filter((u) => typeof u === 'string' && u))];
}

/** Catalogue (generic vidlab:) models only: everything the old hand-wired routes never sent. */
function addGenericInputs(input, params, p) {
  const set = (k, v) => { if (v !== undefined && v !== null && v !== '' && k in params) input[k] = v; };
  if (typeof p.generate_audio === 'boolean') set('generate_audio', p.generate_audio);
  set('negative_prompt', p.negative_prompt);

  // One slot ("video", "audio", "end_image") takes the first file; a plural slot ("videos", "audios") takes the list.
  const media = [['video', 'videos', VIDEO_FIELDS, 'video'], ['audio', 'audios', AUDIO_FIELDS, 'audio'], ['end_image', null, END_IMAGE_FIELDS, 'end frame']];
  for (const [one, many, fields, word] of media) {
    const urls = urlsOf(p, fields);
    if (one in params && urls.length) input[one] = urls[0];
    if (many && many in params && urls.length) {
      const max = params[many]?.max;
      if (max && urls.length > max) throw new ProviderError(`Too many ${word} files: ${urls.length} (max ${max})`, 400);
      input[many] = urls;
    }
    for (const slot of [one, many].filter(Boolean)) {
      if (params[slot]?.required && input[slot] === undefined) throw new ProviderError(`This model needs a ${word} (${slot})`, 400);
    }
  }
  if (params.images?.required && !input.images) throw new ProviderError('This model needs a reference picture (images)', 400);

  // Any other scalar field the model declares and the studio sent under the same name (mode, text, accent, ...).
  for (const [name, spec] of Object.entries(params)) {
    if (HANDLED.has(name) || NEVER_COPY.has(name) || name in input) continue;
    const v = p[name];
    if (v === undefined || v === null || v === '' || typeof v === 'object') continue;
    input[name] = pickEnum(name, v, spec?.values);
  }
}

async function toVidlabInput(route, p) {
  const params = await vidlabParams(route.vidlab);
  const input = {};
  const set = (k, v) => { if (v !== undefined && v !== null && v !== '' && k in params) input[k] = v; };

  set('prompt', p.prompt);
  set('aspect_ratio', pickEnum('Aspect ratio', p.aspect_ratio, params.aspect_ratio?.values));
  const res = p.resolution || p.quality || (route.kind === 'video' ? '720p' : undefined);
  set('resolution', pickEnum('Resolution', res, params.resolution?.values));
  const images = collectImages(p);
  if (images.length) {
    if (!('images' in params)) throw new ProviderError('This model does not take reference images', 400);
    const max = params.images?.max;
    if (max && images.length > max) throw new ProviderError(`Too many reference images: ${images.length} (max ${max})`, 400);
    input.images = images;
  }
  if (p.duration !== undefined) {
    const d = Number(p.duration);
    const { min, max } = params.duration || {};
    if ((min && d < min) || (max && d > max)) throw new ProviderError(`Duration ${d}s is outside ${min}-${max}s for this model`, 400);
    set('duration', d);
  }
  if (p.seed !== undefined && p.seed !== -1) set('seed', p.seed);
  if (route.generic) addGenericInputs(input, params, p);
  if (params.prompt?.required && !input.prompt) throw new ProviderError('A prompt is required', 400);
  return input;
}

async function vidlabSubmit(route, p) {
  const input = await toVidlabInput(route, p);
  const r = await fetch(`${VIDLAB}/v1/generations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${vidlabKey()}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({ model: route.vidlab, input, max_cost_usd: MAX_COST_USD }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const code = j.error?.code || j.code || r.status;
    const msg = j.error?.message || j.message || j.detail || r.statusText;
    const err = new ProviderError(`VidLab refused (${code}): ${msg}`, r.status === 400 ? 400 : 502);
    err.code = code;
    throw err;
  }
  const id = j.id || j.data?.id;
  if (!id) throw new ProviderError('VidLab returned no generation id');
  return id;
}

async function vidlabStatus(id) {
  const r = await fetch(`${VIDLAB}/v1/generations/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${vidlabKey()}` },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ProviderError(`VidLab status check failed (${r.status})`);
  const d = j.data || j;
  const status = String(d.status || '').toLowerCase();
  if (status === 'succeeded' || status === 'completed') {
    const urls = (d.outputs || []).map((o) => (typeof o === 'string' ? o : o.url)).filter(Boolean);
    return { state: 'done', urls, cost: d.price_usd };
  }
  if (status === 'failed' || status === 'canceled' || status === 'cancelled') {
    return { state: 'failed', error: d.error?.message || d.error || 'VidLab generation failed' };
  }
  return { state: 'running' };
}

// ---------- kie.ai ----------

function toKieInput(route, p) {
  if (route.kie.shape === 'kie-omni') throw new ProviderError('The Omni route is submitted by omni.js, not through this body builder.', 500);
  const images = collectImages(p);
  if (route.kie.shape === 'kie-image') {
    const input = { prompt: p.prompt, output_format: 'png' };
    if (p.aspect_ratio) input.aspect_ratio = p.aspect_ratio;
    const res = p.resolution || p.quality;
    if (res) input.resolution = String(res).toUpperCase();
    if (images.length) input.image_input = images;
    return input;
  }
  // kie-seedance (shape proven by bof-seedance-oneshot bodies)
  const input = {
    prompt: p.prompt,
    resolution: String(p.resolution || '720p').toLowerCase(),
    aspect_ratio: p.aspect_ratio || '9:16',
    duration: Number(p.duration || 5),
    generate_audio: typeof p.generate_audio === 'boolean' ? p.generate_audio : true,
  };
  if (images.length) input.reference_image_urls = images;
  return input;
}

async function kieSubmit(route, p) {
  const key = kieKey();
  if (!key) throw new ProviderError('KIE_API_KEY is not set on the server', 500);
  const r = await fetch(`${KIE}/jobs/createTask`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: route.kie.model, input: toKieInput(route, p) }),
  });
  const j = await r.json().catch(() => ({}));
  const taskId = j.data?.taskId;
  if (!r.ok || !taskId) throw new ProviderError(`kie refused: ${j.msg || j.message || r.status}`);
  return taskId;
}

async function kieStatus(taskId) {
  const r = await fetch(`${KIE}/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, {
    headers: { Authorization: `Bearer ${kieKey()}` },
  });
  if (!r.ok) throw new ProviderError(`kie status check failed (HTTP ${r.status}).`, r.status === 401 || r.status === 403 ? 401 : 502);
  const j = await r.json().catch(() => null);
  if (!j || typeof j !== 'object') throw new ProviderError('kie status answer was not readable.', 502);
  if (j.code !== undefined && Number(j.code) !== 200) {
    throw new ProviderError(`kie status check failed: ${j.msg || j.message || j.code}`, Number(j.code) === 401 || Number(j.code) === 403 ? 401 : 502);
  }
  const d = j.data;
  if (!d || typeof d !== 'object' || typeof d.state !== 'string') throw new ProviderError('kie status answer was malformed.', 502);
  if (d.state === 'success') {
    let res = d.resultJson;
    try { res = typeof res === 'string' ? JSON.parse(res) : res; } catch { res = null; }
    const urls = Array.isArray(res?.resultUrls) ? res.resultUrls.filter((u) => typeof u === 'string' && /^https:\/\//.test(u)) : [];
    // A "success" with no usable result is not done: keep the job record (and its pay-once guard) and report it.
    if (!urls.length) throw new ProviderError('kie said the video finished but gave no result link; the job is kept so it is not paid for twice.', 502);
    return { state: 'done', urls };
  }
  if (d.state === 'fail') return { state: 'failed', error: d.failMsg || 'kie generation failed' };
  if (!['waiting', 'queuing', 'generating'].includes(d.state)) throw new ProviderError(`kie status answer had an unknown state "${d.state}".`, 502);
  return { state: 'running' };
}

// ---------- catalogue routes (vidlab:<id>, wavespeed:<model_id>, fal:<endpoint_id>, codex:gpt-image) ----------

// One shared copy per server process, even if the dev server reloads this file.
const shared = globalThis.__bofStudioShared || (globalThis.__bofStudioShared = {});
export function wavespeedClient() {
  return shared.wavespeed || (shared.wavespeed = createWavespeed());
}
export function falClient() {
  return shared.fal || (shared.fal = createFal());
}
function codexRunner() {
  return shared.codex || (shared.codex = createCodexImage({ mediaDir: MEDIA_DIR }));
}
export function favouriteStore() {
  return shared.favourites || (shared.favourites = createFavouriteStore({ dir: MEDIA_DIR }));
}

export const CODEX_KEY = 'codex:gpt-image';

/**
 * The old Muapi-style endpoints keep their ROUTES entry exactly as before. Any catalogue key is
 * routed generically: vidlab:<id> through toVidlabInput, wavespeed:<model_id> through the
 * WaveSpeed adapter, fal:<endpoint_id> through the fal adapter, codex:gpt-image through Codex.
 */
async function resolveRoute(endpoint) {
  if (ROUTES[endpoint]?.kieOnly) return { route: ROUTES[endpoint], usageKey: `kie:${ROUTES[endpoint].kie.model}`, endpoint };
  if (ROUTES[endpoint]) return { route: ROUTES[endpoint], usageKey: `vidlab:${ROUTES[endpoint].vidlab}` };
  let m = /^vidlab:([A-Za-z0-9._-]+)$/.exec(endpoint);
  if (m) {
    let meta;
    try {
      meta = await vidlabModel(m[1]);
    } catch (err) {
      if (/\(404\)/.test(err.message)) throw new ProviderError(`"${m[1]}" is not a VidLab model`, 404);
      throw err;
    }
    return { route: { kind: meta.kind, vidlab: m[1], generic: true }, usageKey: endpoint };
  }
  m = /^wavespeed:([A-Za-z0-9._/-]+)$/.exec(endpoint);
  if (m) {
    const model = await wavespeedClient().findModel(m[1]);
    const video = !/image/.test(model.type) || /video/.test(model.type);
    return { route: { kind: video ? 'video' : 'image', wavespeed: model }, usageKey: endpoint };
  }
  m = /^fal:([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)$/.exec(endpoint);
  if (m) {
    const model = await falClient().findModel(m[1]);
    const image = /(text|image)-to-image$/.test(model.model_id);
    return { route: { kind: image ? 'image' : 'video', fal: model }, usageKey: endpoint };
  }
  if (endpoint === CODEX_KEY) return { route: { kind: 'image', codex: true }, usageKey: endpoint };
  throw new ProviderError(
    `"${endpoint}" is not wired in BOF Studio. Available models: ${SUPPORTED_MODEL_IDS.join(', ')}, or any key from the model catalogue`,
    404,
  );
}

// ---------- jobs ----------

// requestId -> { route, payload, provider, providerId, triedKie }
// In memory: a server restart forgets running jobs (finished files stay on disk).
const jobs = globalThis.__bofStudioJobs || (globalThis.__bofStudioJobs = new Map());

// One Omni submit at a time through the "check for a twin, then write the pending record" step, so two clicks can never both pass it.
let omniGate = Promise.resolve();
function underOmniGate(fn) {
  const run = omniGate.then(fn, fn);
  omniGate = run.then(() => {}, () => {});
  return run;
}
const omniInflight = shared.omniInflight || (shared.omniInflight = new Set()); // request ids whose createTask is in progress
const savingIds = shared.savingIds || (shared.savingIds = new Set());

const DUPLICATE_MESSAGE = 'This exact video was already sent and is still being made. Tick "Send anyway" if you really want a second one (it is charged again).';
const UNCERTAIN_RESEND_MESSAGE = `${UNCERTAIN_MESSAGE} Tick "Send anyway" only if you are sure it did not.`;

/** Pays at most once per click: the record is on disk before the paid call and says what happened to it. */
async function submitOmniJob(endpoint, route, payload) {
  ensureSweeper();
  const spec = parseOmniPayload(payload); // refuses a bad request, a prompt naming a missing @image_N / @name, before anything else
  const key = kieKey();
  if (!key) throw new ProviderError('KIE_API_KEY is not set on the server', 500);
  const requestId = `bof-${spec.submit_id || crypto.randomUUID()}`;
  const fingerprint = omniFingerprint(spec);

  const gate = await underOmniGate(async () => {
    const existing = await readJob(MEDIA_DIR, requestId);
    if (existing) return { existing };
    if (!spec.force_resend) {
      const dup = await findRecentDuplicate(MEDIA_DIR, fingerprint);
      if (dup) {
        const e = new ProviderError(dup.state === 'uncertain' ? UNCERTAIN_RESEND_MESSAGE : DUPLICATE_MESSAGE, 409);
        e.code = dup.state === 'uncertain' ? 'uncertain' : 'recent_duplicate';
        throw e;
      }
    }
    // If this write fails createJobRecord throws and nothing has been sent anywhere.
    await createJobRecord(MEDIA_DIR, requestId, { state: 'pending', provider: 'kie', endpoint, kind: route.kind, fingerprint, createdAt: new Date().toISOString(), ...ownerStamp() });
    return { existing: null };
  });
  // The same click arrived again: hand back what we already have, never a second submit.
  if (gate.existing) return { request_id: requestId, provider: 'kie', state: gate.existing.state || 'submitted' };

  omniInflight.add(requestId);
  let taskId;
  try {
    taskId = await submitOmni(payload, { key, mediaDir: MEDIA_DIR });
  } catch (err) {
    if (err?.uncertain) await updateJob(MEDIA_DIR, requestId, { state: 'uncertain', error: UNCERTAIN_MESSAGE });
    else await removeJob(MEDIA_DIR, requestId); // refused or failed before any spend: nothing to protect
    throw err;
  } finally {
    omniInflight.delete(requestId);
  }
  // The task id is paid for: keep it in memory and write it down, retrying once, before anything else can fail.
  jobs.set(requestId, { route, provider: 'kie', providerId: taskId, triedKie: true, createdAt: Date.now() });
  const patch = { state: 'submitted', taskId };
  if (!(await updateJob(MEDIA_DIR, requestId, patch))) await updateJob(MEDIA_DIR, requestId, patch);
  return { request_id: requestId, provider: 'kie' };
}

export async function submit(endpoint, payload) {
  const { route, usageKey } = await resolveRoute(endpoint);
  if (route.kieOnly) {
    const out = await submitOmniJob(endpoint, route, payload);
    // Feeds the favourites list. Never allowed to fail a generation.
    favouriteStore().recordUsage({ key: usageKey, kind: route.kind }).catch(() => {});
    return out;
  }
  const requestId = `bof-${crypto.randomUUID()}`;
  const job = { route, payload, triedKie: false, createdAt: Date.now() };
  if (route.wavespeed) {
    job.provider = 'wavespeed';
    const t = await wavespeedClient().submit(route.wavespeed, payload, { maxCostUsd: MAX_COST_USD });
    job.providerId = t.id;
    job.pollUrl = t.pollUrl;
  } else if (route.fal) {
    job.provider = 'fal';
    ensureSweeper();
    // Written before anything is spent: if the server cannot write it, nothing is sent to fal.
    const pending = { state: 'pending', provider: 'fal', modelId: route.fal.model_id, endpoint, kind: route.kind, createdAt: new Date().toISOString(), ...ownerStamp() };
    if (!(await persistJob(MEDIA_DIR, requestId, pending))) {
      throw new ProviderError('The server could not write down this job, so nothing was sent to fal. Try again in a moment.', 500);
    }
    let t;
    try {
      t = await falClient().submit(route.fal, payload, { maxCostUsd: MAX_COST_USD });
    } catch (err) {
      if (err?.uncertain) await updateJob(MEDIA_DIR, requestId, { state: 'uncertain', error: err.message });
      else await removeJob(MEDIA_DIR, requestId); // refused before any spend: nothing to keep
      throw err;
    }
    job.providerId = t.id;
    job.statusUrl = t.statusUrl;
    job.responseUrl = t.responseUrl;
    job.priceUsd = t.price;
    job.modelId = route.fal.model_id;
    // Paid from here on: write it down (and log it) so a closed tab or a restart never loses it.
    console.log(`[providers] fal ${requestId} sent: fal request ${t.id}, ${route.fal.model_id}, estimate $${t.price}`);
    const rec = { state: 'submitted', provider: 'fal', taskId: t.id, modelId: route.fal.model_id, statusUrl: t.statusUrl, responseUrl: t.responseUrl,
      endpoint, kind: route.kind, priceUsd: t.price, createdAt: new Date().toISOString() };
    if (!(await persistJob(MEDIA_DIR, requestId, rec)) && !(await persistJob(MEDIA_DIR, requestId, rec))) {
      // The run is paid and running; only the log line above and this one now say where it is.
      console.error(`[providers] PAID fal run NOT written to disk: ${requestId} = fal request ${t.id} (${route.fal.model_id}). Collect it from fal within 1 hour.`);
    }
  } else if (route.codex) {
    job.provider = 'codex';
    job.providerId = await codexRunner().submit({
      requestId,
      prompt: payload.prompt,
      images: collectImages(payload),
      aspectRatio: payload.aspect_ratio,
    });
  } else {
    try {
      job.provider = 'vidlab';
      job.providerId = await vidlabSubmit(route, payload);
    } catch (err) {
      // A bad request (wrong ratio, too many images) is the user's to fix: don't retry elsewhere.
      if (err.status === 400 || !route.kie) throw err;
      job.provider = 'kie';
      job.providerId = await kieSubmit(route, payload);
      job.triedKie = true;
      job.fallbackReason = err.message;
    }
  }
  jobs.set(requestId, job);
  // Feeds the favourites list. Never allowed to fail a generation.
  favouriteStore().recordUsage({ key: usageKey, kind: route.kind }).catch(() => {});
  return { request_id: requestId, provider: job.provider };
}

function extFromUrl(u, kind) {
  const m = /\.([a-z0-9]{2,4})(?:\?|$)/i.exec(new URL(u).pathname);
  return m ? m[1].toLowerCase() : kind === 'video' ? 'mp4' : 'png';
}

async function saveOutputs(requestId, kind, urls) {
  await fs.mkdir(MEDIA_DIR, { recursive: true });
  const saved = [];
  for (let i = 0; i < urls.length; i++) {
    const r = await fetch(urls[i]);
    if (!r.ok) throw new ProviderError(`Could not download the result (${r.status})`);
    const name = `${requestId}-${i}.${extFromUrl(urls[i], kind)}`;
    await fs.writeFile(path.join(MEDIA_DIR, name), Buffer.from(await r.arrayBuffer()));
    saved.push(`/api/media/${name}`);
  }
  await fs.writeFile(path.join(MEDIA_DIR, `${requestId}.json`), JSON.stringify({ outputs: saved }));
  return saved;
}

// Codex writes its picture straight into MEDIA_DIR, so there is nothing to download.
async function recordLocal(requestId, files) {
  const saved = files.map((f) => `/api/media/${f}`);
  await fs.writeFile(path.join(MEDIA_DIR, `${requestId}.json`), JSON.stringify({ outputs: saved }));
  return saved;
}

function codexStatus(job, requestId) {
  const st = codexRunner().status(requestId);
  if (st.state === 'done') return { state: 'done', files: [st.file] };
  if (st.state === 'failed') return { state: 'failed', error: st.error };
  return { state: 'running' };
}

async function savedResult(requestId) {
  try {
    const j = JSON.parse(await fs.readFile(path.join(MEDIA_DIR, `${requestId}.json`), 'utf8'));
    return j.outputs;
  } catch {
    return null;
  }
}

export async function result(requestId) {
  if (!/^bof-[0-9a-f-]{36}$/.test(requestId)) throw new ProviderError('Unknown request id', 404);
  const done = await savedResult(requestId);
  if (done) return { status: 'completed', outputs: done, url: done[0] };

  ensureSweeper();
  let job = jobs.get(requestId);
  if (!job) {
    // A restart forgets the in-memory list; the record on disk says what happened to the paid render.
    const rec = await readJob(MEDIA_DIR, requestId);
    if (rec) {
      const state = rec.state || 'submitted';
      if (state === 'submitted' && rec.taskId && rec.provider === 'fal') {
        job = { route: { kind: rec.kind || 'video' }, provider: 'fal', providerId: rec.taskId, modelId: rec.modelId, statusUrl: rec.statusUrl, responseUrl: rec.responseUrl, createdAt: Date.parse(rec.createdAt) || Date.now() };
        jobs.set(requestId, job);
      } else if (state === 'submitted' && rec.taskId) {
        job = { route: ROUTES[rec.endpoint] || { kind: 'video', kieOnly: true }, provider: 'kie', providerId: rec.taskId, triedKie: true, createdAt: Date.parse(rec.createdAt) || Date.now() };
        jobs.set(requestId, job);
      } else if (state === 'pending' && omniInflight.has(requestId)) {
        return { status: 'processing', provider: 'kie' };
      } else if (state === 'pending' || state === 'uncertain') {
        return { status: 'failed', error: UNCERTAIN_RESEND_MESSAGE };
      } else if (state === 'failed') {
        await removeJob(MEDIA_DIR, requestId);
        return { status: 'failed', error: String(rec.error || 'kie generation failed') };
      }
    }
  }
  if (!job) return { status: 'failed', error: 'This job was lost (the studio server restarted). Please run it again.' };
  if (job.saving || savingIds.has(requestId)) return { status: 'processing' };

  const s = job.provider === 'vidlab' ? await vidlabStatus(job.providerId)
    : job.provider === 'wavespeed' ? await wavespeedClient().status({ id: job.providerId, pollUrl: job.pollUrl })
      : job.provider === 'fal' ? await falClient().status({ id: job.providerId, modelId: job.modelId, statusUrl: job.statusUrl, responseUrl: job.responseUrl })
      : job.provider === 'codex' ? codexStatus(job, requestId)
        : await kieStatus(job.providerId);
  if (s.state === 'running') return { status: 'processing', provider: job.provider };

  if (s.state === 'failed') {
    if (job.provider === 'vidlab' && job.route.kie && !job.triedKie) {
      job.triedKie = true;
      job.fallbackReason = s.error;
      job.provider = 'kie';
      job.providerId = await kieSubmit(job.route, job.payload);
      return { status: 'processing', provider: 'kie' };
    }
    jobs.delete(requestId);
    await removeJob(MEDIA_DIR, requestId);
    return { status: 'failed', error: String(s.error) };
  }

  job.saving = true;
  savingIds.add(requestId);
  try {
    const outputs = s.files ? await recordLocal(requestId, s.files) : await saveOutputs(requestId, job.route.kind, s.urls);
    jobs.delete(requestId);
    await removeJob(MEDIA_DIR, requestId);
    return { status: 'completed', outputs, url: outputs[0], provider: job.provider };
  } finally {
    job.saving = false;
    savingIds.delete(requestId);
  }
}

// ---------- finished renders never go missing ----------

export const SWEEP_EVERY_MS = 5 * 60 * 1000;
const POLLED_BY_PAGE_MS = 20 * 60 * 1000; // a job this page is still polling is left to it for a while

/**
 * Walk MEDIA_DIR/jobs: every kie Omni job or fal job that was submitted but never saved (page closed, server restarted) is polled at kie
 * and, once finished, saved to MEDIA_DIR exactly like a normal finish (so it shows in the history that reads MEDIA_DIR).
 * Returns { saved, failed, checked }.
 */
export async function sweepJobs({ now = Date.now() } = {}) {
  const out = { saved: [], failed: [], checked: 0 };
  for (const rec of await listJobs(MEDIA_DIR)) {
    const id = rec.id;
    const age = now - (Date.parse(rec.createdAt) || now);
    const state = rec.state || 'submitted';
    if (state === 'failed' && age > 60 * 60 * 1000) { await removeJob(MEDIA_DIR, id); continue; }
    if (state === 'pending' || state === 'uploading') {
      // Its owner is gone and it never got a task id: kie may or may not be making it. Say so, never reuse or delete it.
      if (ownerAlive(rec) === false) await updateJob(MEDIA_DIR, id, { state: 'uncertain', error: OWNER_GONE_MESSAGE });
      continue;
    }
    if (state !== 'submitted' || !rec.taskId || (rec.provider !== 'kie' && rec.provider !== 'fal')) continue;
    if (savingIds.has(id)) continue;
    if (await savedResult(id)) { await removeJob(MEDIA_DIR, id); continue; } // saved, only the record is left
    if (jobs.has(id) && age < POLLED_BY_PAGE_MS) continue;
    out.checked++;
    let s;
    try {
      s = rec.provider === 'fal'
        ? await falClient().status({ id: rec.taskId, modelId: rec.modelId, statusUrl: rec.statusUrl, responseUrl: rec.responseUrl })
        : await kieStatus(rec.taskId);
    } catch (err) {
      // Never delete a paid job we could not read: keep it, say what went wrong and how often, and try again next sweep.
      const errorCount = (Number(rec.errorCount) || 0) + 1;
      await updateJob(MEDIA_DIR, id, { lastError: String(err?.message || 'status check failed').slice(0, 300), errorCount, lastErrorAt: new Date(now).toISOString() });
      console.warn(`[providers] sweep could not check ${id} (${err?.message || 'error'}); kept, error ${errorCount}`);
      out.errors = (out.errors || 0) + 1;
      continue;
    }
    if (s.state === 'running') continue;
    if (s.state === 'failed') {
      await updateJob(MEDIA_DIR, id, { state: 'failed', error: String(s.error) });
      jobs.delete(id);
      out.failed.push(id);
      continue;
    }
    savingIds.add(id);
    try {
      const kind = ROUTES[rec.endpoint]?.kind || rec.kind || 'video';
      await saveOutputs(id, kind, s.urls);
      jobs.delete(id);
      await removeJob(MEDIA_DIR, id);
      out.saved.push(id);
    } catch (err) {
      console.warn(`[providers] sweep could not save ${id} (${err?.message || 'error'}); will retry`);
    } finally {
      savingIds.delete(id);
    }
  }
  return out;
}

/** Start the sweep once per server process: now, then every 5 minutes. Called at server start (instrumentation.js) and from submit and result. */
export function ensureSweeper() {
  if (shared.sweeper) return;
  shared.sweeper = setInterval(() => { sweepJobs().catch(() => {}); }, SWEEP_EVERY_MS);
  shared.sweeper.unref?.();
  sweepJobs().catch(() => {});
}

// ---------- uploads + balance ----------

export async function upload(file) {
  const r = await fetch(`${VIDLAB}/v1/uploads`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${vidlabKey()}`,
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': file.name || 'upload',
    },
    body: Buffer.from(await file.arrayBuffer()),
  });
  const j = await r.json().catch(() => ({}));
  const url = j.data?.url || j.url;
  if (!r.ok || !url) throw new ProviderError(`Upload failed: ${j.error?.message || j.message || r.status}`);
  return url;
}

export async function balance() {
  const r = await fetch(`${VIDLAB}/v1/balance`, { headers: { Authorization: `Bearer ${vidlabKey()}` } });
  const j = await r.json().catch(() => ({}));
  const d = j.data || j;
  const usd = d.available_usd ?? d.balance_usd;
  return { balance: typeof usd === 'number' ? `$${usd.toFixed(2)}` : String(usd ?? '?') };
}
