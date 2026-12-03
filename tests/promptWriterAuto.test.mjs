import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePictureList, parsePictureOverrides, assembleAutoPrompt, buildAutoTask, parseAutoTags,
  MAX_AUTO_PICTURES, AUTO_VERSION, AUTO_MEASURED_MODELS, REF_POSE, REF_SCENE, ENDING_MULTI,
} from '../lib/bof/prompt-writer/autoLabel.js';
import { SETTING, ENDING } from '../lib/bof/prompt-writer/fixedBlocks.js';

const BODY = `<recipe>r</recipe><colour_word>blue</colour_word><pieces>p</pieces><self_check>s</self_check><eye_checks>e</eye_checks>
<wearing>She wears the white ribbed crop top tucked into the blue straight-leg jeans</wearing>
<feet>On her feet white leather trainers with white socks</feet>
<extras>On her shoulder the black quilted bag.</extras>
<metal>gold</metal><pose>weight on one hip</pose><setting>default</setting>`;
const answer = (pictures, body = BODY) => `<pictures>\n${pictures}\n</pictures>\n${body}`;
const assemble = (pictures, o = {}) => {
  const raw = answer(pictures, o.body);
  return assembleAutoPrompt({ tags: parseAutoTags(raw), raw, shown: o.shown || [1, 2, 3, 4, 5], ...o.extra });
};
const TOP = 'product | top | white ribbed crop top | fitted, square neck | logo=none';
const JEANS = 'product | bottoms | blue straight-leg jeans | mid-blue wash, high waist | logo=badge';
const BAG = 'product | bag | black quilted bag | small, chain strap | logo=none';

test('constants', () => {
  assert.equal(MAX_AUTO_PICTURES, 8);
  assert.equal(AUTO_VERSION, 1);
  assert.deepEqual(AUTO_MEASURED_MODELS, ['claude:claude-opus-5-5', 'gemini:gemini-4-neon-medium', 'claude-sub:claude-opus-5-5', 'grok-sub:grok-4.7']);
});

// ---------- parsePictureList ----------
test('parsePictureList: happy path, case and spacing tolerated', () => {
  const m = parsePictureList(`1: face\n2: Product | TOP | white crop top | ribbed | logo=none\n Picture 3) pose | hand on hip\n4: scene | grey bedroom\n5: same_as 2`, [1, 2, 3, 4, 5]);
  assert.equal(m.get(1).role, 'face');
  assert.deepEqual(m.get(2), { role: 'product', slot: 'top', noun: 'white crop top', details: 'ribbed', logo: 'none' });
  assert.equal(m.get(3).role, 'pose');
  assert.equal(m.get(4).role, 'scene');
  assert.deepEqual(m.get(5), { role: 'same_as', of: 2 });
});

test('parsePictureList: missing, repeated, out-of-range and junk become unknown', () => {
  const m = parsePictureList(`1: face\n2: face\n2: product | top | x | y | logo=none\n9: face\nhello there\n3: wizard | ???\n4: product | top |  | | logo=none`, [1, 2, 3, 4, 5]);
  assert.equal(m.get(1).role, 'face');
  assert.deepEqual(m.get(2), { role: 'unknown', note: 'labelled twice' });
  assert.equal(m.get(3).role, 'unknown'); // junk role
  assert.equal(m.get(4).role, 'unknown'); // incomplete product
  assert.deepEqual(m.get(5), { role: 'unknown', note: 'not labelled' });
  assert.ok(!m.has(9));
  assert.equal(parsePictureList(null, [1]).get(1).role, 'unknown');
  // a bad logo value fails closed too
  assert.equal(parsePictureList('1: product | top | x | y | logo=shiny', [1]).get(1).role, 'unknown');
});

// ---------- parsePictureOverrides ----------
test('parsePictureOverrides: digits, words, pic, photo, @image_N, several in one line', () => {
  assert.deepEqual(parsePictureOverrides('picture 6 is the bag'), { 6: 'bag' });
  assert.deepEqual(parsePictureOverrides('Pic two is her face, photo 3 is the jeans.'), { 2: 'her face', 3: 'jeans' });
  assert.deepEqual(parsePictureOverrides('@image_4 is the black trainers and picture five is a pose'), { 4: 'black trainers', 5: 'pose' });
  assert.deepEqual(parsePictureOverrides('image 7 = the coat'), { 7: 'coat' });
  assert.deepEqual(parsePictureOverrides('make it pink'), {});
  assert.deepEqual(parsePictureOverrides(null), {});
});

// ---------- assembly ----------
test('five shuffled roles land on the right numbers; order of the prompt is fixed', () => {
  const r = assemble(`5: face\n3: ${TOP}\n1: ${JEANS}\n4: pose | hand on hip\n2: ${BAG}`, { extra: { facePicture: 5 } });
  const p = r.prompt;
  assert.ok(p.startsWith('Use @image_5 for her face and hair exactly (same woman). Use @image_1 for the blue straight-leg jeans exactly: mid-blue wash, high waist; stitching and badge exactly as @image_1. Use @image_2 for the black quilted bag exactly'));
  assert.ok(p.includes('Use @image_3 for the white ribbed crop top exactly: fitted, square neck; stitching and details exactly as @image_3.'));
  assert.ok(p.includes(REF_POSE(4)));
  assert.ok(p.indexOf(REF_POSE(4)) < p.indexOf('She wears'));
  assert.ok(p.includes('Small gold hoop earrings') && p.includes(SETTING) && p.includes('Pose: weight on one hip.'));
  assert.ok(p.endsWith(ENDING_MULTI)); // the jeans have a badge
  assert.deepEqual(r.warnings, []);
  assert.equal(r.needs_check, false);
  assert.deepEqual(r.pictures.map((x) => [x.n, x.role]), [[1, 'product'], [2, 'product'], [3, 'product'], [4, 'pose'], [5, 'face']]);
  assert.equal(r.pictures[4].label, "Chelsea's face");
  assert.equal(r.pictures[0].label, 'blue straight-leg jeans');
});

test('no @image_N ever exceeds the picture count, and none appears for unknown pictures', () => {
  const r = assemble(`1: face\n2: ${TOP}\n3: unknown | too dark\n4: ${JEANS}\n5: ${BAG}\n7: ${TOP}`);
  const nums = [...r.prompt.matchAll(/@image_(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(nums.every((n) => n >= 1 && n <= 5));
  assert.ok(!nums.includes(3));
  assert.ok(r.warnings.includes("Picture 3 was not identified and is not named. Say what it is (e.g. 'picture 3 is the bag') and press Write prompt again."));
  assert.equal(r.pictures[2].label, 'not identified');
  assert.equal(r.needs_check, true);
});

test('face_picture overrides the writer; any other face claim is unknown with a warning', () => {
  const r = assemble(`1: ${TOP}\n2: face\n3: ${JEANS}`, { shown: [1, 2, 3], extra: { facePicture: 1 } });
  assert.ok(r.prompt.startsWith('Use @image_1 for her face and hair exactly (same woman). Use @image_3 for the blue straight-leg jeans'));
  assert.ok(!r.prompt.includes('@image_2'));
  assert.ok(r.warnings.some((w) => /Picture 2 was read as a face, but Chelsea's face is picture 1/.test(w)));
  assert.ok(r.warnings.some((w) => /crop top \(picture 1\)|white ribbed crop top/.test(w)) === false);
});

test('without face_picture: one face accepted, a second is unknown', () => {
  const r = assemble(`1: face\n2: face\n3: ${JEANS}`, { shown: [1, 2, 3] });
  assert.ok(r.prompt.startsWith('Use @image_1 for her face'));
  assert.ok(!r.prompt.includes('@image_2'));
  assert.ok(r.warnings.some((w) => /Pictures 1 and 2 were both read as her face/.test(w)));
  const none = assemble(`1: ${JEANS}`, { shown: [1] });
  assert.ok(none.warnings.some((w) => /No face picture found/.test(w)));
});

test('identical nouns, two tops, product missing from the outfit', () => {
  const r = assemble(`1: face\n2: ${TOP}\n3: ${TOP.replace('fitted', 'loose')}\n4: product | outerwear | red padded coat | quilted | logo=none\n5: ${JEANS}`);
  assert.ok(r.warnings.includes('Pictures 2 and 3 are both called "white ribbed crop top": check they are different products.'));
  assert.ok(r.warnings.includes('Pictures 2 and 3 are both tops: check which she wears.'));
  assert.ok(r.warnings.includes('The red padded coat (picture 4) is not in the outfit.'));
  // accessories may repeat without a slot warning
  const acc = assemble(`1: face\n2: product | accessory | gold hoop earrings | thin | logo=none\n3: product | accessory | silver chain | fine | logo=none`, { shown: [1, 2, 3], body: BODY.replace('the black quilted bag.', 'the black quilted bag, gold hoop earrings and a silver chain.') });
  assert.ok(!acc.warnings.some((w) => /both/.test(w)));
});

test('same_as from the writer; scene replaces the bedroom', () => {
  const r = assemble(`1: face\n2: ${JEANS}\n3: same_as 2\n4: scene | grey living room`, { shown: [1, 2, 3, 4] });
  assert.ok(r.prompt.includes('@image_3 is another view of the same blue straight-leg jeans.'));
  assert.ok(r.warnings.includes('Picture 3 was read as another view of picture 2 (the blue straight-leg jeans): check it.'));
  assert.equal(r.needs_check, true);
  assert.ok(r.prompt.includes(REF_SCENE(4)));
  assert.ok(!r.prompt.includes(SETTING));
  assert.ok(r.prompt.includes('Setting: full-length mirror selfie in the room from @image_4;') && r.prompt.includes('vertical 9:16 phone photo, natural skin texture, not a studio shot.'));
  assert.equal(r.pictures[2].label, 'same as 2 (blue straight-leg jeans)');
  assert.equal(r.pictures[2].of, 2);
  // the writer's own setting wins and gets the app's tail
  const s = assemble(`1: face\n2: ${JEANS}`, { shown: [1, 2], body: BODY.replace('<setting>default</setting>', '<setting>Setting: a sunny London street outside a café.</setting>') });
  assert.ok(s.prompt.includes('Setting: a sunny London street outside a café; vertical 9:16 phone photo, natural skin texture, not a studio shot.'));
  // same_as pointing at an unknown or itself is unknown
  const bad = assemble(`1: face\n2: unknown | blur\n3: same_as 2\n4: same_as 4`, { shown: [1, 2, 3, 4] });
  assert.ok(!/@image_[234]/.test(bad.prompt));
  assert.equal(bad.warnings.filter((w) => /was not identified/.test(w)).length, 3);
});

test('no badge or prints: plain ending', () => {
  const r = assemble(`1: face\n2: ${TOP}`, { shown: [1, 2] });
  assert.ok(r.prompt.endsWith(ENDING.none));
});

test("Haris's labels: a match is quiet, a mismatch only warns, nothing is rewritten", () => {
  const ok = assemble(`1: face\n2: ${BAG}`, { shown: [1, 2], extra: { facePicture: 1, overrides: { 2: 'bag' } } });
  assert.deepEqual(ok.warnings.filter((w) => /You said/.test(w)), []);
  const bad = assemble(`1: face\n2: ${TOP}`, { shown: [1, 2], extra: { overrides: { 2: 'jeans', 7: 'the coat' } } });
  assert.ok(bad.warnings.includes('You said picture 2 is jeans, but the writer read it as white ribbed crop top: check it.'));
  assert.ok(bad.warnings.includes('You said picture 7 is the coat, but there is no picture 7.'));
  assert.ok(bad.prompt.includes('Use @image_2 for the white ribbed crop top'));
  assert.equal(bad.needs_check, true);
});

test('the writer reporting a conflict with a note warns and holds; "none" is quiet', () => {
  const c = assemble(`1: face\n2: ${TOP}`, { shown: [1, 2], body: `${BODY}<conflicts>picture 2: he says the bag, it shows a crop top</conflicts>` });
  assert.ok(c.warnings.includes('The writer says your note does not match the pictures: picture 2: he says the bag, it shows a crop top'));
  assert.equal(c.needs_check, true);
  const n = assemble(`1: face\n2: ${TOP}`, { shown: [1, 2], body: `${BODY}<conflicts>None.</conflicts>`, extra: { facePicture: 1 } });
  assert.deepEqual(n.warnings, []);
});

test('"@image" or "picture N" in a body tag or product line is bad_format with the raw answer', () => {
  for (const body of [BODY.replace('tucked into', 'tucked into @image_3'), BODY.replace('weight on one hip', 'as in picture 4')]) {
    assert.throws(() => assemble(`1: face`, { shown: [1], body }), (e) => e.code === 'bad_format' && e.extra.raw.includes('<pictures>'));
  }
  assert.throws(() => assemble('1: product | top | crop top | like @image_2 | logo=none', { shown: [1] }), (e) => e.code === 'bad_format');
  assert.throws(() => assemble('1: face', { shown: [1], body: BODY.replace('<metal>gold</metal>', '<metal>bronze</metal>') }), (e) => e.code === 'bad_format');
  assert.throws(() => assemble('1: face', { shown: [1], body: BODY.replace('<setting>default</setting>', '') }), (e) => e.code === 'bad_format');
});

// ---------- the task ----------
test('buildAutoTask: names shown pictures, the face and notes to check; warns about other models', () => {
  const t = buildAutoTask({ brief: 'style these, picture 6 is the bag', shown: [1, 2, 3, 4, 5, 6], rulebookText: 'RB S1', facePicture: 1, overrides: { 6: 'bag' } });
  assert.match(t.userText, /You are shown 6 pictures: Picture 1, Picture 2, Picture 3, Picture 4, Picture 5, Picture 6\./);
  assert.match(t.userText, /Picture 1 is Chelsea's face/);
  assert.match(t.userText, /Haris says picture 6 is bag: check it against the photo, and report any mismatch in <conflicts>\./);
  assert.doesNotMatch(t.userText, /Treat that as fact/);
  assert.match(t.system, /different model wearing the product\. That model is not Chelsea and is not the product\./);
  assert.match(t.system, /other clothes in that photo as the photographer's styling, not as products/);
  assert.match(t.system, /RB S1/);
  assert.equal(t.sentPictures, 6);
  // the worked example itself parses and assembles cleanly
  const ex = t.system.slice(t.system.lastIndexOf('<pictures>\n1: face'));
  const r = assembleAutoPrompt({ tags: parseAutoTags(ex), raw: ex, shown: [1, 2, 3, 4, 5, 6] });
  assert.ok(r.prompt.startsWith('Use @image_1 for her face'));
  assert.deepEqual(r.pictures.map((p) => p.role), ['face', 'product', 'product', 'pose', 'same_as', 'unknown']);
});

// ---------- review fixes (2 Dec 2026) ----------
test('fix 1: Haris\'s claim matches on its head noun or slot, not on a shared colour word', () => {
  const run = (said, line) => assemble(`1: face\n2: ${line}`, { shown: [1, 2], extra: { facePicture: 1, overrides: { 2: said } } });
  const RED_TOP = 'product | top | red crop top | ribbed | logo=none';
  const bad = run('the red bag', RED_TOP);
  assert.ok(bad.warnings.includes('You said picture 2 is the red bag, but the writer read it as red crop top: check it.'));
  assert.equal(bad.needs_check, true);
  for (const [said, line] of [['bags', BAG], ['the bag', 'product | bag | black tote | leather | logo=none'], ['jeans', JEANS], ['trousers', JEANS],
    ['the jacket', 'product | outerwear | red padded coat | quilted | logo=none'], ['trainers', 'product | shoes | white sneakers | leather | logo=none'],
    ['hoodie', 'product | top | grey sweatshirt | fleece | logo=none'], ['crop top', RED_TOP]]) {
    assert.deepEqual(run(said, line).warnings.filter((w) => /You said/.test(w)), [], `${said} vs ${line}`);
  }
  assert.ok(run('the coat', JEANS).warnings.some((w) => /You said picture 2 is the coat/.test(w)));
  assert.ok(run('her face', 'pose | hip').warnings.some((w) => /You said picture 2 is her face/.test(w)));
});

test('fix 2: a second <pictures> block is warned and held', () => {
  const r = assemble(`1: face\n2: ${TOP}`, { shown: [1, 2], body: `${BODY}<pictures>\n1: face\n2: ${JEANS}\n</pictures>`, extra: { facePicture: 1 } });
  assert.ok(r.warnings.includes('The writer gave more than one picture list; only the first was read. Check every picture line.'));
  assert.equal(r.needs_check, true);
});

test('fix 3: a numbered line for a picture that is not attached is warned and held', () => {
  const r = assemble(`1: face\n2: ${TOP}\n3: junk`, { shown: [1, 2], extra: { facePicture: 1 } });
  assert.ok(r.warnings.includes("The writer described a picture 3 that isn't attached: check every picture line."));
  assert.ok(!r.prompt.includes('@image_3'));
  assert.equal(r.needs_check, true);
});

test('fix 4: same_as must point at an identified product', () => {
  for (const target of ['face', 'pose | hip', 'scene | room']) {
    const r = assemble(`1: ${target}\n2: same_as 1\n3: ${TOP}`, { shown: [1, 2, 3], extra: { facePicture: target === 'face' ? 1 : null } });
    assert.ok(!r.prompt.includes('@image_2'), target);
    assert.ok(r.warnings.some((w) => /Picture 2 was not identified/.test(w)), target);
    assert.equal(r.pictures[1].role, 'unknown');
  }
});

test('fix 5: a face only the writer claimed is warned and held', () => {
  const r = assemble(`1: face\n2: ${TOP}`, { shown: [1, 2] });
  assert.ok(r.prompt.startsWith('Use @image_1 for her face'));
  assert.ok(r.warnings.includes('Picture 1 was read as her face: check it is Chelsea.'));
  assert.equal(r.needs_check, true);
  const known = assemble(`1: face\n2: ${TOP}`, { shown: [1, 2], extra: { facePicture: 1 } });
  assert.deepEqual(known.warnings, []);
});

test('fix 9: unknown pictures say "press Write prompt again", never Redo', () => {
  const r = assemble(`1: face\n2: unknown | dark\n3: face`, { shown: [1, 2, 3], extra: { facePicture: 1 } });
  assert.ok(r.warnings.length >= 2);
  assert.ok(r.warnings.every((w) => !/Redo/.test(w)));
  assert.ok(r.warnings.includes("Picture 2 was not identified and is not named. Say what it is (e.g. 'picture 2 is the bag') and press Write prompt again."));
});
