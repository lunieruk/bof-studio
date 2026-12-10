// fal.ai adapter: read a short list of fal video models, turn each model's own input schema into
// the shape the WaveSpeed adapter already maps the studio's payload onto, price each run before it
// is sent, submit it to fal's queue, poll it, and hand back the result links.
//
// Everything external (fetch, env, clock) is injected through `deps` with real defaults, so the unit
// tests run with no network and no key. The key is read from env FAL_KEY by name only; it is never
// logged, returned or put in an error message. Nothing here imports next/*.
//
// Shapes, from https://fal.ai/docs (Queue API and Platform APIs), checked live on 10 Dec 2026:
//   models   GET  https://api.fal.ai/v1/models?endpoint_id=a&endpoint_id=b&expand=openapi-3.0
//            -> { models: [{ endpoint_id, metadata: { display_name, category, description, status }, openapi }] }
//            Up to 10 ids per call. One unknown id makes the whole call answer 404 "Endpoint(s) not found".
//   estimate POST https://api.fal.ai/v1/models/pricing/estimate { items: [{ endpoint_id, input }] }
//            -> { items: [{ status: complete|partial|unavailable, cost_subtotal: "1.219680000", error }] }
//            cost_subtotal is the list price before any discount. fal calls it advisory ("can differ slightly
//            from the billed amount") and gives no binding maximum, so a run is refused unless the estimate plus
//            10% fits under the cap.
//   submit   POST https://queue.fal.run/<endpoint_id>   Authorization: Key <key>, JSON body = the model's input
//            -> { request_id, status_url, response_url }
//   status   GET  status_url -> { status: IN_QUEUE | IN_PROGRESS | COMPLETED, error? }  (COMPLETED + error = failed)
//   result   GET  response_url -> the model's output, e.g. { video: { url, content_type }, seed }

import { ProviderError } from './errors.js';
import { buildInput, schemaToParams, normaliseCap } from './wavespeed.js';

export const FAL_API = 'https://api.fal.ai/v1';
export const FAL_QUEUE = 'https://queue.fal.run';
export const LIST_TTL_MS = 10 * 60 * 1000;
export const LIST_TIMEOUT_MS = 20000;
export const PRICE_TIMEOUT_MS = 20000;
export const PRICE_MARGIN = 1.1;
const FIND_CHUNK = 10;

// The fal video models the picker lists (10 Dec 2026: Seedance and Kling, the families BOF uses).
// Each was priced live by fal's own estimate endpoint with a prompt and, where needed, a picture. Left out on purpose, because a run is
// never sent without a price: Veo 3.1 (fal answers "not_supported" when asked to price it) and
// Seedance 2.5 image-to-video, standard and flash (fal answers "cannot predict any quantity").
// Override with BOF_FAL_INCLUDE (comma-separated endpoint ids).
export const DEFAULT_FAL_MODELS = [
  'bytedance/seedance-2.0/fast/text-to-video',
  'bytedance/seedance-2.0/fast/image-to-video',
  'bytedance/seedance-2.0/fast/reference-to-video',
  'bytedance/seedance-2.5/reference-to-video',
  'bytedance/seedance-2.5/flash/text-to-video',
  'bytedance/seedance-2.5/flash/reference-to-video',
  'kling/v4/text-to-video',
  'kling/v4/image-to-video',
  'kling/v4/flash/text-to-video',
  'kling/v4/flash/image-to-video',
  'fal-ai/kling-video/v3/standard/text-to-video',
  'fal-ai/kling-video/v3/standard/image-to-video',
  'fal-ai/kling-video/v3/pro/text-to-video',
  'fal-ai/kling-video/v3/pro/image-to-video',
  'fal-ai/kling-video/o3/standard/reference-to-video',
  'fal-ai/kling-video/o3/pro/reference-to-video',
];

export function parseFalInclude(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_FAL_MODELS;
  return [...new Set(String(value).split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)+$/.test(s) && !s.split('/').some((seg) => /^\.+$/.test(seg))))];
}

// fal names its upload fields by convention instead of tagging them. These names are the only ones
// that ever receive the studio's pictures. "middle_image_urls", "elements" and the like are never
// filled automatically. Video and sound inputs are not offered at all: fal cannot price a run that
// has one in advance (its estimate depends on the clip's length), and nothing runs without a price.
const MEDIA_NAMES = {
  image_url: 'image/*',
  image_urls: 'image/*',
  start_image_url: 'image/*',
  first_frame_url: 'image/*',
  first_frame_image_url: 'image/*',
  reference_image_urls: 'image/*',
  end_image_url: 'image/*',
  last_frame_url: 'image/*',
  last_image_url: 'image/*',
};
const NOT_OFFERED = new Set(['video_url', 'video_urls', 'audio_url', 'audio_urls']);
// On a reference-to-video model the pictures are references, never the first or last frame.
const FRAME_FIELDS = new Set(['start_image_url', 'end_image_url', 'first_frame_url', 'first_frame_image_url', 'last_frame_url', 'last_image_url']);

// Fields the studio must never set on a fal model, even if it sent something under that name.
const NEVER_SEND = new Set(['end_user_id', 'sync_mode', 'enable_safety_checker', 'return_last_frame', 'webhook_url']);

/** `{ anyOf: [{ type: 'string' }, { type: 'null' }] }` -> `{ type: 'string' }` (other keys kept). */
function unwrapNullable(prop) {
  if (!prop || !Array.isArray(prop.anyOf)) return prop || {};
  const real = prop.anyOf.filter((b) => b && b.type !== 'null');
  if (real.length !== 1) return { ...prop };
  const { anyOf, ...rest } = prop;
  return { ...rest, ...real[0] };
}

const leadingInt = (v) => {
  const m = /^(\d+)\s*s?$/.exec(String(v).trim());
  return m ? Number(m[1]) : NaN;
};

/** The model's input schema inside its OpenAPI document (the POST body of the submit path). */
export function inputSchemaOf(openapi) {
  if (!openapi?.paths || !openapi?.components?.schemas) return null;
  for (const [p, item] of Object.entries(openapi.paths)) {
    if (/\/requests\//.test(p) || !item?.post) continue;
    const ref = item.post.requestBody?.content?.['application/json']?.schema?.$ref;
    const name = ref && ref.split('/').pop();
    if (name && openapi.components.schemas[name]) return openapi.components.schemas[name];
  }
  return null;
}

/**
 * fal input schema -> the request_schema shape wavespeed.js reads:
 *  - nullable fields unwrapped; media fields tagged with x-accept by name;
 *  - a duration offered as strings ("auto", "4" ... "15", or "8s") keeps only the numbered choices
 *    and gets minimum/maximum, so the studio shows a slider and never sends "auto" (fal cannot
 *    price an "auto" length, and nothing is run without a price);
 *  - "auto" is dropped from aspect_ratio and 9:16 is put first (BOF makes vertical videos);
 *  - fields the studio must not set are left out.
 */
export function toRequestSchema(inputSchema, { reference = false } = {}) {
  const src = inputSchema || {};
  const properties = {};
  for (const [name, raw] of Object.entries(src.properties || {})) {
    if (NEVER_SEND.has(name) || NOT_OFFERED.has(name)) continue;
    if (reference && FRAME_FIELDS.has(name)) continue;
    const prop = unwrapNullable(raw);
    if (MEDIA_NAMES[name]) {
      const isArray = prop.type === 'array' || /_urls$/.test(name);
      properties[name] = { type: isArray ? 'array' : 'string', 'x-accept': MEDIA_NAMES[name] };
      if (isArray && prop.maxItems) properties[name].maxItems = prop.maxItems;
      continue;
    }
    if (name === 'duration' && Array.isArray(prop.enum)) {
      const numbered = prop.enum.filter((v) => Number.isFinite(leadingInt(v)));
      if (numbered.length) {
        const nums = numbered.map(leadingInt);
        properties[name] = { type: 'string', enum: numbered, minimum: Math.min(...nums), maximum: Math.max(...nums) };
        continue;
      }
    }
    if (name === 'aspect_ratio' && Array.isArray(prop.enum)) {
      const list = prop.enum.filter((v) => String(v).toLowerCase() !== 'auto');
      if (list.includes('9:16')) list.splice(list.indexOf('9:16'), 1), list.unshift('9:16');
      if (list.length) { properties[name] = { ...prop, enum: list }; continue; }
    }
    properties[name] = prop;
  }
  const order = (src['x-fal-order-properties'] || Object.keys(src.properties || {})).filter((n) => n in properties);
  const required = (src.required || []).filter((n) => n in properties);
  // Kling 4.0 takes a prompt or a multi-shot prompt, so fal marks neither required. The studio
  // never sends a multi-shot prompt, so here the prompt is required (fal refuses a run without one).
  if ('prompt' in properties && 'multi_prompt' in (src.properties || {}) && !required.includes('prompt')) required.push('prompt');
  return { type: 'object', properties, required, 'x-order-properties': order };
}

/** A fal model in the same shape the WaveSpeed helpers take: { model_id, api_schema, ... }. */
export function toModel(raw) {
  const request_schema = toRequestSchema(inputSchemaOf(raw.openapi), { reference: /\/reference-to-video$/.test(String(raw.endpoint_id)) });
  const md = raw.metadata || {};
  return {
    model_id: raw.endpoint_id,
    name: md.display_name || raw.endpoint_id,
    category: md.category || '',
    description: md.description || '',
    status: md.status || 'active',
    api_schema: { api_schemas: [{ request_schema }] },
    priceFrom: null, // USD per second for the cheapest choice, from fal's own estimate (picker label only)
  };
}

export { schemaToParams };

/**
 * The studio payload -> the request body. Same mapping and the same 400 errors as WaveSpeed, plus:
 * a numeric duration is matched to the model's own spelling of it ("5" or "5s").
 */
export function buildFalInput(model, payload) {
  const props = model.api_schema.api_schemas[0].request_schema.properties || {};
  const p = { ...payload };
  const d = props.duration;
  if (d?.enum && p.duration !== undefined && p.duration !== null && p.duration !== '') {
    const want = leadingInt(p.duration);
    const hit = d.enum.find((v) => leadingInt(v) === want);
    if (hit === undefined) {
      throw new ProviderError(`duration ${p.duration}s is not offered for this model. Choose ${d.minimum}-${d.maximum}s`, 400);
    }
    p.duration = hit;
  }
  const input = buildInput(model, p);
  if (d && input.duration === undefined) {
    // No length chosen: fal would pick one itself and the price could not be checked first.
    throw new ProviderError('Choose a video length (duration) for this model', 400);
  }
  return input;
}

// fal's own public example picture, only ever used to ask fal for a sample price (never sent to a model).
const SAMPLE_IMAGE = 'https://storage.googleapis.com/falserverless/example_inputs/seedance_2/input.png';
const resRank = (v) => { const m = /(\d+)\s*(p|k)/i.exec(String(v)); return m ? Number(m[1]) * (m[2].toLowerCase() === 'k' ? 1000 : 1) : Infinity; };

/** The cheapest ordinary run of a model (5 s or its shortest length, lowest resolution, its own sound default), for the picker label. */
export function samplePriceInput(model) {
  const props = model.api_schema.api_schemas[0].request_schema.properties || {};
  const required = model.api_schema.api_schemas[0].request_schema.required || [];
  const input = {};
  if ('prompt' in props) input.prompt = 'price check';
  const d = props.duration;
  let seconds = 5;
  if (d) {
    const lo = Number.isFinite(d.minimum) ? d.minimum : 5;
    const hi = Number.isFinite(d.maximum) ? d.maximum : 5;
    seconds = Math.min(Math.max(5, lo), hi);
    input.duration = d.enum ? d.enum.find((v) => leadingInt(v) === seconds) : seconds;
    if (input.duration === undefined) return null;
  }
  if (props.resolution?.enum) input.resolution = [...props.resolution.enum].sort((a, b) => resRank(a) - resRank(b))[0];
  if (props.aspect_ratio?.enum) input.aspect_ratio = props.aspect_ratio.enum[0];
  if (props.generate_audio) input.generate_audio = typeof props.generate_audio.default === 'boolean' ? props.generate_audio.default : true;
  for (const name of required) {
    if (input[name] !== undefined) continue;
    const p = props[name] || {};
    if (!/image\//.test(p['x-accept'] || '')) return null; // needs a video or sound: no sample price
    input[name] = p.type === 'array' ? [SAMPLE_IMAGE] : SAMPLE_IMAGE;
  }
  return { input, seconds };
}

// Only ever send the key to fal's own queue hosts (the main one and fal's documented backup).
export const QUEUE_ORIGINS = [FAL_QUEUE, 'https://queue.falrun.com'];
const onQueueHost = (u) => {
  try { return QUEUE_ORIGINS.includes(new URL(u).origin); } catch { return false; }
};

/**
 * The status and result addresses for a fal request: the ones fal returned when they are on its
 * queue host, otherwise rebuilt from the request id (fal's documented form uses the model's first
 * two path parts: queue.fal.run/<owner>/<app>/requests/<id>), so a paid run is never dropped.
 */
export function queueUrls(task) {
  if (onQueueHost(task.statusUrl) && onQueueHost(task.responseUrl)) return { statusUrl: task.statusUrl, responseUrl: task.responseUrl };
  const [owner, app] = String(task.modelId || '').split('/');
  if (!owner || !app || !/^[A-Za-z0-9._-]+$/.test(String(task.id))) throw new ProviderError('fal request address is missing', 502);
  const base = `${FAL_QUEUE}/${owner}/${app}/requests/${encodeURIComponent(task.id)}`;
  return { statusUrl: `${base}/status`, responseUrl: base };
}

/** The output files of a finished fal run: video first, then a list of videos, then pictures. */
export function outputUrls(out) {
  const one = (f) => (typeof f === 'string' ? f : f?.url);
  const list = [];
  if (out?.video) list.push(one(out.video));
  if (Array.isArray(out?.videos)) list.push(...out.videos.map(one));
  if (!list.filter(Boolean).length) {
    if (Array.isArray(out?.images)) list.push(...out.images.map(one));
    if (out?.image) list.push(one(out.image));
  }
  return list.filter((u) => typeof u === 'string' && /^https:\/\//.test(u));
}

export function createFal(deps = {}) {
  const env = deps.env || process.env;
  const fetchFn = deps.fetch || globalThis.fetch;
  const now = deps.now || Date.now;
  let cache = { at: 0, list: null };
  const unknownIds = new Set(); // ids fal answered 404 for: not asked again until restart

  const key = () => {
    const k = env.FAL_KEY;
    if (!k) throw new ProviderError('FAL_KEY is not set on the server', 500);
    return k;
  };
  const authHeaders = () => ({ Authorization: `Key ${key()}` });

  async function getJson(url, timeoutMs = LIST_TIMEOUT_MS) {
    const r = await fetchFn(url, { headers: authHeaders(), signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, j };
  }

  /** fal's Find call, chunked; a chunk that 404s (one unknown id) is retried id by id. */
  async function findMany(path, allIds, pick, extra = '') {
    const out = [];
    const ids = allIds.filter((id) => !unknownIds.has(id));
    for (let i = 0; i < ids.length; i += FIND_CHUNK) {
      const chunk = ids.slice(i, i + FIND_CHUNK);
      const qs = (list) => list.map((id) => `endpoint_id=${encodeURIComponent(id)}`).join('&') + extra;
      const res = await getJson(`${FAL_API}/${path}?${qs(chunk)}`);
      if (res.ok) { out.push(...pick(res.j)); continue; }
      if (res.status !== 404) throw new Error(`fal ${path} call failed (${res.status})`);
      for (const id of chunk) {
        const one = await getJson(`${FAL_API}/${path}?${qs([id])}`);
        if (one.ok) out.push(...pick(one.j));
        else if (one.status === 404) unknownIds.add(id);
        else throw new Error(`fal ${path} call failed (${one.status})`);
      }
    }
    return out;
  }

  /** The chosen fal models with their input schemas and unit prices. Cached ~10 minutes. */
  async function listModels({ fresh = false } = {}) {
    if (!fresh && cache.list && now() - cache.at < LIST_TTL_MS) return cache.list;
    try {
      const ids = parseFalInclude(env.BOF_FAL_INCLUDE);
      const raws = await findMany('models', ids, (j) => (Array.isArray(j?.models) ? j.models : []), '&expand=openapi-3.0');
      const models = raws
        .filter((m) => m?.endpoint_id && ids.includes(m.endpoint_id) && m.openapi && (m.metadata?.status || 'active') === 'active')
        .map(toModel)
        .filter((m) => Object.keys(m.api_schema.api_schemas[0].request_schema.properties).length);
      // The picker's "from $x/s" label. The real price of each run is still asked for before it runs.
      try { await labelPrices(models); } catch { /* labels stay blank */ }
      models.sort((a, b) => ids.indexOf(a.model_id) - ids.indexOf(b.model_id));
      cache = { at: now(), list: models };
      return models;
    } catch (err) {
      if (cache.list) return cache.list; // serve the last good copy
      throw err;
    }
  }

  /** One estimate call (up to 20 at a time) for the cheapest sample run of each model -> priceFrom per second. */
  async function labelPrices(models) {
    for (let i = 0; i < models.length; i += 20) {
      const chunk = models.slice(i, i + 20).map((m) => ({ m, s: samplePriceInput(m) })).filter((x) => x.s);
      if (!chunk.length) continue;
      const r = await fetchFn(`${FAL_API}/models/pricing/estimate`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: chunk.map(({ m, s }) => ({ endpoint_id: m.model_id, input: s.input })) }),
        signal: AbortSignal.timeout(PRICE_TIMEOUT_MS),
      });
      if (!r.ok) continue;
      const j = await r.json().catch(() => ({}));
      for (const item of Array.isArray(j?.items) ? j.items : []) {
        const x = chunk[item.index];
        const cost = Number(item.cost_subtotal);
        if (x && item.status === 'complete' && Number.isFinite(cost) && cost > 0) x.m.priceFrom = Math.round((cost / x.s.seconds) * 1000) / 1000;
      }
    }
  }

  async function findModel(modelId) {
    const list = await listModels();
    const m = list.find((x) => x.model_id === modelId);
    if (!m) throw new ProviderError(`fal model ${modelId} is not available in BOF Studio`, 404);
    return m;
  }

  /**
   * Asks fal what this exact request will cost. Refuses (never guesses) when the estimate call
   * fails, or the item is not fully priced, or carries no numeric cost. Returns the USD list price.
   */
  async function checkPrice(model, input, maxCostUsd) {
    const cap = normaliseCap(maxCostUsd);
    let r;
    let j;
    try {
      r = await fetchFn(`${FAL_API}/models/pricing/estimate`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ endpoint_id: model.model_id, input }] }),
        signal: AbortSignal.timeout(PRICE_TIMEOUT_MS),
      });
      j = await r.json().catch(() => ({}));
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('Could not check the fal price, so nothing was run. Try again.', 502);
    }
    if (!r.ok) throw new ProviderError(`fal could not price this run (${r.status}), so nothing was run`, 502);
    const item = Array.isArray(j?.items) ? j.items[0] : null;
    if (!item || item.status !== 'complete') {
      const why = item?.error?.message ? `: ${String(item.error.message).slice(0, 160)}` : '';
      throw new ProviderError(`fal cannot price this run in advance, so nothing was run${why}`, 400);
    }
    const price = typeof item.cost_subtotal === 'string' || typeof item.cost_subtotal === 'number' ? Number(item.cost_subtotal) : NaN;
    if (!Number.isFinite(price) || price < 0) {
      throw new ProviderError('fal returned no usable price for this run, so nothing was run', 502);
    }
    if (price * PRICE_MARGIN > cap) {
      throw new ProviderError(`fal price $${price.toFixed(2)} is over the $${cap} cap for one generation (fal's estimate can be slightly off, so 10% is kept spare)`, 400);
    }
    return price;
  }

  /** Returns { id, statusUrl, responseUrl, price }. `maxCostUsd` is the per-generation cap (missing/invalid = 3). */
  async function submit(model, payload, { maxCostUsd } = {}) {
    const input = buildFalInput(model, payload);
    const price = await checkPrice(model, input, maxCostUsd);
    let r;
    try {
      r = await fetchFn(`${FAL_QUEUE}/${model.model_id}`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
    } catch (err) {
      // The request may or may not have reached fal: say so rather than invite a blind resend.
      const e = new ProviderError('The connection to fal dropped while sending; it may or may not be running. Check fal before sending again.', 502);
      e.uncertain = true;
      e.code = 'uncertain';
      throw e;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = typeof j.detail === 'string' ? j.detail : Array.isArray(j.detail) ? j.detail.map((d) => d?.msg).filter(Boolean).join('; ') : j.error || r.status;
      throw new ProviderError(`fal refused: ${String(msg).slice(0, 300)}`, r.status === 400 || r.status === 422 ? 400 : 502);
    }
    if (!j.request_id) throw new ProviderError('fal returned no request id');
    return { id: j.request_id, statusUrl: j.status_url, responseUrl: j.response_url, price };
  }

  /** { state: 'running' } | { state: 'done', urls } | { state: 'failed', error }. Task: { id, modelId, statusUrl?, responseUrl? }. */
  async function status(task) {
    const { statusUrl, responseUrl } = queueUrls(task);
    const r = await fetchFn(statusUrl, { headers: authHeaders() });
    const s = await r.json().catch(() => ({}));
    if (!r.ok) throw new ProviderError(`fal status check failed (${r.status})`);
    const st = String(s.status || '').toUpperCase();
    if (st !== 'COMPLETED') return { state: 'running' };
    if (s.error) return { state: 'failed', error: `fal: ${String(s.error).slice(0, 300)}` };
    const rr = await fetchFn(responseUrl, { headers: authHeaders() });
    const out = await rr.json().catch(() => ({}));
    if (!rr.ok) {
      const msg = typeof out.detail === 'string' ? out.detail : Array.isArray(out.detail) ? out.detail.map((d) => d?.msg).filter(Boolean).join('; ') : rr.status;
      if (rr.status >= 500 || rr.status === 422 || rr.status === 499) return { state: 'failed', error: `fal: ${String(msg).slice(0, 300)}` };
      throw new ProviderError(`fal result could not be read (${rr.status})`);
    }
    const urls = outputUrls(out);
    if (!urls.length) return { state: 'failed', error: 'fal finished but returned no file' };
    return { state: 'done', urls };
  }

  return { listModels, findModel, submit, status, checkPrice, resetCache: () => { cache = { at: 0, list: null }; } };
}
