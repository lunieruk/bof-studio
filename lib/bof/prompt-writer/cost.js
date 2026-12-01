// Prices, token estimates, per-call and daily caps.
// Prices are USD per million tokens. Claude prices confirmed 1 Dec 2026 (claude-api skill);
// Grok prices are UNVERIFIED. Override with BOF_PROMPT_PRICES_JSON, e.g.
//   {"grok-4.7":{"in":2,"out":6}}

import { WriterError } from './errors.js';

export const DEFAULT_PRICES = {
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'grok-4.7': { in: 2, out: 6 },
};

export const DEFAULT_PER_CALL_USD = 0.25;
export const DEFAULT_DAILY_USD = 5;
export const MAX_OUTPUT_TOKENS = 8000;
export const MIN_OUTPUT_TOKENS = 1500;

export function getPrices(env = process.env) {
  let extra = {};
  if (env.BOF_PROMPT_PRICES_JSON) {
    try {
      extra = JSON.parse(env.BOF_PROMPT_PRICES_JSON) || {};
    } catch {
      extra = {};
    }
  }
  return { ...DEFAULT_PRICES, ...extra };
}

const num = (v, d) => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
};
export const perCallCapUsd = (env = process.env) => num(env.BOF_PROMPT_MAX_COST_USD, DEFAULT_PER_CALL_USD);
export const dailyCapUsd = (env = process.env) => num(env.BOF_PROMPT_DAILY_CAP_USD, DEFAULT_DAILY_USD);

/** Input estimate: chars/3.5 plus 2500 per picture. */
export function estimateInputTokens(chars, pictureCount) {
  return Math.ceil(chars / 3.5) + 2500 * pictureCount;
}

/**
 * Output budget under the per-call cap. Throws cost_cap (402) when input alone is over the cap
 * or the room left is under MIN_OUTPUT_TOKENS. Unknown price (Gemini): no cap, full budget.
 */
export function maxOutputTokensFor({ model, inputTokens, capUsd, prices }) {
  const p = prices[model];
  if (!p) return MAX_OUTPUT_TOKENS;
  const inputCost = (inputTokens * p.in) / 1e6;
  if (inputCost > capUsd) {
    throw new WriterError(
      'cost_cap',
      `This request would cost about $${inputCost.toFixed(2)} just to read, which is over the $${capUsd.toFixed(2)} per-prompt limit. Shorten the brief or attach fewer pictures.`,
      402
    );
  }
  const room = Math.floor(((capUsd - inputCost) * 1e6) / p.out);
  const out = Math.min(MAX_OUTPUT_TOKENS, room);
  if (out < MIN_OUTPUT_TOKENS) {
    throw new WriterError(
      'cost_cap',
      `The $${capUsd.toFixed(2)} per-prompt limit leaves too little room for the writer to answer. Shorten the brief or attach fewer pictures.`,
      402
    );
  }
  return out;
}

/** Actual cost in USD, or null when the model has no known price. */
export function costUsd({ model, usage, prices }) {
  const p = prices[model];
  if (!p || !usage) return null;
  const c = ((usage.input_tokens || 0) * p.in + (usage.output_tokens || 0) * p.out) / 1e6;
  return Math.round(c * 1e6) / 1e6;
}

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * In-memory daily ledger (single process). R6: reserve the per-call cap before a call,
 * replace it with the actual cost when done, release it on failure.
 */
export function createLedger({ now = () => Date.now(), dailyCap = DEFAULT_DAILY_USD } = {}) {
  let day = dayKey(now());
  let spent = 0;
  const open = new Map();
  let nextId = 1;
  const roll = () => {
    const d = dayKey(now());
    if (d !== day) {
      day = d;
      spent = 0; // reservations from yesterday's calls still settle into the new day
    }
  };
  const reserved = () => [...open.values()].reduce((a, b) => a + b, 0);
  return {
    /** Seed from log entries [{ time (ISO or ms), cost_usd }]; counts only today (UTC). */
    seed(entries) {
      roll();
      for (const e of entries) {
        const t = typeof e.time === 'number' ? e.time : Date.parse(e.time);
        if (Number.isFinite(t) && dayKey(t) === day && Number.isFinite(e.cost_usd)) spent += e.cost_usd;
      }
    },
    reserve(amount) {
      roll();
      if (spent + reserved() + amount > dailyCap) {
        throw new WriterError(
          'daily_cap',
          `Today's prompt-writer spend has reached the $${dailyCap.toFixed(2)} daily limit. It resets at midnight UTC.`,
          429
        );
      }
      const id = nextId++;
      open.set(id, amount);
      return id;
    },
    settle(id, actual) {
      open.delete(id);
      roll();
      if (Number.isFinite(actual)) spent += actual;
    },
    release(id) {
      open.delete(id);
    },
    snapshot() {
      roll();
      return { day, spent, reserved: reserved() };
    },
  };
}
