// Snapshot of the exact VidLab request body each of the 16 legacy ids produces. Recorded from the
// code BEFORE the generic-input change (UPDATE_SNAPSHOT=1 rewrites it; never do that to "fix" a failure).
// The payloads are deliberately rich: they carry video, audio, end-frame and scalar fields that the
// legacy routes have always ignored, and those must stay ignored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOF_STUDIO_MEDIA_DIR = mkdtempSync(path.join(os.tmpdir(), 'legacy-'));
process.env.VIDLAB_API_KEY = 'fake-vidlab';
delete process.env.KIE_API_KEY;
const { ROUTES, submit } = await import('../lib/bof/providers.js');

const F = new URL('./fixtures/catalogue/', import.meta.url);
const fx = (n) => JSON.parse(readFileSync(new URL(n, F), 'utf8'));
const MODELS = {};
for (const m of [...fx('vidlab-image.json').data, ...fx('vidlab-video.json').data]) MODELS[m.id] = { kind: m.kind, params: m.params };
MODELS['seedance-2.0-fast'] = MODELS['seedance-2.0']; // not in the saved fixture; same shape

const SNAP = new URL('./fixtures/legacy-vidlab-payloads.json', import.meta.url);

const RICH = {
  prompt: 'p', aspect_ratio: '9:16', resolution: '720p', duration: 6, seed: 7, generate_audio: false, negative_prompt: 'blur',
  images_list: ['https://x/a.png', 'https://x/b.png'], image_url: 'https://x/c.png',
  video_url: 'https://x/v.mp4', videos_list: ['https://x/v.mp4'], video_files: ['https://x/v.mp4'],
  audio_url: 'https://x/s.mp3', audios_list: ['https://x/s.mp3'], end_image: 'https://x/e.png', last_image: 'https://x/e.png', mode: 'x', text: 'hi', n: 3, name: 'n',
};
const IMAGE_ENDPOINTS = Object.keys(ROUTES).filter((e) => ROUTES[e].kind === 'image');

async function capture() {
  const out = {};
  for (const [endpoint, route] of Object.entries(ROUTES).filter(([, r]) => !r.kieOnly)) { // the kie-only Omni route is covered by omni*.test.mjs
    const meta = MODELS[route.vidlab];
    const bodies = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
      if (/vidlab\.ai\/v1\/models\//.test(u)) return json({ data: { id: route.vidlab, ...meta } });
      if (u.endsWith('/v1/generations')) { bodies.push(JSON.parse(init.body)); return json({ id: 'gen_1' }); }
      return json({}, 404);
    };
    const kinds = {
      rich: { ...RICH, ...(IMAGE_ENDPOINTS.includes(endpoint) ? { duration: undefined, resolution: '2k' } : {}) },
      minimal: { prompt: 'p' },
    };
    for (const [label, payload] of Object.entries(kinds)) {
      try { await submit(endpoint, payload); out[`${endpoint}/${label}`] = bodies.pop() ?? null; } catch (e) { out[`${endpoint}/${label}`] = { error: e.message }; }
    }
  }
  return out;
}

test('the 16 legacy ids produce exactly the VidLab payloads they produced before the generic-input change', async () => {
  const now = await capture();
  assert.equal(Object.keys(now).length, 32);
  if (process.env.UPDATE_SNAPSHOT === '1' || !existsSync(SNAP)) writeFileSync(SNAP, JSON.stringify(now, null, 2) + '\n');
  assert.deepEqual(now, JSON.parse(readFileSync(SNAP, 'utf8')));
});
