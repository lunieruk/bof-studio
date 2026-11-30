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

const VIDLAB = 'https://vidlab.ai';
const KIE = 'https://api.kie.ai/api/v1';

export const MEDIA_DIR = process.env.BOF_STUDIO_MEDIA_DIR || path.join(process.cwd(), '.bof-media');
// Hard cap per generation, in USD. VidLab refuses a job that would cost more.
const MAX_COST_USD = Number(process.env.BOF_STUDIO_MAX_COST_USD || 3);

// Muapi endpoint (what the UI sends) -> where we run it.
// kie: only routes whose kie model id and input shape are proven in our own pipelines.
const NBP_KIE = { model: 'nano-banana-pro', shape: 'kie-image' };
const NB2_KIE = { model: 'nano-banana-2', shape: 'kie-image' };
const SEEDANCE_MINI_KIE = { model: 'bytedance/seedance-2-mini', shape: 'kie-seedance' };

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
};

export const SUPPORTED_MODEL_IDS = Object.keys(ROUTES);

class ProviderError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}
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

const paramsCache = new Map();
async function vidlabParams(model) {
  if (paramsCache.has(model)) return paramsCache.get(model);
  const r = await fetch(`${VIDLAB}/v1/models/${encodeURIComponent(model)}`);
  if (!r.ok) throw new ProviderError(`VidLab model ${model} not found (${r.status})`);
  const j = await r.json();
  const params = (j.data || j).params || {};
  paramsCache.set(model, params);
  return params;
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
  const j = await r.json().catch(() => ({}));
  const d = j.data || {};
  if (d.state === 'success') {
    let res = d.resultJson;
    try { res = typeof res === 'string' ? JSON.parse(res) : res; } catch { res = {}; }
    return { state: 'done', urls: res?.resultUrls || [] };
  }
  if (d.state === 'fail') return { state: 'failed', error: d.failMsg || 'kie generation failed' };
  return { state: 'running' };
}

// ---------- jobs ----------

// requestId -> { route, payload, provider, providerId, triedKie }
// In memory: a server restart forgets running jobs (finished files stay on disk).
const jobs = globalThis.__bofStudioJobs || (globalThis.__bofStudioJobs = new Map());

export async function submit(endpoint, payload) {
  const route = ROUTES[endpoint];
  if (!route) {
    throw new ProviderError(
      `"${endpoint}" is not wired in BOF Studio. Available models: ${SUPPORTED_MODEL_IDS.join(', ')}`,
      404,
    );
  }
  const requestId = `bof-${crypto.randomUUID()}`;
  const job = { route, payload, triedKie: false, createdAt: Date.now() };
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
  jobs.set(requestId, job);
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

  const job = jobs.get(requestId);
  if (!job) return { status: 'failed', error: 'This job was lost (the studio server restarted). Please run it again.' };
  if (job.saving) return { status: 'processing' };

  const s = job.provider === 'vidlab' ? await vidlabStatus(job.providerId) : await kieStatus(job.providerId);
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
    return { status: 'failed', error: String(s.error) };
  }

  job.saving = true;
  try {
    const outputs = await saveOutputs(requestId, job.route.kind, s.urls);
    jobs.delete(requestId);
    return { status: 'completed', outputs, url: outputs[0], provider: job.provider };
  } finally {
    job.saving = false;
  }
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
