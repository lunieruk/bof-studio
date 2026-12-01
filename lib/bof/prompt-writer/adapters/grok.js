// Grok adapter, plain fetch to xAI's Responses API. The key comes from process.env only.
//
// UNVERIFIED until the orchestrator's live proof (R16): system-role shape, max_output_tokens,
// usage field names, image input on grok-4.7. This adapter parses tolerantly.
// If the first live call 400/422s on shape, switch to POST /v1/chat/completions with
//   messages: [{ role:'system', content }, { role:'user', content:[{ type:'image_url',
//   image_url:{ url: dataUrl } }, { type:'text', text }] }], max_tokens
// and record here which shape worked.
// No automatic retry (R4). Errors never echo the Authorization header.

import { WriterError } from '../errors.js';

export const GROK_URL = 'https://api.x.ai/v1/responses';
export const GROK_TIMEOUT_MS = 150000;

function collectText(json) {
  if (typeof json?.output_text === 'string') return json.output_text;
  const parts = [];
  for (const item of json?.output || []) {
    for (const c of item?.content || []) {
      if (c?.type === 'output_text' && typeof c.text === 'string') parts.push(c.text);
    }
  }
  return parts.join('');
}
const hasRefusal = (json) =>
  (json?.output || []).some((item) => (item?.content || []).some((c) => c?.type === 'refusal'));

/** req as the Claude adapter; deps: { fetch, env } */
export async function callGrok(req, deps = {}) {
  const env = deps.env || process.env;
  const key = env.XAI_API_KEY;
  if (!key) throw new WriterError('writer_unavailable', 'Grok is unavailable: XAI_API_KEY is not set on this server.', 503);
  const doFetch = deps.fetch || globalThis.fetch;

  const userContent = [];
  for (const img of req.images || []) {
    userContent.push({ type: 'input_text', text: `Picture ${img.index}:` });
    userContent.push({ type: 'input_image', image_url: `data:${img.mediaType};base64,${img.base64}`, detail: 'high' });
  }
  userContent.push({ type: 'input_text', text: req.userText });
  const body = {
    model: req.model,
    input: [
      { role: 'system', content: req.system },
      { role: 'user', content: userContent },
    ],
    max_output_tokens: req.maxOutputTokens,
  };

  let res;
  try {
    res = await doFetch(GROK_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(req.timeoutMs || GROK_TIMEOUT_MS),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new WriterError('timeout', 'Grok took too long to answer. Try again, or pick another writer.', 504);
    }
    throw new WriterError('provider_error', 'Could not reach Grok. Try again in a moment.', 502);
  }

  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new WriterError('provider_error', 'xAI rejected the API key on this server (XAI_API_KEY).', 502);
    }
    if (res.status === 429) throw new WriterError('provider_error', 'xAI is rate-limiting this key. Wait a minute and try again.', 502);
    let m = String(json?.error?.message || json?.error || '').slice(0, 300);
    if (/api[ _-]?key|xai-/i.test(m)) m = 'key problem (message hidden)'; // never echo key fragments
    throw new WriterError('provider_error', `Grok returned an error (${res.status})${m ? `: ${m}` : ''}.`, 502);
  }

  const text = collectText(json);
  const u = json?.usage || {};
  const usage = {
    input_tokens: u.input_tokens ?? u.prompt_tokens ?? 0,
    output_tokens: u.output_tokens ?? u.completion_tokens ?? 0,
  };
  let stop = 'ok';
  if (hasRefusal(json)) stop = 'refusal';
  else if (json?.status === 'incomplete') stop = 'truncated';
  else if (!text.trim()) stop = 'refusal';
  return { text, usage, stop, model: req.model };
}
