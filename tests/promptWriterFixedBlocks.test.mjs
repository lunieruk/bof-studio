import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  REF_FACE, SETTING, ENDING, parseTagged, validateStylistSlots, assembleStylistPrompt,
  cleanWritePrompt, parsePictureRoles,
} from '../lib/bof/prompt-writer/fixedBlocks.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const original = readFileSync(path.join(here, 'fixtures/prompt-writer/red-coat-original.txt'), 'utf8').trim();

const redCoat = {
  product_noun: 'red padded coat',
  product_details: 'shape, colour, details (pillar-box red, horizontal quilted channels, fluffy tan faux-fur trimmed hood, round dark badge on the upper sleeve, mid-thigh to knee length).',
  wearing: 'She wears the coat fully unzipped and open, hood down so the tan fur ruff sits around her neck. Under it a skin-tight long-sleeve scoop-neck bodysuit in deep burgundy-red and skin-tight full-length leggings in the same deep burgundy-red.',
  feet: 'On her feet chunky clean wheat-cream trainers with cream-white crew socks pushed down just above them.',
  extras: 'On her shoulder a small red quilted chain-strap bag with a gold chain.',
  metal: 'gold',
  pose: 'Pose: weight on one hip, her waist and leg line readable, coat open.',
  logo: 'badge',
};

test('red coat golden: matches the hand-written prompt except the QC additions', () => {
  const { prompt, warnings } = assembleStylistPrompt({ slots: redCoat, rolesText: 'face=1 product=2', pictureCount: 2 });
  assert.deepEqual(warnings, []);
  // Differences from PHASE5-PROMPTS.md: the two QC additions (phone case, stitching) and the
  // plan's fixed look wording "thin" bracelet (the hand-written one said "fine").
  const expected = original
    .replace('mid-thigh to knee length).', 'mid-thigh to knee length); stitching and badge exactly as @image_2.')
    .replace('a white iPhone at chest height', 'a white iPhone in a plain white phone case at chest height')
    .replace('a fine gold bracelet', 'a thin gold bracelet');
  assert.equal(prompt, expected);
});

test('assembled prompt order, fixed lines and must-haves', () => {
  const { prompt } = assembleStylistPrompt({ slots: redCoat, rolesText: 'face=1 product=2', pictureCount: 2 });
  assert.ok(prompt.startsWith(REF_FACE(1)));
  assert.ok(prompt.includes(SETTING));
  assert.ok(prompt.endsWith(ENDING.badge));
  assert.ok(prompt.includes('plain white phone case'));
  assert.ok(prompt.includes('stitching and badge exactly as @image_2'));
  assert.ok(prompt.indexOf(REF_FACE(1)) < prompt.indexOf('She wears') && prompt.indexOf(SETTING) < prompt.indexOf('Pose:'));
  assert.ok(!prompt.includes('\n'));
});

test('logo none and prints change the stitch phrase and the ending', () => {
  const none = assembleStylistPrompt({ slots: { ...redCoat, logo: 'none' }, rolesText: 'face=1 product=2', pictureCount: 2 }).prompt;
  assert.ok(none.includes('stitching and details exactly as @image_2'));
  assert.ok(none.endsWith('No text, no watermark, no logos.'));
  const prints = assembleStylistPrompt({ slots: { ...redCoat, logo: 'prints' }, rolesText: 'face=1 product=2', pictureCount: 2 }).prompt;
  assert.ok(prints.endsWith("except the product's own prints."));
});

test('R5 punctuation: full stops only on sentence slots; "Pose:" prefix stripped; no double stops', () => {
  const s = validateStylistSlots({
    ...redCoat,
    product_noun: 'red padded coat.',
    product_details: 'shape, colour, details;',
    wearing: 'She wears it open',
    feet: 'Barefoot',
    extras: 'No bag, no hat, no scarf, no belt',
    pose: 'pose: weight on one hip',
  });
  assert.equal(s.product_noun, 'red padded coat');
  assert.equal(s.product_details, 'shape, colour, details');
  assert.equal(s.wearing, 'She wears it open.');
  assert.equal(s.feet, 'Barefoot.');
  assert.equal(s.extras, 'No bag, no hat, no scarf, no belt.');
  assert.equal(s.pose, 'weight on one hip.');
  const { prompt } = assembleStylistPrompt({ slots: redCoat, rolesText: 'face=1 product=2', pictureCount: 2 });
  assert.ok(!prompt.includes('..') && !prompt.includes('; ;') && !prompt.includes('.;'));
});

test('R2 picture roles: swapped order uses the writer\'s indexes', () => {
  const { prompt, warnings } = assembleStylistPrompt({ slots: redCoat, rolesText: 'face=2 product=1', pictureCount: 2 });
  assert.ok(prompt.startsWith('Use @image_2 for her face and hair exactly (same woman). Use @image_1 for the red padded coat exactly'));
  assert.ok(prompt.includes('stitching and badge exactly as @image_1'));
  assert.deepEqual(warnings, []);
});

test('0 pictures: no reference lines, warning', () => {
  const { prompt, warnings } = assembleStylistPrompt({ slots: redCoat, rolesText: 'none', pictureCount: 0 });
  assert.ok(prompt.startsWith('She wears shape, colour, details'));
  assert.ok(!prompt.includes('@image_'));
  assert.deepEqual(warnings, ['No pictures attached: the image will not be Chelsea or the exact product.']);
});

test('1 picture: face only, product only', () => {
  const a = assembleStylistPrompt({ slots: redCoat, rolesText: 'face=1', pictureCount: 1 });
  assert.ok(a.prompt.startsWith(REF_FACE(1) + ' She wears shape'));
  assert.deepEqual(a.warnings, ['Only one picture attached: treated as her face. Attach the product photo second for an exact product.']);
  const b = assembleStylistPrompt({ slots: redCoat, rolesText: 'product=1', pictureCount: 1 });
  assert.ok(b.prompt.startsWith('Use @image_1 for the red padded coat exactly'));
  assert.ok(!b.prompt.includes('her face and hair exactly'));
  assert.match(b.warnings[0], /No face picture found/);
});

test('3 pictures: first two named, warning about 3+', () => {
  const { prompt, warnings } = assembleStylistPrompt({ slots: redCoat, rolesText: 'face=1 product=2', pictureCount: 3 });
  assert.ok(prompt.includes('@image_2'));
  assert.ok(!prompt.includes('@image_3'));
  assert.deepEqual(warnings, ['Pictures 3+ are not named in the prompt.']);
});

test('unclear roles: assumes 1 face / 2 product and warns', () => {
  const { prompt, warnings } = assembleStylistPrompt({ slots: redCoat, rolesText: 'not sure', pictureCount: 2 });
  assert.ok(prompt.startsWith(REF_FACE(1)));
  assert.match(warnings[0], /Could not tell which picture is which/);
  const missing = assembleStylistPrompt({ slots: redCoat, rolesText: null, pictureCount: 2 });
  assert.match(missing.warnings[0], /Could not tell/);
});

test('parsePictureRoles', () => {
  assert.deepEqual(parsePictureRoles('face=1 product=2', 2), { face: 1, product: 2, unclear: false });
  assert.deepEqual(parsePictureRoles('product=1', 1), { face: null, product: 1, unclear: false });
  assert.deepEqual(parsePictureRoles('none', 1), { face: null, product: null, unclear: false });
  assert.equal(parsePictureRoles('face=1 product=1', 2).unclear, true);
  assert.equal(parsePictureRoles('face=3 product=4', 2).unclear, true);
  assert.deepEqual(parsePictureRoles(null, 0), { face: null, product: null, unclear: false });
});

test('bad slots throw bad_format and carry raw', () => {
  const bad = (patch) => assert.throws(
    () => validateStylistSlots({ ...redCoat, ...patch }, 'RAWTEXT'),
    (e) => e.code === 'bad_format' && e.status === 502 && e.extra.raw === 'RAWTEXT'
  );
  bad({ wearing: 'SETTING' });
  bad({ pose: 'END.' });
  bad({ extras: 'N/A' });
  bad({ feet: '' });
  bad({ feet: undefined });
  bad({ extras: null });
  bad({ wearing: 'Wear it with @image_3' });
  bad({ wearing: 'Setting: a kitchen' });
  bad({ metal: 'bronze' });
  bad({ logo: 'stripes' });
  bad({ feet: 'Socks' });
});

test('line breaks are flattened before the checks', () => {
  const s = validateStylistSlots({ ...redCoat, wearing: 'She wears it\n  open\r\nand zipped' });
  assert.equal(s.wearing, 'She wears it open and zipped.');
});

test('parseTagged tolerates prose around tags and case', () => {
  assert.equal(parseTagged('Sure!\n<Feet>\n Barefoot. \n</feet>\nThanks', 'feet'), 'Barefoot.');
  assert.equal(parseTagged('nothing here', 'feet'), null);
});

test('cleanWritePrompt strips tags, fences and wrapping quotes', () => {
  assert.equal(cleanWritePrompt('Here you go\n<prompt>  Make the coat navy.  </prompt>\n<note>x</note>'), 'Make the coat navy.');
  assert.equal(cleanWritePrompt('```\nMake it blue\n```'), 'Make it blue');
  assert.equal(cleanWritePrompt('"Make it blue"'), 'Make it blue');
  assert.equal(cleanWritePrompt('<prompt>```text\nA\n```</prompt>'), 'A');
  assert.equal(cleanWritePrompt('plain text <note>n</note>'), 'plain text');
  assert.equal(cleanWritePrompt(undefined), '');
});
