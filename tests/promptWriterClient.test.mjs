import test from 'node:test';
import assert from 'node:assert/strict';
import {
  requestPrompt, fetchWriters, shouldHold, isAlreadyWritten, loadPrefs, savePrefs, pickWriter, formatStatus,
  PREFS_KEY, PromptWriterError,
} from '../packages/studio/src/promptWriter.js';

const res = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json });

test('requestPrompt: success returns the result, errors carry the server detail', async () => {
  const ok = await requestPrompt({ mode: 'write' }, { fetchImpl: async (url, o) => { assert.equal(url, '/api/bof/prompt'); assert.equal(o.method, 'POST'); return res(200, { ok: true, prompt: 'p' }); } });
  assert.equal(ok.prompt, 'p');
  await assert.rejects(
    requestPrompt({}, { fetchImpl: async () => res(422, { ok: false, detail: 'Claude declined to write this prompt. Reword it or pick another writer.', code: 'refusal' }) }),
    (e) => e instanceof PromptWriterError && e.code === 'refusal' && /declined/.test(e.message)
  );
  await assert.rejects(
    requestPrompt({}, { fetchImpl: async () => res(502, { detail: 'bad', code: 'bad_format', raw: 'RAW' }) }),
    (e) => e.code === 'bad_format' && e.raw === 'RAW'
  );
  await assert.rejects(requestPrompt({}, { fetchImpl: async () => { throw new TypeError('x'); } }), (e) => e.code === 'network');
  await assert.rejects(requestPrompt({}, { fetchImpl: async () => res(500, null) }), (e) => /failed/.test(e.message));
});

test('requestPrompt: the client timeout aborts the request', async () => {
  await assert.rejects(
    requestPrompt({}, { timeoutMs: 10, fetchImpl: (url, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('a'), { name: 'AbortError' })))) }),
    (e) => e.code === 'timeout'
  );
});

test('fetchWriters', async () => {
  const w = await fetchWriters({ fetchImpl: async () => res(200, { writers: [{ id: 'claude' }], caps: {} }) });
  assert.equal(w.writers.length, 1);
  await assert.rejects(fetchWriters({ fetchImpl: async () => res(403, { detail: 'nope', code: 'cross_site' }) }), (e) => e.code === 'cross_site');
});

test('UI-1: hold the result when the prompt or the pictures changed while writing', () => {
  const snap = { prompt: 'brief', urls: ['a', 'b'] };
  assert.equal(shouldHold({ snapshot: snap, current: { prompt: 'brief', urls: ['a', 'b'] } }), false);
  assert.equal(shouldHold({ snapshot: snap, current: { prompt: 'brief edited', urls: ['a', 'b'] } }), true);
  assert.equal(shouldHold({ snapshot: snap, current: { prompt: 'brief', urls: ['a'] } }), true);
  assert.equal(shouldHold({ snapshot: snap, current: { prompt: 'brief', urls: ['b', 'a'] } }), true);
});

test('stylist on an unedited written prompt is detected', () => {
  assert.equal(isAlreadyWritten('same', 'same'), true);
  assert.equal(isAlreadyWritten('edited', 'same'), false);
  assert.equal(isAlreadyWritten('x', null), false);
});

test('prefs round trip and tolerate junk', () => {
  const store = {};
  const storage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
  savePrefs(storage, { mode: 'stylist', writerKey: 'claude|claude-opus-5-5' });
  assert.ok(store[PREFS_KEY]);
  assert.deepEqual(loadPrefs(storage), { mode: 'stylist', writerKey: 'claude|claude-opus-5-5' });
  store[PREFS_KEY] = '{{{';
  assert.deepEqual(loadPrefs(storage), { mode: 'write', writerKey: null });
  assert.deepEqual(loadPrefs(null), { mode: 'write', writerKey: null });
});

test('pickWriter prefers the saved available writer, then the default, then any available', () => {
  const ws = [
    { id: 'claude', model: 'a', available: true, default: true },
    { id: 'claude', model: 'b', available: true },
    { id: 'gemini', model: 'g', available: false },
  ];
  assert.equal(pickWriter(ws, 'claude|b').model, 'b');
  assert.equal(pickWriter(ws, 'gemini|g').model, 'a');
  assert.equal(pickWriter(ws, null).model, 'a');
  assert.equal(pickWriter([{ id: 'x', model: 'y', available: false }], null), null);
});

test('formatStatus', () => {
  assert.equal(formatStatus({ cost_usd: 0.0624, ms: 14200 }, 'Claude Opus 5.5'), 'Claude Opus 5.5 · $0.06 · 14s');
  assert.equal(formatStatus({ cost_usd: null, ms: 5000 }, 'Gemini (Antigravity)'), 'Gemini (Antigravity) · 5s');
});
