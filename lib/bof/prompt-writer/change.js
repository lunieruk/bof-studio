// "Change it": Haris tells the writer in his own words what to change in a prompt it already
// wrote (or that he has edited since). The writer returns the same prompt with only that change.
// Pure text builders and checks, no I/O, so tests run with no install.
//
// Picture references are app-owned in Stylist and Auto: the writer is told to keep every
// @image_N exactly, and checkPictureRefs() compares old and new so a renumbered or dropped
// picture holds the result behind Apply instead of going straight into the box.

export const CHANGE_VERSION = 1;
export const MAX_CHANGE_CHARS = 1000;
export const MAX_CHANGE_PROMPT_CHARS = 8000;

// Case-insensitive on purpose: "@Image_2" or "@image_02" must be SEEN so it can be compared as text
// and flagged (the app and Auto's stale-picture check only recognise the exact "@image_N").
const IMAGE_REF = /@image_\d+/gi;

/** Every picture reference in order of appearance, exactly as written. */
export function pictureRefs(text) {
  return [...String(text || '').matchAll(IMAGE_REF)].map((m) => m[0]);
}

const refSentences = (text) => splitSentences(text).filter((x) => /@image_/i.test(x));

/**
 * Did the change move, add or drop a picture reference? Compares the sequence of @image_N.
 * Returns null when they match, else a plain-English warning.
 */
export function checkPictureRefs(before, after, { strict = false } = {}) {
  const a = pictureRefs(before);
  const b = pictureRefs(after);
  const fmt = (list) => (list.length ? [...new Set(list)].join(', ') : 'none');
  if (a.length !== b.length || a.some((r, i) => r !== b[i])) {
    return `The change touched the picture references (before: ${fmt(a)}; after: ${fmt(b)}). Check which photo each one points at before using it.`;
  }
  // Stylist and Auto: the app wrote every sentence that names a picture; same numbers in a reworded
  // sentence can still mean a swapped role ("@image_2 for the top" <-> "@image_3 for the jeans").
  if (strict) {
    const kept = new Set(splitSentences(after));
    const moved = refSentences(before).filter((x) => !kept.has(x));
    if (moved.length) {
      return `The change reworded ${moved.length === 1 ? 'a line' : `${moved.length} lines`} that say what a picture is for (e.g. "${moved[0].slice(0, 120)}"). Check each @image still points at the right photo before using it.`;
    }
  }
  return null;
}

const splitSentences = (text) =>
  String(text || '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z@"“(])/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * The sentences that are new in `after` (not word-for-word in `before`), so Haris can see what moved
 * without reading the whole prompt again. Also says how many old sentences went.
 */
export function changedSentences(before, after, { max = 4 } = {}) {
  const old = new Set(splitSentences(before));
  const now = splitSentences(after);
  const kept = new Set(now);
  const added = now.filter((s) => !old.has(s));
  const removed = [...old].filter((s) => !kept.has(s)).length;
  return { added: added.slice(0, max), more: Math.max(0, added.length - max), removed };
}

/**
 * The writer's task for one change. `mode` decides how strict the picture rule is; the rulebook is
 * included for Stylist and Auto so a styling change still follows it.
 */
export function buildChangeTask({ prompt, ask, brief = '', target, mode, modelName = '', pictureCount = 0, rulebookText = null }) {
  const what = target === 'video' ? 'a video' : 'an image';
  const appOwned = mode === 'stylist' || mode === 'auto';
  const system = [
    `You edit prompts for Haris, who sells £15–30 womenswear on TikTok Shop UK through AI personas. He already has a prompt for ${modelName || 'his generator'} to make ${what}. He tells you, in his own words, what to change. You send back the same prompt with that change made.`,
    "Haris's explicit asks always win. The rulebook (when given) fills only what he didn't specify.",
    [
      'Rules for the edit:',
      '- Change only what his words ask for, plus anything that must change with it so the prompt stays consistent (e.g. hood up means the earmuffs no longer show). Copy every other sentence word for word.',
      '- If he answers a question or choice the prompt\'s earlier note offered, apply his answer.',
      appOwned
        ? '- Every @image_N reference was written by the app and points at a fixed photo. Keep each one, and the sentence it sits in, exactly as written, unless he explicitly asks to change which photo is used for what.'
        : '- Keep every @image_N reference pointing at the same photo, unless he explicitly asks to change which photo is used for what.',
      '- Keep the prompt\'s structure, length and style. No preamble, no options, no explanation inside the prompt.',
      '- Name every garment, shoe, sock and accessory you add with its colour.',
    ].join('\n'),
    rulebookText ? `<rulebook>\n${rulebookText}\n</rulebook>` : null,
    'Answer with the whole revised prompt inside <prompt></prompt>. Then one short <note></note> saying in plain words what you changed, and anything he should check.',
  ].filter(Boolean).join('\n\n');

  const lines = [];
  if (brief) lines.push(`What he first asked for: ${brief}`);
  lines.push(`The prompt as it is now:\n<current_prompt>\n${prompt}\n</current_prompt>`);
  lines.push(`What he wants changed: ${ask}`);
  if (pictureCount > 0) {
    lines.push(`${pictureCount} picture${pictureCount > 1 ? 's are' : ' is'} attached, shown in order as Picture 1${pictureCount > 1 ? ' to Picture ' + pictureCount : ''} (= @image_1${pictureCount > 1 ? ' to @image_' + pictureCount : ''}).`);
  }
  return { system, userText: lines.join('\n\n') };
}
