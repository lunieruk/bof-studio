// Claude adapter, via @anthropic-ai/sdk. The SDK is imported inside the default client factory
// so the rest of the library (and its tests) run without node_modules.
//
// Facts used (claude-api skill, checked 1 Dec 2026): adaptive thinking, effort in
// output_config, no prefill, no forced tool_choice, thinking can't be disabled on Opus 5.5,
// check stop_reason for "refusal" and "max_tokens". Server-side refusal fallbacks are the
// beta `server-side-fallback-2026-07-01` with `fallbacks: "default"`, so we call
// client.beta.messages.create. The model that actually answered is in response.model.
// No automatic retries (R4): maxRetries is 0 and a failed call is reported, never repeated.

import { WriterError } from '../errors.js';

export const CLAUDE_TIMEOUT_MS = 150000;
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export async function defaultClaudeClient() {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new WriterError('writer_unavailable', 'Claude is unavailable: ANTHROPIC_API_KEY is not set on this server.', 503);
  }
  let mod;
  try {
    mod = await import('@anthropic-ai/sdk');
  } catch {
    throw new WriterError('writer_unavailable', 'Claude is unavailable: the @anthropic-ai/sdk package is not installed on this server.', 503);
  }
  const Anthropic = mod.default || mod.Anthropic;
  return new Anthropic({ timeout: CLAUDE_TIMEOUT_MS, maxRetries: 0 });
}

function content(images, userText) {
  const parts = [];
  for (const img of images) {
    parts.push({ type: 'text', text: `Picture ${img.index}:` });
    parts.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.base64 } });
  }
  parts.push({ type: 'text', text: userText });
  return parts;
}

function mapError(err) {
  if (err instanceof WriterError) return err;
  const status = err?.status;
  const name = err?.name || '';
  if (name === 'APIConnectionTimeoutError' || err?.code === 'ETIMEDOUT' || name === 'TimeoutError' || name === 'AbortError') {
    return new WriterError('timeout', 'Claude took too long to answer. Try again, or pick another writer.', 504);
  }
  if (status === 401 || status === 403) {
    return new WriterError('provider_error', 'Anthropic rejected the API key on this server (ANTHROPIC_API_KEY).', 502);
  }
  if (status === 429) return new WriterError('provider_error', 'Anthropic is rate-limiting this key. Wait a minute and try again.', 502);
  if (typeof status === 'number') {
    const m = String(err?.error?.error?.message || '').slice(0, 300);
    return new WriterError('provider_error', `Claude returned an error (${status})${m ? `: ${m}` : ''}.`, 502);
  }
  return new WriterError('provider_error', 'Could not reach Claude. Try again in a moment.', 502);
}

/**
 * req: { model, system, userText, images, maxOutputTokens, effort, timeoutMs }
 * deps: { getClient(), env }
 * returns { text, usage: { input_tokens, output_tokens }, stop: 'ok'|'refusal'|'truncated', model }
 */
export async function callClaude(req, deps = {}) {
  const env = deps.env || process.env;
  const client = await (deps.getClient || defaultClaudeClient)();
  const params = {
    model: req.model,
    max_tokens: req.maxOutputTokens,
    system: req.system,
    thinking: { type: 'adaptive' },
    output_config: { effort: req.effort || env.BOF_PROMPT_EFFORT || 'medium' },
    messages: [{ role: 'user', content: content(req.images || [], req.userText) }],
  };
  if (env.BOF_PROMPT_CLAUDE_FALLBACK !== '0') {
    params.betas = [FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  let res;
  try {
    res = await client.beta.messages.create(params, { timeout: req.timeoutMs || CLAUDE_TIMEOUT_MS, maxRetries: 0 });
  } catch (err) {
    throw mapError(err);
  }
  const blocks = Array.isArray(res?.content) ? res.content : [];
  const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
  const usage = {
    input_tokens: res?.usage?.input_tokens || 0,
    output_tokens: res?.usage?.output_tokens || 0,
  };
  let stop = 'ok';
  if (res?.stop_reason === 'refusal') stop = 'refusal';
  else if (res?.stop_reason === 'max_tokens') stop = 'truncated';
  return { text, usage, stop, model: res?.model || req.model };
}
