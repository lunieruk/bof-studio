import test from 'node:test';
import assert from 'node:assert/strict';
import { callClaude } from '../lib/bof/prompt-writer/adapters/claude.js';
import { callGrok } from '../lib/bof/prompt-writer/adapters/grok.js';

const IMG = { index: 1, mediaType: 'image/png', base64: 'QUJD' };
const baseReq = { model: 'claude-opus-5-5', system: 'SYS', userText: 'USER', images: [IMG], maxOutputTokens: 4000, effort: 'medium', timeoutMs: 150000 };

function fakeClient(response, { throws } = {}) {
  const calls = [];
  return {
    calls,
    client: {
      beta: { messages: { create: async (params, opts) => { calls.push({ params, opts }); if (throws) throw throws; return response; } } },
      messages: { create: async () => { throw new Error('the non-beta method must not be used'); } },
    },
  };
}

// ---------- Claude ----------
test('claude: request shape (beta method, adaptive thinking, effort, fallbacks, no prefill/tool_choice)', async () => {
  const f = fakeClient({
    content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: '<prompt>A' }, { type: 'text', text: ' B</prompt>' }],
    stop_reason: 'end_turn', model: 'claude-opus-5-5', usage: { input_tokens: 4100, output_tokens: 2300 },
  });
  const r = await callClaude(baseReq, { getClient: async () => f.client, env: {} });
  const { params, opts } = f.calls[0];
  assert.deepEqual(params.thinking, { type: 'adaptive' });
  assert.deepEqual(params.output_config, { effort: 'medium' });
  assert.deepEqual(params.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(params.fallbacks, 'default');
  assert.ok(!('tool_choice' in params));
  assert.equal(params.max_tokens, 4000);
  assert.equal(params.system, 'SYS');
  assert.equal(params.messages.length, 1);
  assert.equal(params.messages.at(-1).role, 'user');
  const c = params.messages[0].content;
  assert.deepEqual(c[0], { type: 'text', text: 'Picture 1:' });
  assert.deepEqual(c[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
  assert.deepEqual(c.at(-1), { type: 'text', text: 'USER' });
  assert.equal(opts.maxRetries, 0);
  assert.equal(r.text, '<prompt>A B</prompt>'); // joined, thinking skipped
  assert.deepEqual(r.usage, { input_tokens: 4100, output_tokens: 2300 });
  assert.equal(r.stop, 'ok');
});

test('claude: effort from env, fallback can be switched off, reports the model that answered', async () => {
  const f = fakeClient({ content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn', model: 'claude-fable-5-2', usage: {} });
  const r = await callClaude({ ...baseReq, effort: undefined }, { getClient: async () => f.client, env: { BOF_PROMPT_EFFORT: 'high', BOF_PROMPT_CLAUDE_FALLBACK: '0' } });
  assert.equal(f.calls[0].params.output_config.effort, 'high');
  assert.ok(!('betas' in f.calls[0].params) && !('fallbacks' in f.calls[0].params));
  assert.equal(r.model, 'claude-fable-5-2');
  assert.deepEqual(r.usage, { input_tokens: 0, output_tokens: 0 });
});

test('claude: stop reasons map to refusal / truncated', async () => {
  for (const [reason, want] of [['refusal', 'refusal'], ['max_tokens', 'truncated'], ['end_turn', 'ok']]) {
    const f = fakeClient({ content: [{ type: 'text', text: '' }], stop_reason: reason, usage: { input_tokens: 5, output_tokens: 7 } });
    const r = await callClaude(baseReq, { getClient: async () => f.client, env: {} });
    assert.equal(r.stop, want);
    assert.equal(r.usage.output_tokens, 7); // usage survives, so the cost is still counted
  }
});

test('claude: errors become plain WriterErrors and never carry the key', async () => {
  const cases = [
    [Object.assign(new Error('boom'), { status: 401 }), 'provider_error', /ANTHROPIC_API_KEY/],
    [Object.assign(new Error('boom'), { name: 'APIConnectionTimeoutError' }), 'timeout', /too long/],
    [Object.assign(new Error('boom'), { status: 429 }), 'provider_error', /rate-limiting/],
    [Object.assign(new Error('boom'), { status: 400, error: { error: { message: 'bad thing' } } }), 'provider_error', /bad thing/],
    [new Error('socket hang up'), 'provider_error', /Could not reach Claude/],
  ];
  for (const [throws, code, re] of cases) {
    const f = fakeClient(null, { throws });
    await assert.rejects(callClaude(baseReq, { getClient: async () => f.client, env: {} }), (e) => e.code === code && re.test(e.message));
  }
});

test('claude: missing key or SDK is writer_unavailable naming the variable', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(callClaude(baseReq, {}), (e) => e.code === 'writer_unavailable' && e.status === 503 && /ANTHROPIC_API_KEY/.test(e.message));
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

// ---------- Grok ----------
function fakeFetch(status, json, capture) {
  return async (url, opts) => {
    capture.url = url;
    capture.opts = opts;
    return { ok: status >= 200 && status < 300, status, json: async () => json };
  };
}
const gReq = { ...baseReq, model: 'grok-4.7' };

test('grok: bearer header, input_image data URL, output_text and usage (responses shape)', async () => {
  const cap = {};
  const r = await callGrok(gReq, {
    env: { XAI_API_KEY: 'test-key-value' },
    fetch: fakeFetch(200, { output: [{ content: [{ type: 'output_text', text: 'hi ' }, { type: 'output_text', text: 'there' }] }], usage: { input_tokens: 10, output_tokens: 5 } }, cap),
  });
  assert.equal(cap.url, 'https://api.x.ai/v1/responses');
  assert.equal(cap.opts.headers.Authorization, 'Bearer test-key-value');
  const body = JSON.parse(cap.opts.body);
  assert.deepEqual(body.input[0], { role: 'system', content: 'SYS' });
  const parts = body.input[1].content;
  assert.deepEqual(parts[1], { type: 'input_image', image_url: 'data:image/png;base64,QUJD', detail: 'high' });
  assert.deepEqual(parts.at(-1), { type: 'input_text', text: 'USER' });
  assert.equal(body.max_output_tokens, 4000);
  assert.ok(cap.opts.signal);
  assert.equal(r.text, 'hi there');
  assert.deepEqual(r.usage, { input_tokens: 10, output_tokens: 5 });
});

test('grok: output_text shortcut, chat-style usage names, incomplete, refusal, empty', async () => {
  const run = (json) => callGrok(gReq, { env: { XAI_API_KEY: 'k' }, fetch: fakeFetch(200, json, {}) });
  const a = await run({ output_text: 'plain', usage: { prompt_tokens: 3, completion_tokens: 4 } });
  assert.deepEqual([a.text, a.usage], ['plain', { input_tokens: 3, output_tokens: 4 }]);
  assert.equal((await run({ output_text: 'cut', status: 'incomplete' })).stop, 'truncated');
  assert.equal((await run({ output: [{ content: [{ type: 'refusal', refusal: 'no' }] }] })).stop, 'refusal');
  assert.equal((await run({ output_text: '   ' })).stop, 'refusal');
});

test('grok: 401 is provider_error without echoing the header or key', async () => {
  const cap = {};
  await assert.rejects(
    callGrok(gReq, { env: { XAI_API_KEY: 'SECRET-KEY-123' }, fetch: fakeFetch(401, { error: { message: 'bad key Bearer SECRET-KEY-123' } }, cap) }),
    (e) => e.code === 'provider_error' && /XAI_API_KEY/.test(e.message) && !e.message.includes('SECRET-KEY-123') && !/Bearer/.test(e.message)
  );
  await assert.rejects(callGrok(gReq, { env: {}, fetch: fakeFetch(200, {}, cap) }), (e) => e.code === 'writer_unavailable' && /XAI_API_KEY/.test(e.message));
  await assert.rejects(callGrok(gReq, { env: { XAI_API_KEY: 'k' }, fetch: async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); } }), (e) => e.code === 'timeout');
  await assert.rejects(callGrok(gReq, { env: { XAI_API_KEY: 'k' }, fetch: fakeFetch(400, { error: { message: 'bad shape' } }, cap) }), (e) => /bad shape/.test(e.message));
});

test('grok: does not retry', async () => {
  let n = 0;
  await assert.rejects(callGrok(gReq, { env: { XAI_API_KEY: 'k' }, fetch: async () => { n++; throw new Error('net'); } }));
  assert.equal(n, 1);
});
