// Catalogue (vidlab:<id>) models pass every input their own live params declare. Mocked network, real fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOF_STUDIO_MEDIA_DIR = mkdtempSync(path.join(os.tmpdir(), 'gen-'));
process.env.VIDLAB_API_KEY = 'fake-vidlab';
const { submit } = await import('../lib/bof/providers.js');

const F = new URL('./fixtures/catalogue/', import.meta.url);
const MODELS = {};
for (const f of ['vidlab-image.json', 'vidlab-video.json']) for (const m of JSON.parse(readFileSync(new URL(f, F), 'utf8')).data) MODELS[m.id] = { kind: m.kind, params: m.params };

function net() {
  const bodies = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
    let m;
    if ((m = /vidlab\.ai\/v1\/models\/([^?]+)$/.exec(u))) return MODELS[decodeURIComponent(m[1])] ? json({ data: { id: m[1], ...MODELS[decodeURIComponent(m[1])] } }) : json({}, 404);
    if (u.endsWith('/v1/generations')) { bodies.push(JSON.parse(init.body)); return json({ id: 'gen_1' }); }
    return json({}, 404);
  };
  return bodies;
}

test('kling-3.0-motion-control: the picture AND the driving video both reach VidLab', async () => {
  const bodies = net();
  await submit('vidlab:kling-3.0-motion-control', {
    prompt: 'dance', images_list: ['https://x/a.png'], video_url: 'https://x/drive.mp4', resolution: '720p', duration: 5,
  });
  assert.deepEqual(bodies[0], { model: 'kling-3.0-motion-control', input: { prompt: 'dance', resolution: '720p', images: ['https://x/a.png'], video: 'https://x/drive.mp4', duration: 5 }, max_cost_usd: 3 });
});

test('the driving video is found under any of the names the studio uses', async () => {
  for (const payload of [{ video_url: 'https://x/v.mp4' }, { videos_list: ['https://x/v.mp4'] }, { video_files: ['https://x/v.mp4'] }, { video: 'https://x/v.mp4' }]) {
    const bodies = net();
    await submit('vidlab:kling-3.0-motion-control', { prompt: 'p', images_list: ['https://x/a.png'], duration: 4, ...payload });
    assert.equal(bodies[0].input.video, 'https://x/v.mp4', JSON.stringify(payload));
  }
});

test('motion control without its video or picture is a plain 400, before anything is sent', async () => {
  const bodies = net();
  await assert.rejects(submit('vidlab:kling-3.0-motion-control', { prompt: 'p', images_list: ['https://x/a.png'], duration: 4 }), (e) => e.status === 400 && /needs a video \(video\)/.test(e.message));
  await assert.rejects(submit('vidlab:kling-3.0-motion-control', { prompt: 'p', video_url: 'https://x/v.mp4', duration: 4 }), (e) => e.status === 400 && /reference picture/.test(e.message));
  assert.equal(bodies.length, 0);
});

test('end image, audio and declared scalar fields go through; undeclared ones do not', async () => {
  let bodies = net();
  await submit('vidlab:kling-3.0-omni', { prompt: 'p', duration: 5, end_image: 'https://x/e.png', video_url: 'https://x/v.mp4', mode: 'ignored', extra: 'ignored', negative_prompt: 'blur', generate_audio: true, resolution: '720p', aspect_ratio: '9:16' });
  assert.deepEqual(bodies[0].input, { prompt: 'p', aspect_ratio: '9:16', resolution: '720p', duration: 5, video: 'https://x/v.mp4', end_image: 'https://x/e.png', negative_prompt: 'blur', generate_audio: true });
  bodies = net();
  await submit('vidlab:seedance-2.0', { prompt: 'p', duration: 5, last_image: 'https://x/e.png', audio_url: 'https://x/a.mp3', video_url: 'https://x/v.mp4' });
  assert.equal(bodies[0].input.end_image, 'https://x/e.png');
  assert.ok(!('audio' in bodies[0].input) && !('video' in bodies[0].input), 'seedance-2.0 declares neither');
  bodies = net();
  await submit('vidlab:vidlab-video-flash', { prompt: 'p', images_list: ['https://x/a.png'], audio_url: 'https://x/voice.mp3', text: 'hello there', accent: 'british', aspect_ratio: '9:16' });
  assert.deepEqual(bodies[0].input, { prompt: 'p', aspect_ratio: '9:16', images: ['https://x/a.png'], audio: 'https://x/voice.mp3', text: 'hello there', accent: 'british' });
});

test('legacy ids never get the generic extras (see legacyPayloads.test.mjs for the full snapshot)', async () => {
  const bodies = net();
  await submit('seedance-2-text-to-video', { prompt: 'p', duration: 5, video_url: 'https://x/v.mp4', end_image: 'https://x/e.png', negative_prompt: 'x', generate_audio: true });
  assert.deepEqual(bodies[0].input, { prompt: 'p', resolution: '720p', duration: 5 });
});
