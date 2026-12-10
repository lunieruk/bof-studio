// A paid fal run is written to disk before the studio answers, and the background sweep saves it to
// MEDIA_DIR even if the page that started it is gone. No paid calls: every fal request is a mock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const media = mkdtempSync(path.join(os.tmpdir(), 'faljobs-media-'));
process.env.BOF_STUDIO_MEDIA_DIR = media;
process.env.FAL_KEY = 'fake-fal-key';
process.env.BOF_FAL_INCLUDE = 'bytedance/seedance-2.0/fast/text-to-video';
const raw = JSON.parse(readFileSync(new URL('./fixtures/catalogue/fal-models.json', import.meta.url), 'utf8')).models;
const T2V = 'bytedance/seedance-2.0/fast/text-to-video';

let falState = 'IN_PROGRESS';
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  calls.push(u);
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
  if (u.startsWith('https://api.fal.ai/v1/models/pricing/estimate')) {
    const body = JSON.parse(init.body);
    return json({ items: body.items.map((_, index) => ({ index, status: 'complete', cost_subtotal: '0.454652800' })) });
  }
  if (u.startsWith('https://api.fal.ai/v1/models')) return json({ models: raw.filter((m) => m.endpoint_id === T2V) });
  if (u === `https://queue.fal.run/${T2V}`) return json({ request_id: 'fal-req-9', status_url: 'https://queue.fal.run/bytedance/seedance-2.0/requests/fal-req-9/status', response_url: 'https://queue.fal.run/bytedance/seedance-2.0/requests/fal-req-9' });
  if (u.endsWith('/fal-req-9/status')) return json({ status: falState });
  if (u.endsWith('/fal-req-9')) return json({ video: { url: 'https://v3.fal.media/files/out.mp4' } });
  if (u === 'https://v3.fal.media/files/out.mp4') return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('MP4').buffer };
  throw new Error(`unexpected call ${u}`);
};
// Quiet the one log line per paid run.
const log = console.log;
console.log = (...a) => { if (!String(a[0]).startsWith('[providers] fal')) log(...a); };

const { submit, result, sweepJobs } = await import('../lib/bof/providers.js');

test('a fal run is recorded on disk with its fal request id, then saved by the sweep once fal finishes', async () => {
  const out = await submit(`fal:${T2V}`, { prompt: 'a cup', duration: 4, resolution: '480p', aspect_ratio: '9:16' });
  assert.equal(out.provider, 'fal');
  const rec = JSON.parse(readFileSync(path.join(media, 'jobs', `${out.request_id}.json`), 'utf8'));
  assert.deepEqual([rec.provider, rec.taskId, rec.modelId, rec.state, rec.priceUsd], ['fal', 'fal-req-9', T2V, 'submitted', 0.4546528]);
  assert.equal(JSON.stringify(rec).includes('fake-fal-key'), false);

  assert.equal((await result(out.request_id)).status, 'processing');
  falState = 'COMPLETED';
  // The page is gone and the job is old enough that the sweep owns it.
  const later = Date.now() + 60 * 60 * 1000;
  const swept = await sweepJobs({ now: later });
  assert.deepEqual(swept.saved, [out.request_id]);
  assert.ok(existsSync(path.join(media, `${out.request_id}-0.mp4`)));
  assert.equal(readdirSync(path.join(media, 'jobs')).filter((n) => n.endsWith('.json')).length, 0);
  const again = await result(out.request_id);
  assert.equal(again.status, 'completed');
  assert.equal(again.url, `/api/media/${out.request_id}-0.mp4`);
});

test('a run fal refuses before any spend leaves no job record behind', async () => {
  const before = readdirSync(path.join(media, 'jobs')).length;
  await assert.rejects(submit(`fal:${T2V}`, { prompt: 'a cup', duration: 99 }), /not offered/);
  assert.equal(readdirSync(path.join(media, 'jobs')).length, before);
});
