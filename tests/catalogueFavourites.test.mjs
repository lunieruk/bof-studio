import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { rankFavourites, SEED_FAVOURITES, createFavouriteStore, parseUsage } from '../lib/bof/catalogue/favourites.js';

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 2);
const img = (...keys) => keys.map((key) => ({ key, kind: 'image' }));
const ALL = img(...SEED_FAVOURITES.image, 'vidlab:flux-2-pro', 'vidlab:qwen-image-3.0', 'vidlab:gpt-image-2');
const use = (key, n, ago = DAY, kind = 'image') => Array.from({ length: n }, () => ({ ts: NOW - ago, key, kind }));

test('with no usage the seeds are the favourites, in order', () => {
  assert.deepEqual(rankFavourites({ kind: 'image', entries: ALL, now: NOW }), SEED_FAVOURITES.image);
});

test('seeds are labelled as Haris\'s defaults and cover both kinds', () => {
  assert.equal(SEED_FAVOURITES.image[1], 'codex:gpt-image');
  assert.equal(SEED_FAVOURITES.video[3], 'wavespeed:wavespeed-ai/scail-2');
});

test('manual stars come first, then the most used, then seeds fill up to five', () => {
  const usage = [...use('vidlab:flux-2-pro', 5), ...use('vidlab:qwen-image-3.0', 2)];
  const r = rankFavourites({ kind: 'image', entries: ALL, usage, stars: ['vidlab:gpt-image-2'], now: NOW });
  assert.deepEqual(r.slice(0, 3), ['vidlab:gpt-image-2', 'vidlab:flux-2-pro', 'vidlab:qwen-image-3.0']);
  // 5 non-star slots: 2 used + 3 seeds
  assert.equal(r.length, 1 + 5);
  assert.deepEqual(r.slice(3), SEED_FAVOURITES.image.slice(0, 3));
});

test('top five by use in the last 30 days: old use does not count, ties go to the most recent', () => {
  const usage = [
    ...use('vidlab:a1', 9, 40 * DAY), // too old
    ...use('vidlab:a2', 3, 2 * DAY),
    ...use('vidlab:a3', 3, 1 * DAY),
    ...use('vidlab:a4', 4),
    ...use('vidlab:a5', 1), ...use('vidlab:a6', 1), ...use('vidlab:a7', 1),
  ];
  const entries = img('vidlab:a1', 'vidlab:a2', 'vidlab:a3', 'vidlab:a4', 'vidlab:a5', 'vidlab:a6', 'vidlab:a7');
  const r = rankFavourites({ kind: 'image', entries, usage, now: NOW, seeds: { image: [] } });
  assert.equal(r.length, 5);
  assert.deepEqual(r.slice(0, 3), ['vidlab:a4', 'vidlab:a3', 'vidlab:a2']);
  assert.ok(!r.includes('vidlab:a1'));
});

test('usage of the other kind and of models no longer listed is ignored; a star for a missing model is dropped', () => {
  const usage = [...use('vidlab:seedance-2.0', 8, DAY, 'video'), ...use('vidlab:gone', 8)];
  const r = rankFavourites({ kind: 'image', entries: ALL, usage, stars: ['vidlab:gone'], now: NOW });
  assert.deepEqual(r, SEED_FAVOURITES.image);
});

test('the usage log is appended on record, torn lines are skipped, stars toggle and persist', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fav-'));
  try {
    let t = 5;
    const store = createFavouriteStore({ dir, now: () => t++ });
    await store.recordUsage({ key: 'vidlab:nano-banana-pro', kind: 'image' });
    await store.recordUsage({ key: 'codex:gpt-image', kind: 'image' });
    const raw = await readFile(path.join(dir, 'model-usage.jsonl'), 'utf8');
    assert.equal(raw.trim().split('\n').length, 2);
    assert.deepEqual(JSON.parse(raw.split('\n')[0]), { ts: 5, key: 'vidlab:nano-banana-pro', kind: 'image' });
    assert.deepEqual(parseUsage(`${raw}{"ts":`).map((u) => u.key), ['vidlab:nano-banana-pro', 'codex:gpt-image']);
    assert.deepEqual(await store.setStar('vidlab:a', true), ['vidlab:a']);
    assert.deepEqual(await store.setStar('vidlab:b', true), ['vidlab:a', 'vidlab:b']);
    assert.deepEqual(await store.setStar('vidlab:a', true), ['vidlab:a', 'vidlab:b']);
    assert.deepEqual(await store.setStar('vidlab:a', false), ['vidlab:b']);
    assert.deepEqual(await createFavouriteStore({ dir }).readStars(), ['vidlab:b']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a log that cannot be written never throws', async () => {
  const store = createFavouriteStore({ dir: '/nonexistent-root-xyz/never', fs: { mkdir: async () => { throw new Error('read-only'); } } });
  await store.recordUsage({ key: 'vidlab:x', kind: 'image' });
});
