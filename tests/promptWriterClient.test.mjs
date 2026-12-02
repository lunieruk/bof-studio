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
  assert.deepEqual(loadPrefs(storage), { mode: 'stylist', writerKey: 'claude|claude-opus-5-5', persona: null });
  store[PREFS_KEY] = '{{{';
  assert.deepEqual(loadPrefs(storage), { mode: 'write', writerKey: null, persona: null });
  assert.deepEqual(loadPrefs(null), { mode: 'write', writerKey: null, persona: null });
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

import { fetchPersonas, facePictureFor, faceFirst, withFace } from '../packages/studio/src/promptWriter.js';

test('fetchPersonas: returns the list, empty is fine, errors carry detail', async () => {
  const l = await fetchPersonas({ fetchImpl: async (url) => { assert.equal(url, '/api/bof/personas'); return res(200, { personas: [{ id: 'ann', name: 'Ann' }, { bad: 1 }] }); } });
  assert.deepEqual(l, [{ id: 'ann', name: 'Ann' }]);
  assert.deepEqual(await fetchPersonas({ fetchImpl: async () => res(200, { personas: [] }) }), []);
  await assert.rejects(fetchPersonas({ fetchImpl: async () => res(403, { detail: 'nope', code: 'cross_site' }) }), (e) => e.code === 'cross_site');
  await assert.rejects(fetchPersonas({ fetchImpl: async () => res(200, {}) }), /Could not load/);
});

test('prefs: persona is saved, and old saved prefs without it load as null', () => {
  const mem = {};
  const storage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => { mem[k] = v; } };
  savePrefs(storage, { mode: 'stylist', writerKey: 'claude|x', persona: 'ann' });
  assert.deepEqual(loadPrefs(storage), { mode: 'stylist', writerKey: 'claude|x', persona: 'ann' });
  mem[PREFS_KEY] = JSON.stringify({ mode: 'stylist', writerKey: 'claude|x' });
  assert.equal(loadPrefs(storage).persona, null);
  mem[PREFS_KEY] = JSON.stringify({ persona: 5 });
  assert.equal(loadPrefs(storage).persona, null);
  savePrefs(storage, { mode: 'write', writerKey: null });
  assert.equal(JSON.parse(mem[PREFS_KEY]).persona, null);
});

test('facePictureFor: 1 only while the face is still picture 1', () => {
  const f = { id: 'ann', name: 'Ann', url: 'u1' };
  assert.equal(facePictureFor(f, ['u1', 'p']), 1);
  assert.equal(facePictureFor(f, ['p', 'u1']), undefined);
  assert.equal(facePictureFor(null, ['u1']), undefined);
  assert.equal(facePictureFor(f, []), undefined);
});

test('faceFirst: moves the face to the front, removes duplicates, reports when it is gone', () => {
  assert.deepEqual(faceFirst(['a', 'f', 'b', 'f'], 'f'), { urls: ['f', 'a', 'b'], present: true });
  assert.deepEqual(faceFirst(['f', 'a'], 'f'), { urls: ['f', 'a'], present: true });
  assert.deepEqual(faceFirst(['a', 'b'], 'f'), { urls: ['a', 'b'], present: false });
  assert.deepEqual(faceFirst(['a'], null), { urls: ['a'], present: false });
});

test('withFace: swaps the old face for the new one at index 0; None removes it', () => {
  assert.deepEqual(withFace(['old', 'p'], 'old', 'new'), ['new', 'p']);
  assert.deepEqual(withFace(['p'], null, 'new'), ['new', 'p']);
  assert.deepEqual(withFace(['old', 'p'], 'old', null), ['p']);
  assert.deepEqual(withFace(['p', 'new'], 'old', 'new'), ['new', 'p']);
});

// ---------- Auto ----------
import {
  AUTO_MODE_LABEL, labelsStale, autoPicturesStale, loadAutoLabels, saveAutoLabels, pictureStrip, AUTO_LABELS_KEY,
} from '../packages/studio/src/promptWriter.js';

const memStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

test('Auto: prefs accept auto; the label is one constant', () => {
  const storage = memStore();
  savePrefs(storage, { mode: 'auto', writerKey: null });
  assert.equal(loadPrefs(storage).mode, 'auto');
  assert.equal(AUTO_MODE_LABEL, 'Auto');
});

test('Auto: labelsStale compares by value, not identity', () => {
  assert.equal(labelsStale(['a', 'b'], ['a', 'b'].slice()), false);
  assert.equal(labelsStale(['a', 'b'], ['b', 'a']), true);
  assert.equal(labelsStale(['a', 'b'], ['a']), true);
  assert.equal(labelsStale(null, ['a']), false);
});

test('Auto: stale warning only while the box holds @image_ numbers; no stored list in Auto counts as stale', () => {
  const rec = { urls: ['a', 'b'] };
  assert.equal(autoPicturesStale({ record: rec, prompt: 'Use @image_1', urls: ['a', 'b'], mode: 'auto' }), false);
  assert.equal(autoPicturesStale({ record: rec, prompt: 'Use @image_1', urls: ['a', 'c'], mode: 'auto' }), true);
  assert.equal(autoPicturesStale({ record: rec, prompt: 'my brief', urls: ['a', 'c'], mode: 'auto' }), false);
  assert.equal(autoPicturesStale({ record: null, prompt: 'Use @image_1', urls: ['a'], mode: 'auto' }), true);
  assert.equal(autoPicturesStale({ record: null, prompt: 'Use @image_1', urls: ['a'], mode: 'write' }), false);
});

test('Auto: the labelled picture list survives a reload and tolerates junk', () => {
  const storage = memStore();
  saveAutoLabels(storage, { urls: ['a', 'b'] });
  assert.deepEqual(loadAutoLabels(storage), { urls: ['a', 'b'], face: null });
  saveAutoLabels(storage, null);
  assert.equal(loadAutoLabels(storage), null);
  storage.setItem(AUTO_LABELS_KEY, '{bad');
  assert.equal(loadAutoLabels(storage), null);
  storage.setItem(AUTO_LABELS_KEY, JSON.stringify({ urls: [1] }));
  assert.equal(loadAutoLabels(storage), null);
  assert.equal(loadAutoLabels(null), null);
});

test('Auto: pictureStrip pairs each label with its link; unknown is flagged', () => {
  const strip = pictureStrip([{ n: 1, role: 'face', label: "Chelsea's face" }, { n: 2, role: 'unknown', label: 'not identified' }], ['u1', 'u2']);
  assert.deepEqual(strip, [
    { n: 1, label: "Chelsea's face", role: 'face', url: 'u1', unknown: false },
    { n: 2, label: 'not identified', role: 'unknown', url: 'u2', unknown: true },
  ]);
  assert.deepEqual(pictureStrip(null, []), []);
});

// ---------- review fixes (2 Dec 2026) ----------
import { autoRecordMatches } from '../packages/studio/src/promptWriter.js';

test('fix 6: a re-uploaded face link for the same persona is not a picture change; anything else is', () => {
  const rec = { urls: ['face-old', 'coat', 'jeans'], face: { id: 'chelsea', n: 1 } };
  const chelsea = { id: 'chelsea', name: 'Chelsea', url: 'face-new' };
  const stale = (urls, pf) => autoPicturesStale({ record: rec, prompt: 'Use @image_1', urls, mode: 'auto', personaFace: pf });
  assert.equal(stale(['face-new', 'coat', 'jeans'], chelsea), false);
  assert.equal(autoRecordMatches(rec, ['face-new', 'coat', 'jeans'], chelsea), true);
  assert.equal(stale(['face-new', 'jeans', 'coat'], chelsea), true); // other slots by value
  assert.equal(stale(['face-new', 'coat', 'jeans'], { ...chelsea, id: 'maddie' }), true); // another persona
  assert.equal(stale(['face-new', 'coat', 'jeans'], null), true); // no persona attached
  assert.equal(stale(['face-new', 'coat'], chelsea), true);
  assert.equal(autoPicturesStale({ record: { urls: ['a', 'b'], face: null }, prompt: '@image_1', urls: ['x', 'b'], mode: 'auto', personaFace: chelsea }), true);
});

test('fix 6: the face slot survives a save and reload; junk face data is dropped', () => {
  const storage = memStore();
  saveAutoLabels(storage, { urls: ['a', 'b'], face: { id: 'chelsea', n: 1 } });
  assert.deepEqual(loadAutoLabels(storage), { urls: ['a', 'b'], face: { id: 'chelsea', n: 1 } });
  storage.setItem(AUTO_LABELS_KEY, JSON.stringify({ urls: ['a'], face: { id: 3, n: 'x' } }));
  assert.deepEqual(loadAutoLabels(storage), { urls: ['a'], face: null });
});

test('fix 8: with no stored list, the stale warning stays limited to Auto (never Write or Stylist)', () => {
  for (const mode of ['write', 'stylist']) {
    assert.equal(autoPicturesStale({ record: null, prompt: 'Use @image_1 for her face', urls: ['a'], mode }), false);
  }
});

test('fix 7: only an image-target result changes the saved Auto record; video writes leave it alone', async () => {
  const { autoRecordAfterApply } = await import('../packages/studio/src/promptWriter.js');
  assert.equal(autoRecordAfterApply({ mode: 'write', target: 'video' }, ['v'], null), undefined);
  assert.equal(autoRecordAfterApply({ mode: 'write', target: 'image' }, ['a'], null), null);
  assert.equal(autoRecordAfterApply({ mode: 'stylist', target: 'image' }, ['a'], null), null);
  assert.deepEqual(autoRecordAfterApply({ mode: 'auto', target: 'image' }, ['a', 'b'], { id: 'chelsea', n: 1 }), { urls: ['a', 'b'], face: { id: 'chelsea', n: 1 } });
});

// ---------- Change it ----------
import { loadConvo, saveConvo, changeRequestBody, describeChanged, convoMatches, CONVO_KEY } from '../packages/studio/src/promptWriter.js';

const convoStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };

test('convo: save, load, clear; junk and missing fields are dropped', () => {
  const st = convoStore();
  assert.equal(loadConvo(st), null);
  saveConvo(st, { brief: 'cream hoodie', changes: ['hood up', 7], written: 'P', target: 'image' });
  assert.deepEqual(loadConvo(st), { brief: 'cream hoodie', changes: ['hood up'], written: 'P', target: 'image' });
  saveConvo(st, null);
  assert.equal(loadConvo(st), null);
  st.setItem(`${CONVO_KEY}:image`, '{bad');
  assert.equal(loadConvo(st), null);
  st.setItem(`${CONVO_KEY}:image`, JSON.stringify({ brief: 'x' }));
  assert.equal(loadConvo(st), null);
});

test('changeRequestBody sends the prompt as it is now and the ask, with the same writer and pictures', () => {
  const b = changeRequestBody({ mode: 'auto', target: 'image', writer: { id: 'claude-sub', model: 'm' }, brief: 'b', urls: ['u1'], modelName: 'GPT Image', prompt: 'P', ask: 'hood up' });
  assert.deepEqual(b, { mode: 'auto', target: 'image', writer: 'claude-sub', model: 'm', brief: 'b', image_urls: ['u1'], model_name: 'GPT Image', change: { prompt: 'P', ask: 'hood up' } });
});

test('describeChanged', () => {
  assert.equal(describeChanged(null), null);
  assert.equal(describeChanged({ added: [], more: 0, removed: 0 }), null);
  assert.equal(describeChanged({ added: ['Hood up.'], more: 0, removed: 1 }), 'Now: Hood up. (1 line removed)');
  assert.equal(describeChanged({ added: ['A.', 'B.'], more: 2, removed: 0 }), 'Now: A. B. (+2 more)');
});

test('convo is kept per bar: a video write never wipes the image conversation', () => {
  const st = convoStore();
  saveConvo(st, { brief: 'img', changes: [], written: 'I', target: 'image' });
  saveConvo(st, { brief: 'vid', changes: [], written: 'V', target: 'video' });
  assert.equal(loadConvo(st, 'image').brief, 'img');
  assert.equal(loadConvo(st, 'video').brief, 'vid');
  saveConvo(st, null, 'video');
  assert.equal(loadConvo(st, 'image').brief, 'img');
});

test('convoMatches: exact or mostly kept counts; an unrelated prompt does not', () => {
  const c = { written: 'She wears a cream hoodie. Hood down. White earmuffs. Gold hoops.' };
  assert.equal(convoMatches(c, c.written), true);
  assert.equal(convoMatches(c, 'She wears a cream hoodie. Hood up. White earmuffs. Gold hoops.'), true);
  assert.equal(convoMatches(c, 'A man walks a dog in the park. Sunny.'), false);
  assert.equal(convoMatches(c, ''), false);
  assert.equal(convoMatches(null, 'x'), false);
  // Codex PW-5: keeping one of two old sentences inside a long new prompt is a new prompt, not this conversation.
  const two = { written: 'She wears a cream hoodie. Gold hoops.' };
  assert.equal(convoMatches(two, 'She wears a cream hoodie. A man walks a dog. It is sunny. A red car passes. Rain later.'), false);
  assert.equal(convoMatches(two, 'She wears a cream hoodie. Silver hoops.'), true);
  // Codex NEW-1: repeats count, so repeating a kept sentence cannot pad out a mostly new prompt.
  const rep = { written: 'Keep this. Drop this.' };
  assert.equal(convoMatches(rep, 'Keep this. Keep this. Keep this. New one. New two. New three.'), false);
});
