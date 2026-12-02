// Stylist-frozen: Auto mode is a separate mode, and Stylist and Write must behave exactly as before
// it was added. These hashes were captured on the untouched code (main 3dbf98f) before any Auto
// edit. If one changes, Stylist or Write changed: that needs Haris's say-so, not a hash bump.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildStylistTask, buildWriteTask } from '../lib/bof/prompt-writer/briefs.js';
import { assembleStylistPrompt, parseStylistTags } from '../lib/bof/prompt-writer/fixedBlocks.js';

const h = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
const RB = 'RULEBOOK TEXT S1 X1';
const ANS = `<picture_roles>face=1 product=2</picture_roles><recipe>ffg</recipe><colour_word>navy</colour_word><pieces>coat</pieces><self_check>ok</self_check><eye_checks>q</eye_checks><product_noun>navy puffer.</product_noun><product_details>shape, colour (chevron quilting);</product_details><wearing>She wears it open
over a navy bodysuit</wearing><feet>Barefoot on the carpet</feet><extras>No bag, no hat, no scarf, no belt.</extras><metal>Silver.</metal><pose>Pose: weight on one hip</pose><logo>badge</logo>`;

const FROZEN = {
  stylist_none: '92356e537e979099adeabc82f12fc73ae6198efede67f645559a73f9d39657f2',
  stylist_two: '38b38a236503cca6fb7910cefac25f893695e3b7111884436dce7b775927cf8b',
  stylist_face1: '05aac31e6b60b94cc3b986e9024b23badd97b1fae871fa837a3e22c9c7f9c8e3',
  stylist_face2_three: '6ad1c58e0ddd63bbf8eff50af2ddd093102baf28b6304210651fb8e160b4a183',
  write_image: 'fe4dd4268ba24cb62ae5f8fc6278e53772fd268cf60ae3ab8d418d27c8b42f44',
  write_video: '298a0e40e44d4a15a2c4e8d1f19bc07b57535d8840670bc7f5f8319c86bd11c1',
  assemble_roles: 'c963e212759b0b71705224f30927c187d5a1c4087fc5b8586b24635210283223',
  assemble_face2: 'caad18e31dbd6aafcef25d62d5a569204c4d7fde57b078f1578d23ba53e44200',
};

test('Stylist and Write task text and Stylist assembly are byte-identical to before Auto mode', () => {
  const t = parseStylistTags(ANS);
  const cases = {
    stylist_none: buildStylistTask({ brief: 'navy jacket', pictureCount: 0, rulebookText: RB }),
    stylist_two: buildStylistTask({ brief: 'navy jacket', pictureCount: 2, rulebookText: RB }),
    stylist_face1: buildStylistTask({ brief: 'navy jacket', pictureCount: 2, rulebookText: RB, facePicture: 1 }),
    stylist_face2_three: buildStylistTask({ brief: '', pictureCount: 3, rulebookText: RB, facePicture: 2 }),
    write_image: buildWriteTask({ brief: 'make the coat navy', target: 'image', modelName: 'Nano Banana Pro', pictureCount: 3 }),
    write_video: buildWriteTask({ brief: 'a walk', target: 'video', modelName: '', pictureCount: 0 }),
    assemble_roles: assembleStylistPrompt({ slots: t, rolesText: t.picture_roles, pictureCount: 2, raw: ANS }),
    assemble_face2: assembleStylistPrompt({ slots: t, rolesText: t.picture_roles, pictureCount: 3, raw: ANS, facePicture: 2 }),
  };
  for (const [k, v] of Object.entries(cases)) assert.equal(h(v), FROZEN[k], `${k} changed`);
});

// Validation messages and picture loading, captured on the untouched index.js (main 3dbf98f).
import { writePrompt } from '../lib/bof/prompt-writer/index.js';
import { createLedger } from '../lib/bof/prompt-writer/cost.js';
import { readFileSync } from 'node:fs';

const noFs = { readFile: async () => { throw new Error('none'); }, mkdir: async () => {}, appendFile: async () => {} };
const urls = (n) => Array.from({ length: n }, (_, i) => `https://vidlab.ai/${i}.png`);
const FROZEN_ERRORS = [
  [{ mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(5) }, 'At most 4 pictures can be sent to the prompt writer.'],
  [{ mode: 'write', target: 'image', brief: 'x', image_urls: urls(5) }, 'At most 4 pictures can be sent to the prompt writer.'],
  [{ mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(3), face_picture: 3 }, 'The face picture must be picture 1 or 2, one the prompt writer is shown.'],
  [{ mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(1), face_picture: 2 }, 'The face picture must be picture 1, one the prompt writer is shown.'],
  [{ mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(2), face_picture: 0 }, 'The face picture must be picture 1 or 2, one the prompt writer is shown.'],
  [{ mode: 'write', target: 'image', brief: 'x', image_urls: urls(1), face_picture: 1 }, 'A face picture only applies to the Stylist.'],
  [{ mode: 'stylist', target: 'video', brief: 'x' }, 'The Stylist works for images only.'],
];

test('Stylist and Write validation messages are unchanged', async () => {
  const deps = { env: { ANTHROPIC_API_KEY: 'x' }, mediaDir: '/nonexistent', fs: noFs, ledger: createLedger({ dailyCap: 5 }) };
  for (const [req, msg] of FROZEN_ERRORS) {
    await assert.rejects(writePrompt(req, deps), (e) => e.code === 'bad_request' && e.status === 400 && e.message === msg, msg);
  }
});

test('Stylist still loads only the first two pictures', async () => {
  const loaded = [];
  const deps = {
    env: { ANTHROPIC_API_KEY: 'x' }, mediaDir: '/nonexistent', fs: noFs, ledger: createLedger({ dailyCap: 5 }),
    rulebookDeps: { readFile: async (p) => readFileSync(p), cwd: process.cwd() },
    loadImages: async (u, d) => { loaded.push([u, d.max]); return u.map((_, i) => ({ index: i + 1, mediaType: 'image/png', base64: 'QQ', bytes: 1 })); },
    callClaude: async () => { throw new Error('stop here'); },
  };
  await assert.rejects(writePrompt({ mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(4) }, deps));
  assert.deepEqual(loaded, [[urls(2), undefined]]);
});
