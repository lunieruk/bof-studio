#!/usr/bin/env node
// Auto-label eval: runs the REAL prompt writer (writePrompt, Auto mode) on local pictures and scores
// every picture's label against a truth file. Makes PAID calls to the chosen writer (claude-sub and
// gemini run on plan logins, no per-call charge): run it where the keys live (bof-01), never in CI. Pictures and truth stay outside the repo (it is public).
//
// Usage:
//   node scripts/auto-label-eval.mjs <folder> [--runs 3] [--shuffle] [--writer claude|claude-sub|grok|grok-sub|gemini]
//        [--model claude-opus-5-5] [--no-face] [--brief "text"] [--max-usd 2]
//
// <folder>/truth.json:
//   {
//     "brief": "style these for Chelsea",          // optional, --brief wins
//     "pictures": [
//       { "file": "face.jpg",  "role": "face" },
//       { "file": "coat1.jpg", "role": "product", "keywords": ["red", "coat|jacket"] },
//       { "file": "coat2.jpg", "role": "product", "keywords": ["navy", "coat"] },
//       { "file": "pose.jpg",  "role": "pose" },
//       { "file": "back.jpg",  "role": "same_as", "of": "coat1.jpg" }
//     ]
//   }
// A product label is right when its role is product and every keyword (a|b = either) appears in
// the noun or details the app wrote for that picture. "unknown" is counted apart from "wrong":
// unknown is a safe miss (no reference line), wrong is the dangerous one.
// --shuffle reorders all pictures each run; the face is sent as face_picture (as the persona
// picker does) unless --no-face. Results also go to <folder>/eval-<time>.jsonl.

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writePrompt } from '../lib/bof/prompt-writer/index.js';
import { sniffType } from '../lib/bof/prompt-writer/images.js';
import { createLedger } from '../lib/bof/prompt-writer/cost.js';
import { createAgyQueue } from '../lib/bof/prompt-writer/adapters/gemini.js';
import { createSubQueue } from '../lib/bof/prompt-writer/adapters/claudeCode.js';
import { MAX_AUTO_PICTURES } from '../lib/bof/prompt-writer/autoLabel.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LONG_SIDE = 1568;
const PASSTHROUGH_MAX = 3.5 * 1024 * 1024;

const WRITERS = ['claude', 'claude-sub', 'grok', 'grok-sub', 'gemini'];
const PLAN_WRITERS = { gemini: 'Gemini: Antigravity plan, not priced', 'claude-sub': 'Claude Max subscription, not priced', 'grok-sub': 'Grok membership, not priced' };

function args(argv) {
  const o = { runs: 3, shuffle: false, writer: 'claude', model: null, face: true, brief: null, maxUsd: 2, folder: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs') o.runs = Number(argv[++i]);
    else if (a === '--shuffle') o.shuffle = true;
    else if (a === '--writer') o.writer = argv[++i];
    else if (a === '--model') o.model = argv[++i];
    else if (a === '--no-face') o.face = false;
    else if (a === '--brief') o.brief = argv[++i];
    else if (a === '--max-usd') o.maxUsd = Number(argv[++i]);
    else if (!a.startsWith('--') && !o.folder) o.folder = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!WRITERS.includes(o.writer)) throw new Error(`--writer must be one of ${WRITERS.join(', ')}.`);
  if (!o.folder) throw new Error('Pass the pictures folder (with truth.json) as the first argument.');
  if (!Number.isInteger(o.runs) || o.runs < 1) throw new Error('--runs must be a whole number of 1 or more.');
  if (!Number.isFinite(o.maxUsd) || o.maxUsd <= 0) throw new Error('--max-usd must be a number above 0 (the spend cap for this eval, in USD).');
  return o;
}

const shuffle = (a) => {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
};

/** Stand-in for loadImages: reads "local:<abs path>" links from disk (the VidLab URL check is untouched). */
function localLoader() {
  let sharp;
  return async (urls) => {
    if (sharp === undefined) {
      try {
        sharp = (await import('sharp')).default;
      } catch {
        sharp = null;
      }
    }
    const out = [];
    for (let i = 0; i < urls.length; i++) {
      const file = urls[i].replace(/^local:/, '');
      let buf = await fs.readFile(file);
      const type = sniffType(buf);
      if (!type) throw new Error(`${file} is not a jpeg, png or webp.`);
      if (sharp) {
        buf = await sharp(buf).rotate().resize({ width: LONG_SIDE, height: LONG_SIDE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        out.push({ index: i + 1, mediaType: 'image/jpeg', base64: buf.toString('base64'), bytes: buf.length });
      } else {
        if (buf.length > PASSTHROUGH_MAX) throw new Error(`${file} is over 3.5 MB and sharp is not installed to shrink it.`);
        out.push({ index: i + 1, mediaType: type, base64: buf.toString('base64'), bytes: buf.length });
      }
    }
    return out;
  };
}

function productText(prompt, n) {
  const m = new RegExp(`Use @image_${n} for the (.+?) exactly: (.+?); stitching`).exec(prompt);
  return m ? `${m[1]} ${m[2]}` : '';
}

function score(truth, got, prompt, order) {
  if (!got || got.role === 'unknown') return 'unknown';
  if (got.role !== truth.role) return 'wrong';
  if (truth.role === 'product') {
    const text = `${got.noun || ''} ${productText(prompt, got.n)}`.toLowerCase();
    const ok = (truth.keywords || []).every((k) => k.toLowerCase().split('|').some((alt) => text.includes(alt.trim())));
    return ok ? 'right' : 'wrong';
  }
  if (truth.role === 'same_as') return order[got.of - 1]?.file === truth.of ? 'right' : 'wrong';
  return 'right';
}

async function main() {
  const o = args(process.argv.slice(2));
  const folder = path.resolve(o.folder);
  const truth = JSON.parse(await fs.readFile(path.join(folder, 'truth.json'), 'utf8'));
  const pics = truth.pictures;
  if (!Array.isArray(pics) || !pics.length) throw new Error('truth.json has no pictures.');
  if (pics.length > MAX_AUTO_PICTURES) throw new Error(`Auto reads at most ${MAX_AUTO_PICTURES} pictures; truth.json has ${pics.length}.`);
  const brief = o.brief ?? truth.brief ?? '';

  // The server gates are for the live Studio; an eval is how a writer gets measured, so open them here only.
  const env = { ...process.env };
  if (o.writer === 'grok') env.BOF_GROK_ENABLED = '1';
  if (o.writer === 'gemini') env.BOF_GEMINI_ENABLED = '1';
  if (o.writer === 'claude-sub') env.BOF_CLAUDE_SUB_ENABLED = '1';
  if (o.writer === 'grok-sub') env.BOF_GROK_SUB_ENABLED = '1';
  const logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-eval-'));
  const deps = {
    env,
    mediaDir: logDir,
    ledger: createLedger({ dailyCap: o.maxUsd }),
    queue: createAgyQueue({}),
    subQueue: createSubQueue(),
    loadImages: localLoader(),
    rulebookDeps: { cwd: REPO },
  };
  const outFile = path.join(folder, `eval-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  const totals = { right: 0, wrong: 0, unknown: 0, failed: 0, cost: 0, held: 0 };

  console.log(`Auto-label eval: ${pics.length} pictures, ${o.runs} run(s), writer ${o.writer}${o.model ? ` ${o.model}` : ''}${o.shuffle ? ', shuffled' : ''}, spend cap $${o.maxUsd}`);
  try {
    for (let run = 1; run <= o.runs; run++) {
      const order = o.shuffle ? shuffle(pics) : pics;
      const faceAt = order.findIndex((p) => p.role === 'face');
      const req = {
        mode: 'auto', target: 'image', writer: o.writer, brief,
        image_urls: order.map((p) => `local:${path.join(folder, p.file)}`),
      };
      if (o.model) req.model = o.model;
      if (o.face && faceAt >= 0) req.face_picture = faceAt + 1;
      let res;
      try {
        res = await writePrompt(req, deps);
      } catch (err) {
        totals.failed++;
        console.log(`\nRun ${run}: FAILED ${err.code || ''} ${err.message}`);
        await fs.appendFile(outFile, `${JSON.stringify({ run, order: order.map((p) => p.file), error: err.code || 'error', message: err.message, raw: err.extra?.raw || null })}\n`);
        continue;
      }
      totals.cost += res.cost_usd || 0;
      if (res.needs_check) totals.held++;
      const rows = order.map((t, i) => {
        const got = res.pictures.find((p) => p.n === i + 1);
        const verdict = score(t, got, res.prompt, order);
        totals[verdict]++;
        return { n: i + 1, file: t.file, truth: t.role, got: got?.label || '-', verdict };
      });
      const right = rows.filter((r) => r.verdict === 'right').length;
      console.log(`\nRun ${run}: ${right}/${rows.length} right · ${res.model} · $${(res.cost_usd ?? 0).toFixed(3)} · ${Math.round(res.ms / 1000)}s${res.needs_check ? ' · HELD' : ''}`);
      for (const r of rows) console.log(`  ${r.verdict === 'right' ? 'ok   ' : r.verdict === 'unknown' ? 'UNKN ' : 'WRONG'} ${r.n}. ${r.file} (${r.truth}) -> ${r.got}`);
      for (const w of res.warnings) console.log(`  ! ${w}`);
      await fs.appendFile(outFile, `${JSON.stringify({ run, order: order.map((p) => p.file), rows, warnings: res.warnings, needs_check: res.needs_check, model: res.model, cost_usd: res.cost_usd, ms: res.ms, prompt: res.prompt })}\n`);
    }
  } finally {
    await fs.rm(logDir, { recursive: true, force: true });
  }
  const scored = totals.right + totals.wrong + totals.unknown;
  console.log(`\nTotal: ${totals.right}/${scored} right, ${totals.wrong} wrong, ${totals.unknown} unknown (safe miss), ${totals.failed} failed run(s), ${totals.held} held for checking.`);
  console.log(`Spend: $${totals.cost.toFixed(3)}${PLAN_WRITERS[o.writer] ? ` (${PLAN_WRITERS[o.writer]})` : ''}. Results: ${outFile}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
