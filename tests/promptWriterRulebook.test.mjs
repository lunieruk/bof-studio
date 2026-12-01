import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadRulebook, sha256, RULEBOOK_SHA256 } from '../lib/bof/prompt-writer/rulebook.js';
import { buildStylistTask, buildWriteTask } from '../lib/bof/prompt-writer/briefs.js';

test('rulebook copy matches its pinned sha256 and has the key rules', async () => {
  const buf = readFileSync('lib/bof/prompt-writer/rulebook/CATALOGUE-MERGED.md');
  assert.equal(sha256(buf), RULEBOOK_SHA256);
  const rb = await loadRulebook({ readFile: async (p) => readFileSync(p), cwd: process.cwd() });
  for (const s of ['S1', 'F5', 'X7', 'How to style a product neither account has worn']) assert.ok(rb.catalogue.includes(s), s);
  assert.ok(rb.houseRulings.includes('PROVISIONAL, advisory only'));
  assert.ok(rb.text.includes('HR1'));
});

test('a changed rulebook is refused', async () => {
  await assert.rejects(
    loadRulebook({ readFile: async () => Buffer.from('tampered'), cwd: process.cwd() }),
    (e) => e.code === 'provider_error'
  );
});

test('stylist system text carries R1, the rulebook and the tag list; write text names the generator', () => {
  const t = buildStylistTask({ brief: 'blue jacket', pictureCount: 2, rulebookText: 'RULEBOOK-BODY' });
  assert.ok(t.system.includes("Haris's explicit asks always win. The rulebook fills only what he didn't specify. If an ask conflicts with a rule, keep his ask and flag it in <self_check>."));
  assert.ok(t.system.includes('RULEBOOK-BODY'));
  assert.ok(t.system.includes('<picture_roles>'));
  assert.ok(t.userText.includes('blue jacket'));
  assert.equal(t.sentPictures, 2);
  assert.equal(buildStylistTask({ brief: 'x', pictureCount: 4, rulebookText: 'r' }).sentPictures, 2);
  assert.ok(buildStylistTask({ brief: 'x', pictureCount: 0, rulebookText: 'r' }).userText.includes('No pictures'));
  const w = buildWriteTask({ brief: 'make it navy', target: 'image', modelName: 'Nano Banana Pro', pictureCount: 1 });
  assert.ok(w.system.includes('Nano Banana Pro') && w.system.includes('plain white phone case') && w.system.includes('<prompt>'));
  assert.ok(w.system.includes("Haris's explicit asks always win"));
  assert.ok(buildWriteTask({ brief: 'x', target: 'video', modelName: 'm', pictureCount: 0 }).system.includes('rough timings'));
});
