// The eval script makes paid calls, so only its argument checks are tested: they run before
// anything is read or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';

test('fix 10: auto-label-eval refuses a non-numeric or non-positive --max-usd', () => {
  for (const bad of ['abc', '0', '-1', '', 'NaN', 'Infinity']) {
    const r = spawnSync(process.execPath, ['scripts/auto-label-eval.mjs', os.tmpdir(), '--max-usd', bad], { encoding: 'utf8', env: {} });
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /--max-usd must be a number above 0/, bad);
  }
});
