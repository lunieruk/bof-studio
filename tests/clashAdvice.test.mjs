import test from 'node:test';
import assert from 'node:assert/strict';
import { clashAdvice } from '../lib/bof/prompt-writer/autoLabel.js';

test('clashAdvice: none is null; a line becomes a styling note without rulebook ids or picture tags', () => {
  assert.equal(clashAdvice('none'), null);
  assert.equal(clashAdvice(null), null);
  assert.equal(
    clashAdvice('Red coat and burgundy sequins clash in colour (S1, S2); cream trainers tie the cream fleece down.'),
    'Styling note: Red coat and burgundy sequins clash in colour; cream trainers tie the cream fleece down.',
  );
  assert.equal(clashAdvice('The coat in @image_2 clashes.'), 'Styling note: The coat in a picture clashes.');
  // An ordinary bracket is kept.
  assert.match(clashAdvice('Wear cream socks (crew length) to tie it.'), /\(crew length\)/);
});
