// Library lane: the writer takes a persona name and a room picture. Without them, nothing changes
// (the frozen-prompt tests cover that byte for byte); with them, the written prompt uses the name and
// the chosen room instead of "Chelsea" and the white bedroom.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildStylistTask } from '../lib/bof/prompt-writer/briefs.js';
import { assembleStylistPrompt, parseStylistTags, SETTING } from '../lib/bof/prompt-writer/fixedBlocks.js';
import { buildAutoTask, assembleAutoPrompt, parseAutoTags } from '../lib/bof/prompt-writer/autoLabel.js';
import { writePrompt } from '../lib/bof/prompt-writer/index.js';
import { createLedger } from '../lib/bof/prompt-writer/cost.js';

const RB = 'RULEBOOK TEXT S1 X1';
const ANS = (roles) => `<picture_roles>${roles}</picture_roles><recipe>r</recipe><colour_word>navy</colour_word><pieces>coat</pieces><self_check>ok</self_check><eye_checks>q</eye_checks><product_noun>navy puffer</product_noun><product_details>chevron quilting</product_details><wearing>She wears it open over a navy bodysuit.</wearing><feet>Barefoot on the carpet.</feet><extras>No bag, no hat, no scarf, no belt.</extras><metal>gold</metal><pose>weight on one hip</pose><logo>badge</logo>`;

test('Stylist task uses the persona name, and the rulebook text is left alone', () => {
  const t = buildStylistTask({ brief: 'navy jacket', pictureCount: 2, rulebookText: 'Chelsea rule S1', facePicture: 1, faceName: 'Ann' });
  assert.match(t.system, /makes his persona Ann wear it/);
  assert.match(t.userText, /Picture 1 is Ann's face/);
  assert.ok(!/Chelsea/.test(t.userText));
  assert.match(t.system, /Chelsea rule S1/); // rulebook is not rewritten
  const d = buildStylistTask({ brief: 'x', pictureCount: 2, rulebookText: RB, facePicture: 1 });
  assert.match(d.userText, /Chelsea's face/);
});

test('Stylist assembly warnings use the persona name', () => {
  const t = parseStylistTags(ANS('product=1'));
  const out = assembleStylistPrompt({ slots: t, rolesText: t.picture_roles, pictureCount: 1, raw: '', faceName: 'Ann' });
  assert.ok(out.warnings.some((w) => w.includes('will not be Ann')));
  assert.ok(!out.warnings.some((w) => w.includes('Chelsea')));
});

test('Stylist with a room: the room is told to the writer and written with the room reference', () => {
  const task = buildStylistTask({ brief: 'navy jacket', pictureCount: 3, rulebookText: RB, facePicture: 1, faceName: 'Ann', roomPicture: 3 });
  assert.equal(task.sentPictures, 3);
  assert.match(task.userText, /Picture 3 is the room: it is already known, so do not describe it as a product/);
  assert.match(task.userText, /Picture 2 is the product photo/);
  assert.match(task.userText, /"face=1 product=2"/);
  assert.match(task.system, /her room/);
  const t = parseStylistTags(ANS('face=1 product=2'));
  const out = assembleStylistPrompt({ slots: t, rolesText: t.picture_roles, pictureCount: 3, raw: '', facePicture: 1, roomPicture: 3 });
  assert.match(out.prompt, /Use @image_3 for the room only\./);
  assert.match(out.prompt, /Setting: full-length mirror selfie in the room from @image_3;/);
  assert.ok(!out.prompt.includes(SETTING));
  assert.ok(!/white fitted wardrobes/.test(out.prompt));
  assert.match(out.prompt, /Use @image_1 for her face/);
  assert.match(out.prompt, /Use @image_2 for the navy puffer/);
  assert.deepEqual(out.warnings, []);
});

test('Stylist with the room as picture 2 (no product photo): product is none, room still used', () => {
  const t = parseStylistTags(ANS('face=1'));
  const out = assembleStylistPrompt({ slots: t, rolesText: t.picture_roles, pictureCount: 2, raw: '', facePicture: 1, roomPicture: 2 });
  assert.match(out.prompt, /Use @image_2 for the room only\./);
  assert.ok(!/@image_2 for the navy/.test(out.prompt));
});

test('Stylist with a room never names the room as the product, even if the writer does', () => {
  const t = parseStylistTags(ANS('face=1 product=3'));
  const out = assembleStylistPrompt({ slots: t, rolesText: t.picture_roles, pictureCount: 3, raw: '', facePicture: 1, roomPicture: 3 });
  assert.ok(!/@image_3 for the navy/.test(out.prompt));
  assert.match(out.prompt, /Use @image_2 for the navy puffer/);
});

const AUTO_ANS = `<pictures>
1: face
2: product | top | navy puffer | chevron quilting | logo=badge
3: product | bottoms | kitchen | wrongly labelled | logo=none
</pictures><recipe>r</recipe><colour_word>navy</colour_word><pieces>p</pieces><self_check>ok</self_check><eye_checks>q</eye_checks><wearing>She wears the navy puffer open.</wearing><feet>Barefoot.</feet><extras>No bag, no hat, no scarf, no belt.</extras><metal>gold</metal><pose>weight on one hip</pose><setting>default</setting><conflicts>none</conflicts><clash>none</clash>`;

test('Auto task: persona name and the room is announced as known', () => {
  const t = buildAutoTask({ brief: 'x', shown: [1, 2, 3], rulebookText: 'Chelsea S1', facePicture: 1, faceName: 'Ann', roomPicture: 3 });
  assert.match(t.system, /persona Ann's face/);
  assert.match(t.system, /That model is not Ann/);
  assert.match(t.userText, /Picture 1 is Ann's face/);
  assert.match(t.userText, /Picture 3 is the room: it is already known/);
  assert.match(t.system, /Chelsea S1/);
  const d = buildAutoTask({ brief: 'x', shown: [1, 2], rulebookText: RB, facePicture: 1 });
  assert.match(d.userText, /Chelsea's face/);
  assert.ok(!/is the room/.test(d.userText));
});

test('Auto with a room: a wrong writer label cannot turn the room into a product; setting uses the room', () => {
  const tags = parseAutoTags(AUTO_ANS);
  const out = assembleAutoPrompt({ tags, shown: [1, 2, 3], facePicture: 1, raw: AUTO_ANS, faceName: 'Ann', roomPicture: 3 });
  assert.match(out.prompt, /Use @image_3 for the room only\./);
  assert.match(out.prompt, /Setting: full-length mirror selfie in the room from @image_3;/);
  assert.ok(!/@image_3 for the kitchen/.test(out.prompt));
  assert.equal(out.pictures.find((p) => p.n === 1).label, "Ann's face");
  assert.equal(out.pictures.find((p) => p.n === 3).role, 'scene');
  assert.ok(!out.warnings.some((w) => /Chelsea|not in the outfit/.test(w)));
});

test('Auto without face_name still says Chelsea (default unchanged)', () => {
  const tags = parseAutoTags(AUTO_ANS);
  const out = assembleAutoPrompt({ tags, shown: [1, 2, 3], facePicture: 1, raw: AUTO_ANS });
  assert.equal(out.pictures.find((p) => p.n === 1).label, "Chelsea's face");
  const none = assembleAutoPrompt({ tags: parseAutoTags(AUTO_ANS.replace('1: face', '1: unknown | blur')), shown: [1, 2, 3], raw: AUTO_ANS });
  assert.ok(none.warnings.some((w) => w.includes('will not be Chelsea')));
});

// ---- request validation and the pictures sent ----
const noFs = { readFile: async () => { throw new Error('none'); }, mkdir: async () => {}, appendFile: async () => {} };
const urls = (n) => Array.from({ length: n }, (_, i) => `https://vidlab.ai/${i}.png`);
const mkDeps = (extra = {}) => ({
  env: { ANTHROPIC_API_KEY: 'x' }, mediaDir: '/nonexistent', fs: noFs, ledger: createLedger({ dailyCap: 5 }),
  rulebookDeps: { readFile: async (p) => readFileSync(p), cwd: process.cwd() },
  loadImages: async (u) => u.map((_, i) => ({ index: i + 1, mediaType: 'image/png', base64: 'QQ', bytes: 1 })),
  ...extra,
});
const rejects = (req, re) => assert.rejects(writePrompt(req, mkDeps()), (e) => e.code === 'bad_request' && re.test(e.message));

test('validation: bad face_name and room_picture are refused', async () => {
  const base = { mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(3) };
  await rejects({ ...base, room_picture: 0 }, /room picture must be one of/);
  await rejects({ ...base, room_picture: 4 }, /room picture must be one of/);
  await rejects({ ...base, room_picture: 1.5 }, /room picture must be one of/);
  await rejects({ ...base, room_picture: '3' }, /room picture must be one of/);
  await rejects({ ...base, face_picture: 1, room_picture: 1 }, /cannot be the same/);
  await rejects({ mode: 'write', target: 'image', brief: 'x', image_urls: urls(3), room_picture: 3 }, /only applies to the Stylist and Auto/);
});

test('Stylist with a room sends pictures up to the room; face_name is sanitised into the brief', async () => {
  const seen = {};
  const deps = mkDeps({
    loadImages: async (u) => { seen.loaded = u; return u.map((_, i) => ({ index: i + 1, mediaType: 'image/png', base64: 'QQ', bytes: 1 })); },
    callClaude: async (r) => { seen.task = r; return { text: ANS('face=1 product=2'), usage: { input_tokens: 1, output_tokens: 1 }, stop: 'end', model: 'claude-opus-5-5' }; },
  });
  const out = await writePrompt({ mode: 'stylist', target: 'image', brief: 'navy jacket', image_urls: urls(4), face_picture: 1, face_name: "  Ann<>-Marie  O'Neil ", room_picture: 3 }, deps);
  assert.deepEqual(seen.loaded, urls(3));
  assert.match(seen.task.userText, /Picture 3 is the room/);
  assert.match(seen.task.userText, /Ann-Marie O'Neil's face/);
  assert.match(out.prompt, /Use @image_3 for the room only\./);
  assert.match(out.prompt, /room from @image_3;/);
});

test('Stylist without the new fields still loads two pictures and writes the white bedroom', async () => {
  const seen = {};
  const deps = mkDeps({
    loadImages: async (u) => { seen.loaded = u; return u.map((_, i) => ({ index: i + 1, mediaType: 'image/png', base64: 'QQ', bytes: 1 })); },
    callClaude: async () => ({ text: ANS('face=1 product=2'), usage: { input_tokens: 1, output_tokens: 1 }, stop: 'end', model: 'claude-opus-5-5' }),
  });
  const out = await writePrompt({ mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(3), face_picture: 1 }, deps);
  assert.deepEqual(seen.loaded, urls(2));
  assert.ok(out.prompt.includes(SETTING));
});

test('face_name never blocks a write: too long is cut, no letters falls back to a neutral word', async () => {
  for (const [name, want] of [['A'.repeat(70), "A".repeat(40) + "'s face"], [42, "the persona's face"], ['<>123', "the persona's face"]]) {
    const seen = {};
    const deps = mkDeps({ callClaude: async (r) => { seen.task = r; return { text: ANS('face=1 product=2'), usage: { input_tokens: 1, output_tokens: 1 }, stop: 'end', model: 'claude-opus-5-5' }; } });
    await writePrompt({ mode: 'stylist', target: 'image', brief: 'x', image_urls: urls(2), face_picture: 1, face_name: name }, deps);
    assert.ok(seen.task.userText.includes(want), `${String(name).slice(0, 10)} -> ${want}`);
  }
});

test('Stylist: face 1, room 2, product 3 -> the product picture is still shown and referenced', async () => {
  const seen = {};
  const deps = mkDeps({
    loadImages: async (u) => { seen.loaded = u; return u.map((_, i) => ({ index: i + 1, mediaType: 'image/png', base64: 'QQ', bytes: 1 })); },
    callClaude: async (r) => { seen.task = r; return { text: ANS('face=1 product=3'), usage: { input_tokens: 1, output_tokens: 1 }, stop: 'end', model: 'claude-opus-5-5' }; },
  });
  const out = await writePrompt({ mode: 'stylist', target: 'image', brief: 'navy jacket', image_urls: urls(3), face_picture: 1, face_name: 'Ann', room_picture: 2 }, deps);
  assert.deepEqual(seen.loaded, urls(3));
  assert.match(seen.task.userText, /Picture 3 is the product photo/);
  assert.match(out.prompt, /@image_3/);
  assert.match(out.prompt, /room from @image_2/);
  assert.ok(!(out.warnings || []).some((w) => /Only one picture/.test(w)));
});

test('Auto with a room: a setting the writer invents cannot override the picked room', () => {
  const ans = AUTO_ANS.replace('<setting>default</setting>', '<setting>a sunny beach at noon</setting>');
  const out = assembleAutoPrompt({ tags: parseAutoTags(ans), shown: [1, 2, 3], facePicture: 1, raw: ans, faceName: 'Ann', roomPicture: 3 });
  assert.match(out.prompt, /Setting: full-length mirror selfie in the room from @image_3;/);
  assert.ok(!/sunny beach/.test(out.prompt));
});
