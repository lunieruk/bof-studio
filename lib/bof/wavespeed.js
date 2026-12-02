// WaveSpeed adapter: list models, build a request from a model's own api_schema, submit, poll.
//
// Everything external (fetch, env, clock) is injected through `deps` with real defaults, so the unit
// tests run with no network and no key. The key is read from env WAVESPEED_API_KEY by name only; it
// is never logged, returned or put in an error message. Nothing here imports next/*.
//
// Request shapes, from https://wavespeed.ai/docs (submit-task, get-result, upload-files-api):
//   submit  POST https://api.wavespeed.ai/api/v3/<model_id>   Authorization: Bearer <key>, JSON body
//           -> { code, message, data: { id, status, urls: { get } } }
//   poll    GET  data.urls.get  (= /api/v3/predictions/<id>/result)
//           -> { data: { status, outputs: [url], error } }
//           completed -> outputs; failed|cancelled|timeout|deleted -> stop; anything else keeps going.
// GUESSES (not in the docs; see docs/bof-model-catalogue.md): the model list call is
//   GET /api/v3/models (the saved fixture has the shape { code, message, data: [...] }), and
//   (resolved by the orchestrator, 2 Dec: base_price is per SECOND for video models at the base
//   resolution, so it is never used for the cost cap. The cap uses the price endpoint instead:)
//   price  POST https://api.wavespeed.ai/api/v3/model/price  { model_id, inputs }
//           -> { code: 200, data: { price, discounted_price, currency: 'USD' } }; for a model with a
//           media input it reads the media length itself and answers code 4006 if it cannot.

import { ProviderError } from './errors.js';

export const WAVESPEED_BASE = 'https://api.wavespeed.ai';
export const LIST_TTL_MS = 10 * 60 * 1000;
export const LIST_TIMEOUT_MS = 15000;
export const PRICE_TIMEOUT_MS = 20000;
export const DEFAULT_MAX_COST_USD = 3;

/** A missing, zero, negative or non-numeric cap means the default, never "no cap". */
export function normaliseCap(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_COST_USD;
}

/** The only WaveSpeed types BOF Studio offers (image and video generation). */
export const GENERATION_TYPES = [
  'text-to-image', 'image-to-image', 'image-to-video', 'text-to-video', 'video-to-video',
  'reference-to-video', 'video-extend', 'digital-human', 'motion-control',
];

const FAILED = new Set(['failed', 'cancelled', 'canceled', 'timeout', 'deleted']);

// Studio payload fields that carry pictures / videos / sound. They are matched to the model's own
// upload fields, never copied across by name.
const IMAGE_FIELDS = ['images_list', 'image_urls', 'reference_images', 'image_url', 'start_image_url', 'first_image_url'];
const VIDEO_FIELDS = ['videos_list', 'video_files', 'video_urls', 'reference_videos', 'video_url'];
const AUDIO_FIELDS = ['audios_list', 'audio_files', 'audio_urls', 'reference_audios', 'audio_url'];
// Fields the studio adds that no WaveSpeed model should receive.
const NEVER_COPY = new Set(['model', 'request_id', 'strength', 'api_key', 'num_images', 'batch_size', 'name', 'prompt', 'options', 'onRequestId']);

export function requestSchema(model) {
  return model?.api_schema?.api_schemas?.[0]?.request_schema || { properties: {}, required: [] };
}

function urlsFrom(payload, fields) {
  const list = [];
  for (const f of fields) {
    const v = payload[f];
    if (Array.isArray(v)) list.push(...v);
    else if (typeof v === 'string' && v) list.push(v);
  }
  return [...new Set(list.filter((u) => typeof u === 'string' && u))];
}

function acceptKind(prop) {
  const a = String(prop['x-accept'] || '');
  const kinds = [];
  if (/image\//.test(a)) kinds.push('image');
  if (/video\//.test(a)) kinds.push('video');
  if (/audio\//.test(a)) kinds.push('audio');
  return kinds;
}

function coerceScalar(name, value, prop) {
  if (prop.enum) {
    const hit = prop.enum.find((v) => String(v).toLowerCase() === String(value).toLowerCase());
    if (hit === undefined) throw new ProviderError(`${name} "${value}" is not offered for this model. Choose one of: ${prop.enum.join(', ')}`, 400);
    return hit;
  }
  if (prop.type === 'integer' || prop.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new ProviderError(`${name} must be a number`, 400);
    if ((prop.minimum !== undefined && n < prop.minimum) || (prop.maximum !== undefined && n > prop.maximum)) {
      throw new ProviderError(`${name} ${n} is outside ${prop.minimum ?? '-'}-${prop.maximum ?? '-'} for this model`, 400);
    }
    return prop.type === 'integer' ? Math.round(n) : n;
  }
  if (prop.type === 'boolean') return value === true || value === 'true';
  return value;
}

/**
 * Build the request body from the model's api_schema and the studio's (Muapi-shaped) payload.
 * Throws a 400 ProviderError for anything the user can fix (missing picture, bad ratio, too many pictures).
 */
export function buildInput(model, payload) {
  const schema = requestSchema(model);
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const input = {};

  if ('prompt' in props && payload.prompt) input.prompt = payload.prompt;

  const pool = {
    image: urlsFrom(payload, IMAGE_FIELDS),
    video: urlsFrom(payload, VIDEO_FIELDS),
    audio: urlsFrom(payload, AUDIO_FIELDS),
  };
  const used = { image: 0, video: 0, audio: 0 };
  const order = schema['x-order-properties'] || Object.keys(props);
  const isLastSlot = (n) => /(^|_)(last|end)(_|$)/.test(n);
  // "last / end" slots are filled after the main ones so picture 1 always goes to the first slot.
  const names = [...new Set([...order, ...Object.keys(props)])].sort((a, b) => Number(isLastSlot(a)) - Number(isLastSlot(b)));

  for (const name of names) {
    const prop = props[name];
    if (!prop) continue;
    const kinds = acceptKind(prop);
    if (kinds.length) {
      if (prop.type === 'array') {
        const take = [];
        for (const k of kinds) {
          while (used[k] < pool[k].length) take.push(pool[k][used[k]++]);
        }
        if (prop.maxItems && take.length > prop.maxItems) {
          throw new ProviderError(`Too many files for ${name}: ${take.length} (max ${prop.maxItems})`, 400);
        }
        if (take.length) input[name] = take;
      } else {
        const k = kinds[0];
        if (used[k] < pool[k].length) input[name] = pool[k][used[k]++];
      }
      continue;
    }
    if (name === 'prompt' || NEVER_COPY.has(name)) continue;
    const v = payload[name];
    if (v === undefined || v === null || v === '') continue;
    if (name === 'seed' && Number(v) === -1) continue;
    input[name] = coerceScalar(name, v, prop);
  }

  // Files left over means the model has fewer slots than the studio sent.
  for (const k of ['image', 'video', 'audio']) {
    if (used[k] < pool[k].length) {
      const slots = names.filter((n) => acceptKind(props[n] || {}).includes(k)).length;
      throw new ProviderError(`This model takes ${slots} ${k} file${slots === 1 ? '' : 's'}; ${pool[k].length} were sent`, 400);
    }
  }

  for (const name of required) {
    if (input[name] === undefined) {
      const prop = props[name] || {};
      const kinds = acceptKind(prop);
      throw new ProviderError(
        kinds.length ? `This model needs a ${kinds.join('/')} file (${name})` : `${name} is required for this model`,
        400,
      );
    }
  }
  return input;
}

/** Turn a WaveSpeed api_schema into the same `params` shape VidLab publishes, for the studio controls. */
export function schemaToParams(model) {
  const schema = requestSchema(model);
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const params = {};
  if (props.prompt) params.prompt = { required: required.has('prompt') };
  if (props.aspect_ratio?.enum) params.aspect_ratio = { values: props.aspect_ratio.enum };
  if (props.resolution?.enum) params.resolution = { values: props.resolution.enum };
  if (props.duration) {
    params.duration = { min: props.duration.minimum, max: props.duration.maximum, integer: props.duration.type === 'integer' };
    if (props.duration.enum) params.duration.values = props.duration.enum;
  }
  if (props.seed) params.seed = {};
  if (props.generate_audio) params.generate_audio = { values: [true, false] };
  if (props.negative_prompt) params.negative_prompt = {};
  for (const [name, prop] of Object.entries(props)) {
    const kinds = acceptKind(prop);
    if (!kinds.length) continue;
    const isLast = /(^|_)(last|end)(_|$)/.test(name);
    if (kinds.includes('image')) {
      if (isLast) params.end_image = {};
      else params.images = { max: prop.type === 'array' ? (prop.maxItems || 8) : 1, required: required.has(name) };
    }
    if (kinds.includes('video')) params[prop.type === 'array' ? 'videos' : 'video'] = { max: prop.maxItems || 1, required: required.has(name) };
    if (kinds.includes('audio')) params[prop.type === 'array' ? 'audios' : 'audio'] = { max: prop.maxItems || 1 };
  }
  return params;
}

export function createWavespeed(deps = {}) {
  const env = deps.env || process.env;
  const fetchFn = deps.fetch || globalThis.fetch;
  const now = deps.now || Date.now;
  let cache = { at: 0, list: null };

  const key = () => {
    const k = env.WAVESPEED_API_KEY;
    if (!k) throw new ProviderError('WAVESPEED_API_KEY is not set on the server', 500);
    return k;
  };
  const authHeaders = () => ({ Authorization: `Bearer ${key()}` });

  /** The generation models only. Cached ~10 minutes; throws if the call fails and nothing is cached. */
  async function listModels({ fresh = false } = {}) {
    if (!fresh && cache.list && now() - cache.at < LIST_TTL_MS) return cache.list;
    try {
      const r = await fetchFn(`${WAVESPEED_BASE}/api/v3/models`, { headers: authHeaders(), signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`WaveSpeed model list failed (${r.status})`);
      const j = await r.json();
      const all = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : null;
      if (!all) throw new Error('WaveSpeed model list was not a list');
      cache = { at: now(), list: all.filter((m) => GENERATION_TYPES.includes(m.type)) };
      return cache.list;
    } catch (err) {
      if (cache.list) return cache.list; // serve the last good copy
      throw err;
    }
  }

  async function findModel(modelId) {
    const list = await listModels();
    const m = list.find((x) => x.model_id === modelId);
    if (!m) throw new ProviderError(`WaveSpeed model ${modelId} is not available`, 404);
    return m;
  }

  /**
   * Asks WaveSpeed what this exact request will cost. Refuses (never guesses) when the price call
   * fails, answers non-200, or carries no numeric price. Returns the USD price that will be charged.
   */
  async function checkPrice(model, input, maxCostUsd) {
    const cap = normaliseCap(maxCostUsd);
    let r;
    let j;
    try {
      r = await fetchFn(`${WAVESPEED_BASE}/api/v3/model/price`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_id: model.model_id, inputs: input }),
        signal: AbortSignal.timeout(PRICE_TIMEOUT_MS),
      });
      j = await r.json().catch(() => ({}));
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('Could not check the WaveSpeed price, so nothing was run. Try again.', 502);
    }
    if (!r.ok || Number(j?.code) !== 200) {
      const why = j?.message ? `: ${String(j.message).slice(0, 160)}` : '';
      throw new ProviderError(`WaveSpeed could not price this run, so nothing was run${why}`, 502);
    }
    const d = j.data || {};
    const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
    const seen = [num(d.discounted_price), num(d.price)].filter(Number.isFinite);
    const price = seen.length ? Math.max(...seen) : NaN;
    if (!Number.isFinite(price) || price < 0) {
      throw new ProviderError('WaveSpeed returned no usable price for this run, so nothing was run', 502);
    }
    if (price > cap) {
      throw new ProviderError(`WaveSpeed price $${price} is over the $${cap} cap for one generation`, 400);
    }
    return price;
  }

  /** Returns { id, pollUrl, price }. `maxCostUsd` is the per-generation cap (missing/invalid = 3). */
  async function submit(model, payload, { maxCostUsd } = {}) {
    const input = buildInput(model, payload);
    const price = await checkPrice(model, input, maxCostUsd);
    const r = await fetchFn(`${WAVESPEED_BASE}/api/v3/${model.model_id}`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j.code && Number(j.code) !== 200)) {
      throw new ProviderError(`WaveSpeed refused: ${j.message || j.error || r.status}`, r.status === 400 ? 400 : 502);
    }
    const d = j.data || {};
    if (!d.id) throw new ProviderError('WaveSpeed returned no task id');
    return { id: d.id, pollUrl: d.urls?.get || `${WAVESPEED_BASE}/api/v3/predictions/${d.id}/result`, price };
  }

  /** { state: 'running' } | { state: 'done', urls } | { state: 'failed', error }. */
  async function status(task) {
    // Only ever call WaveSpeed's own host with the key.
    const url = task.pollUrl && task.pollUrl.startsWith(`${WAVESPEED_BASE}/`)
      ? task.pollUrl
      : `${WAVESPEED_BASE}/api/v3/predictions/${encodeURIComponent(task.id)}/result`;
    const r = await fetchFn(url, { headers: authHeaders() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new ProviderError(`WaveSpeed status check failed (${r.status})`);
    const d = j.data || j;
    const s = String(d.status || '').toLowerCase();
    if (s === 'completed') {
      const urls = (d.outputs || []).map((o) => (typeof o === 'string' ? o : o?.url)).filter(Boolean);
      if (!urls.length) return { state: 'failed', error: 'WaveSpeed finished but returned no file' };
      return { state: 'done', urls };
    }
    if (FAILED.has(s)) return { state: 'failed', error: String(d.error || `WaveSpeed task ${s}`) };
    return { state: 'running' };
  }

  return { listModels, findModel, submit, status, checkPrice, resetCache: () => { cache = { at: 0, list: null }; } };
}
