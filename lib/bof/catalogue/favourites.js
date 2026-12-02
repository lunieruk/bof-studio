// Favourites: manual stars first, then the models Haris actually uses, then seeds when there is
// little usage. The usage log and the star file live in MEDIA_DIR; fs is injected for tests.

import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

export const USAGE_FILE = 'model-usage.jsonl';
export const STARS_FILE = 'model-stars.json';
export const USAGE_WINDOW_DAYS = 30;
export const TOP_USED = 5;

// SEEDS: Haris's real defaults, taken from his own words on 2 Dec 2026. Used only to fill the
// favourites when there is little usage to rank. Keys, not labels, so a rename cannot break them.
export const SEED_FAVOURITES = {
  image: [
    'vidlab:nano-banana-pro',   // Nano Banana Pro · VidLab
    'codex:gpt-image',          // GPT Image · Codex (free)
    'vidlab:seedream-5.5',      // Seedream 5.5 · VidLab
    'vidlab:nano-banana-2',     // Nano Banana 2 · VidLab
  ],
  video: [
    'vidlab:seedance-2.0',            // Seedance 2.0 · VidLab
    'vidlab:seedance-2.0-mini',       // Seedance 2.0 Mini · VidLab
    'vidlab:kling-3.0-omni',          // Kling 3.0 Omni · VidLab
    'wavespeed:wavespeed-ai/scail-2', // SCAIL-2 · WaveSpeed
  ],
};

/**
 * @param {{key:string, kind:string}[]} entries  the catalogue rows for one kind
 * @param {{ts:number|string, key:string, kind:string}[]} usage  parsed usage lines
 * @param {string[]} stars  manually starred keys, oldest first
 */
export function rankFavourites({ kind, entries, usage = [], stars = [], now = Date.now(), seeds = SEED_FAVOURITES, windowDays = USAGE_WINDOW_DAYS, topUsed = TOP_USED }) {
  const known = new Set(entries.map((e) => e.key));
  const out = [];
  const add = (key) => { if (known.has(key) && !out.includes(key)) out.push(key); };

  for (const key of stars) add(key);
  const starCount = out.length;

  const cutoff = now - windowDays * 86400000;
  const tally = new Map();
  for (const u of usage) {
    if (!u || u.kind !== kind || !known.has(u.key)) continue;
    const ts = typeof u.ts === 'number' ? u.ts : Date.parse(u.ts);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const t = tally.get(u.key) || { count: 0, last: 0 };
    t.count += 1;
    t.last = Math.max(t.last, ts);
    tally.set(u.key, t);
  }
  const used = [...tally.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last || a[0].localeCompare(b[0]))
    .slice(0, topUsed)
    .map(([k]) => k);
  for (const key of used) add(key);

  // Little usage: top up the non-star part to topUsed with the seeds.
  for (const key of seeds[kind] || []) {
    if (out.length - starCount >= topUsed) break;
    add(key);
  }
  return out;
}

export function parseUsage(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip a torn line */ }
  }
  return rows;
}

export function createFavouriteStore({ dir, fs = fsPromises, now = Date.now } = {}) {
  const usagePath = () => path.join(dir, USAGE_FILE);
  const starsPath = () => path.join(dir, STARS_FILE);

  async function recordUsage({ key, kind }) {
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.appendFile(usagePath(), `${JSON.stringify({ ts: now(), key, kind })}\n`);
    } catch {
      // Never let the log stop a generation.
    }
  }
  async function readUsage() {
    try { return parseUsage(await fs.readFile(usagePath(), 'utf8')); } catch { return []; }
  }
  async function readStars() {
    try {
      const j = JSON.parse(await fs.readFile(starsPath(), 'utf8'));
      return Array.isArray(j?.starred) ? j.starred.filter((k) => typeof k === 'string') : [];
    } catch { return []; }
  }
  let starChain = Promise.resolve(); // one write at a time, so two quick clicks cannot lose one
  function setStar(key, starred) {
    const run = () => setStarNow(key, starred);
    const p = starChain.then(run);
    starChain = p.catch(() => {});
    return p;
  }
  async function setStarNow(key, starred) {
    const list = await readStars();
    const next = starred ? (list.includes(key) ? list : [...list, key]) : list.filter((k) => k !== key);
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${starsPath()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ starred: next }));
    await fs.rename(tmp, starsPath());
    return next;
  }
  return { recordUsage, readUsage, readStars, setStar };
}
