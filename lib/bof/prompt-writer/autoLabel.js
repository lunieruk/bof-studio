// Auto mode: the writer looks at every attached picture (up to MAX_AUTO_PICTURES) and says what
// each one is; the APP writes every @image_N line from that list, so a picture number can only
// come from the app. Anything the writer could not identify gets no reference line and a loud
// warning (fail closed: a wrong label means the wrong product in a paid generation).
// Pure functions, no I/O, no imports from next/*. Stylist and Write are untouched by this file.

import { WriterError } from './errors.js';
import {
  REF_FACE, REF_PRODUCT, FIXED_LOOK, SETTING, ENDING, NOTES_TAGS,
  parseTagged, flatten, stripTrailingPunct, ensureStop, REF_SCENE, SCENE_SETTING, SETTING_TAIL,
} from './fixedBlocks.js';

export const AUTO_VERSION = 1;
export const MAX_AUTO_PICTURES = 8;
// Labelling accuracy has been measured only for these models (Opus: 79/79 pictures right over
// 13 runs). Any other writer's Auto result carries a warning and is held for Haris to check.
// Measured 2 Dec 2026 on bof-01 (scripts/auto-label-eval.mjs, 6 shuffled runs of 7 pictures each):
// claude-opus-5-5 42/42, gemini-4-neon-medium 42/42 labels right.
// Keys are "<writer id>:<served model>": the same model through another route (e.g. claude-sub,
// the Claude Code CLI on the subscription) counts as unmeasured until it has its own eval.
// claude-sub (Claude Code on the Max subscription, --restricted): 42/42, 2 Dec 2026 on bof-01.
// grok-sub (Grok Build CLI 1.0.92 on the grok.com membership, low thinking): 44/44 over 8 shuffled
// runs (7-picture set x4, 4-picture clash set x4), 39-65 s each, 3 Dec 2026 on bof-01.
export const AUTO_MEASURED_MODELS = ['claude:claude-opus-5-5', 'gemini:gemini-4-neon-medium', 'claude-sub:claude-opus-5-5', 'grok-sub:grok-4.7'];
export const unmeasuredWarning = (writerLabel) =>
  `Labelling has not been measured for ${writerLabel} yet: check every picture line.`;

export const ROLES = ['face', 'product', 'pose', 'scene', 'same_as', 'unknown'];
export const SLOTS = ['top', 'bottoms', 'dress', 'outerwear', 'shoes', 'bag', 'accessory'];
const SLOT_PLURAL = {
  top: 'tops', bottoms: 'bottoms', dress: 'dresses', outerwear: 'coats or jackets', shoes: 'shoes', bag: 'bags',
};
const LOGOS = ['badge', 'prints', 'none'];
const METALS = ['gold', 'silver'];
export const AUTO_BODY_TAGS = ['wearing', 'feet', 'extras', 'metal', 'pose', 'setting'];
const NO_CONFLICT = /^(none|no|nothing|n\/a|-)?\.?$/i;

export const REF_POSE = (n) => `Copy only the pose from @image_${n}, not the person, clothes or room.`;
export { REF_SCENE };
export const REF_SAME = (n, noun) => `@image_${n} is another view of the same ${noun}.`;
export const ENDING_MULTI = "No text, no watermark, no logos on her clothes except the products' own badges and prints.";
const unknownWarning = (n) =>
  `Picture ${n} was not identified and is not named. Say what it is (e.g. 'picture ${n} is the bag') and press Write prompt again.`;

// ---------- Haris's own labels in the brief ----------
const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
const OVERRIDE_RE = new RegExp(
  String.raw`(?:@image_|\b(?:picture|pic|image|photo)\s*#?\s*)(\d+|one|two|three|four|five|six|seven|eight)\s+(?:is|=|:|shows)\s+(.+?)(?=[.,;!?\n]|\s+and\s+(?:@image_|(?:picture|pic|image|photo)\b)|$)`,
  'gi'
);

/** "picture 6 is the bag", "pic two is her face", "@image_4 is the jeans" -> { 6: 'bag', 2: 'her face', 4: 'jeans' }. */
export function parsePictureOverrides(brief) {
  const out = {};
  if (typeof brief !== 'string') return out;
  for (const m of brief.matchAll(OVERRIDE_RE)) {
    const raw = m[1].toLowerCase();
    const n = /^\d+$/.test(raw) ? Number(raw) : NUM_WORDS[raw];
    const what = m[2].trim().replace(/^(?:the|a|an|my)\s+/i, '').trim();
    if (n >= 1 && what) out[n] = what;
  }
  return out;
}

// ---------- the writer's <pictures> list ----------
const clean = (s) => stripTrailingPunct(flatten(s || ''));
const PIC_REF = /@image|\bpicture\s*\d/i;

function parseLine(body) {
  const parts = body.split('|').map((p) => p.trim());
  const head = parts[0].toLowerCase().replace(/\s+/g, ' ');
  if (head === 'face') return { role: 'face' };
  if (head === 'unknown') return { role: 'unknown', note: clean(parts.slice(1).join(' | ')) || null };
  if (head === 'pose') return { role: 'pose', note: clean(parts.slice(1).join(' | ')) || null };
  if (head === 'scene') return { role: 'scene', note: clean(parts.slice(1).join(' | ')) || null };
  const same = /^same[_ ]as\s*(\d+)$/.exec(head);
  if (same) return { role: 'same_as', of: Number(same[1]) };
  if (head === 'product') {
    const slot = (parts[1] || '').toLowerCase();
    const noun = clean(parts[2]);
    let logo = 'none';
    const detailParts = [];
    for (const p of parts.slice(3)) {
      const lm = /^logo\s*[=:]\s*(\w+)/i.exec(p);
      if (lm) logo = lm[1].toLowerCase();
      else if (p) detailParts.push(p);
    }
    const details = clean(detailParts.join('; '));
    if (!noun || !details || !LOGOS.includes(logo)) return { role: 'unknown', note: 'product line incomplete' };
    return { role: 'product', slot: SLOTS.includes(slot) ? slot : null, noun, details, logo };
  }
  return null;
}

/**
 * Parse "<pictures>" text into one entry per shown picture.
 * `shown` = the picture numbers the writer was shown (1-based, in the order Haris attached them).
 * Missing, repeated or junk -> unknown. Returns Map(n -> entry); numbered lines for pictures that
 * were not shown are listed in the Map's `outOfRange` property.
 */
export function parsePictureList(text, shown) {
  const found = new Map();
  const repeated = new Set();
  const outOfRange = new Set();
  const shownSet = new Set(shown);
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(?:picture\s*)?(\d+)\s*[:.)\-]\s*(.+)$/i.exec(line);
    if (!m) continue;
    const n = Number(m[1]);
    if (!shownSet.has(n)) {
      outOfRange.add(n); // never used for a reference; reported so the result is held
      continue;
    }
    const entry = parseLine(m[2]);
    if (!entry) continue;
    if (found.has(n) || repeated.has(n)) {
      repeated.add(n);
      found.delete(n);
      continue;
    }
    found.set(n, entry);
  }
  const out = new Map();
  for (const n of shown) {
    if (repeated.has(n)) out.set(n, { role: 'unknown', note: 'labelled twice' });
    else out.set(n, found.get(n) || { role: 'unknown', note: 'not labelled' });
  }
  out.outOfRange = [...outOfRange].sort((a, b) => a - b);
  return out;
}

// ---------- the task ----------
const AUTO_EXAMPLE = `<pictures>
1: face
2: product | top | white ribbed crop top | fitted, square neck, thin straps, ribbed knit | logo=none
3: product | bottoms | blue straight-leg jeans | mid-blue wash, high waist, straight full-length leg, light fading on the thighs | logo=badge
4: pose | hand on hip, side-on to the mirror
5: same_as 3
6: unknown | too dark to tell
</pictures>
<recipe>one-colour base: white top against mid-blue denim, white trainers echo the top (X1, X4).</recipe>
<colour_word>blue</colour_word>
<pieces>Top: white ribbed crop top. Bottoms: blue straight-leg jeans. Feet: white trainers, white trainer socks. Metal: gold.</pieces>
<self_check>Both products are worn as sold. Picture 6 is unclear, so it is not used.</self_check>
<eye_checks>Is the jeans badge on the back pocket? Is the top's ribbing vertical?</eye_checks>
<wearing>She wears the white ribbed crop top tucked into the blue straight-leg jeans, the waistband showing.</wearing>
<feet>On her feet clean white leather trainers with white trainer socks.</feet>
<extras>No bag, no hat, no scarf, no belt.</extras>
<metal>gold</metal>
<pose>weight on one hip, one hand on her hip, side-on to the mirror</pose>
<setting>default</setting>
<conflicts>none</conflicts>
<clash>none</clash>`;

/**
 * Auto: the writer labels every shown picture and writes the outfit; the app writes the references.
 * shown: picture numbers the writer sees (attach order). overrides: Haris's own labels from the brief,
 * passed as claims to check against the photos, never as facts that rewrite a number.
 */
export function buildAutoTask({ brief, shown, rulebookText, facePicture = null, overrides = {}, faceName = 'Chelsea', roomPicture = null }) {
  const system = [
    "You are a stylist for Haris, who sells £15–30 womenswear on TikTok Shop UK through AI personas. He attaches several pictures (often his persona Chelsea's face plus product photos) and says what he wants. Your job has two parts: (1) say exactly what each picture is, and (2) write an outfit, in the pieces of an image prompt, that makes Chelsea wear the products. The app writes every picture reference itself from your list, so a wrong label puts the wrong product in a paid image: label with care.".replace(/Chelsea/g, faceName),
    "Haris's explicit asks always win, including the setting. The attached product photos are the products: never restyle, recolour or replace one. Use the rulebook only to fill gaps no picture or ask covers (base layers, shoes, socks, extras, jewellery metal). If an ask conflicts with a rule, keep his ask and flag it in <self_check>.",
    [
      'How to read the pictures:',
      "- Product photos often show a different model wearing the product. That model is not Chelsea and is not the product. Name the garment being sold (usually the one the photo is about, centred, or the one Haris names). Treat the other clothes in that photo as the photographer's styling, not as products.".replace(/Chelsea/g, faceName),
      '- Several products can look alike (e.g. three similar coats). Tell them apart by colour, length, collar, quilting, buttons and trims, and write those differences into each product\'s details.',
      "- A face picture is Chelsea's reference face: the same woman every time.".replace(/Chelsea/g, faceName),
      '- A pose picture is only for how she stands; a scene picture is only for the room.',
      '- If you cannot tell what a picture is, say unknown. A guess is worse than unknown.',
    ].join('\n'),
    `<rulebook>\n${rulebookText}\n</rulebook>`,
    [
      'Hard rules for what you write:',
      '- Name every shoe, sock and extra with its colour. Image models silently drop unnamed accessories.',
      '- Describe branded extras generically, never naming a fashion house.',
      "- Use each product's noun word for word in <wearing>, <feet> or <extras>, so the app can check every product is worn.",
      '- Say whether a coat is open, belted or zipped, and keep her waist and leg line readable.',
      '- Do not write picture references, the jewellery or hair line, or the ending. The app adds them.',
      '- Never write "@image" or "picture" plus a number anywhere except inside <pictures>.',
      '- Each tag except <pictures> is plain prose on one line.',
    ].join('\n'),
    [
      'Answer ONLY in these tags, in this order, nothing outside them.',
      '<pictures> one line per picture you are shown, "N: role", where role is one of:',
      '  face',
      '  product | slot | noun (1-4 words) | shape, colour and details | logo=badge, logo=prints or logo=none',
      `  (slot is one of: ${SLOTS.join(', ')})`,
      '  pose | what to copy',
      '  scene | the room',
      '  same_as M (the same product as picture M, another view)',
      '  unknown | why',
      '<recipe>, <colour_word>, <pieces>, <self_check>, <eye_checks>: your notes for Haris, not in the prompt.',
      '<wearing> how she wears each product, plus base layer and bottoms with colour and fit. <feet> shoes and socks, or "Barefoot.", or that the hems cover her feet. <extras> each extra with colour, or exactly "No bag, no hat, no scarf, no belt." <metal> gold or silver. <pose> one sentence. <setting> exactly "default" (the app\'s white bedroom mirror selfie) unless Haris asked for another setting or a scene picture is attached; then one sentence describing it. <conflicts> exactly "none", or one line for each note of Haris\'s about a picture that does not match what you see (e.g. "picture 3: he says the bag, it shows jeans"). Label each picture by what it shows. <clash> exactly "none", or, when the attached pieces clash under the rulebook, ONE short plain-English line: what clashes and the one change that would tie it together while keeping every attached piece (a change to what is not attached, such as the base layer, shoes or metal); never advise dropping, splitting or swapping an attached piece. Still dress her in every attached piece exactly as sold; the line is advice for Haris, never a reason to drop, swap or recolour a piece.',
      'Worked example (six pictures):',
      AUTO_EXAMPLE,
    ].join('\n'),
  ].join('\n\n');

  const lines = [`What Haris wants: ${brief || '(nothing typed: style the products in the pictures)'}`];
  const list = shown.map((n) => `Picture ${n}`).join(', ');
  lines.push(`You are shown ${shown.length} picture${shown.length === 1 ? '' : 's'}: ${list}. Give exactly one <pictures> line for each, using these numbers.`);
  if (facePicture) {
    lines.push(`Picture ${facePicture} is ${faceName}'s face: it is already known, so answer "${facePicture}: face" and do not describe her. No other picture is her face.`);
  }
  if (roomPicture) {
    lines.push(`Picture ${roomPicture} is the room: it is already known, so answer "${roomPicture}: scene | the room" and do not describe it as a product, a pose or a face. No other picture is the room.`);
  }
  const ov = Object.entries(overrides);
  if (ov.length) {
    lines.push(ov.map(([n, w]) => `Haris says picture ${n} is ${w}: check it against the photo, and report any mismatch in <conflicts>.`).join('\n'));
  }
  return { system, userText: lines.join('\n\n'), sentPictures: shown.length };
}

/**
 * The writer's one-line clash comment, or null for "none" / missing / junk. Advice only (Haris,
 * 2 Dec 2026): it never holds the result and never changes the outfit.
 */
export function clashAdvice(text) {
  if (text == null) return null;
  const s = flatten(text)
    .replace(/@image_\d+/gi, 'a picture')
    // Rulebook ids like "(S1, S2)" mean nothing to Haris in a note.
    .replace(/\s*\((?:[A-Z]{1,2}\d{1,3}[a-z]?(?:\s*,\s*|\s+and\s+)?)+\)/g, '')
    .slice(0, 300).trim();
  if (!s || /^(none|no clash(es)?|n\/a)\.?$/i.test(s)) return null;
  return `Styling note: ${s}`;
}

// ---------- assembly ----------
const STOP = new Set(['the', 'a', 'an', 'her', 'my', 'his', 'this', 'that', 'one', 'of', 'and', 'with', 'in', 'on', 'is']);
const words = (s) => String(s || '').toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => !STOP.has(w)) || [];
const singular = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const headNoun = (noun) => {
  const ws = words(noun);
  return ws.length ? ws[ws.length - 1] : '';
};
const mentions = (text, noun) => {
  const head = headNoun(noun);
  if (!head) return true;
  const stem = singular(head);
  return new RegExp(`\\b${stem}`, 'i').test(text);
};

function validateBody(tags, raw) {
  const bad = (msg) => new WriterError('bad_format', msg, 502, { raw });
  const out = {};
  for (const name of AUTO_BODY_TAGS) {
    const v = tags?.[name];
    if (v == null || !String(v).trim()) throw bad(`The writer left out "${name}".`);
    let s = flatten(v);
    if (/^(SETTING|END|POSE|N\/A|TBD)\.?$/i.test(s)) throw bad(`The writer left "${name}" as a placeholder.`);
    if (PIC_REF.test(s)) throw bad(`The writer put a picture reference in "${name}"; the app writes those.`);
    if (name !== 'setting' && /Setting:/i.test(s)) throw bad(`The writer wrote the setting inside "${name}"; the app writes it.`);
    if (name === 'metal') {
      s = s.toLowerCase().replace(/[.\s]+$/, '');
      if (!METALS.includes(s)) throw bad('The writer gave a jewellery metal other than gold or silver.');
    } else if (name === 'feet') {
      if (s.length < 8) throw bad('The writer gave no usable description of her feet.');
      s = ensureStop(s);
    } else if (name === 'pose') {
      s = ensureStop(s.replace(/^\s*pose\s*:\s*/i, ''));
    } else if (name === 'setting') {
      s = s.replace(/^\s*setting\s*:\s*/i, '');
      s = /^default\.?$/i.test(s) ? 'default' : stripTrailingPunct(s);
    } else {
      s = ensureStop(s);
    }
    if (!s || s === '.') throw bad(`The writer left "${name}" empty.`);
    out[name] = s;
  }
  return out;
}

export function parseAutoTags(text) {
  const out = {};
  for (const t of [...NOTES_TAGS, ...AUTO_BODY_TAGS, 'pictures', 'conflicts', 'clash']) out[t] = parseTagged(text, t);
  return out;
}

/**
 * Build the final prompt from the writer's tags.
 * shown: picture numbers the writer saw (every attached picture: Auto never slices).
 * Returns { prompt, warnings, pictures: [{ n, role, label, slot?, noun?, of? }], needs_check }.
 * needs_check is true whenever any check fired, so the bar holds the result for Haris to look at.
 */
export function assembleAutoPrompt({ tags, shown, facePicture = null, overrides = {}, raw, faceName = 'Chelsea', roomPicture = null }) {
  const body = validateBody(tags, raw);
  const warnings = [];
  const list = parsePictureList(tags?.pictures, shown);
  // A second <pictures> block may disagree with the first: only the first is read, so hold it.
  const blocks = String(raw || '').match(/<pictures>/gi)?.length || 0;
  if (blocks > 1) warnings.push('The writer gave more than one picture list; only the first was read. Check every picture line.');
  for (const n of list.outOfRange) {
    warnings.push(`The writer described a picture ${n} that isn't attached: check every picture line.`);
  }

  // Picture lines must not carry their own references or setting either.
  for (const [, e] of list) {
    if (e.role === 'product' && (PIC_REF.test(e.noun) || PIC_REF.test(e.details))) {
      throw new WriterError('bad_format', 'The writer put a picture reference inside a product description; the app writes those.', 502, { raw });
    }
  }

  const final = new Map(); // n -> entry, for every attached picture
  // (2) unknown: no reference line, one loud warning naming the picture.
  const markUnknown = (n, why, warning = unknownWarning(n)) => {
    final.set(n, { role: 'unknown', note: why });
    warnings.push(warning);
  };

  // (3) faces
  let face = null;
  if (facePicture) face = facePicture;
  for (const n of shown) {
    const e = list.get(n);
    if (n === face) {
      final.set(n, { role: 'face' });
      continue;
    }
    if (roomPicture && n === roomPicture) {
      // The app knows this picture is the room (like the face): the writer's label cannot change it.
      final.set(n, { role: 'scene', note: e?.role === 'scene' ? e.note : undefined });
      continue;
    }
    if (e.role === 'face') {
      if (facePicture) {
        markUnknown(n, 'second face', `Picture ${n} was read as a face, but ${faceName}'s face is picture ${facePicture}, so picture ${n} is not named. Say what it is (e.g. 'picture ${n} is the top') and press Write prompt again.`);
      } else if (face == null) {
        face = n;
        final.set(n, { role: 'face' });
        warnings.push(`Picture ${n} was read as her face: check it is ${faceName}.`);
      } else {
        markUnknown(n, 'second face', `Pictures ${face} and ${n} were both read as her face, so picture ${n} is not named. Say what it is (e.g. 'picture ${n} is the top') and press Write prompt again.`);
      }
      continue;
    }
    if (e.role === 'unknown') markUnknown(n, e.note || 'unknown');
    else final.set(n, e);
  }

  // (5) same_as from the writer: only another view of an identified PRODUCT. Look-alike products
  // are the risk, so every accepted same_as is also flagged for Haris to check.
  for (const n of shown) {
    const e = final.get(n);
    if (e?.role !== 'same_as') continue;
    const target = final.get(e.of);
    if (e.of === n || target?.role !== 'product') {
      markUnknown(n, 'same_as a picture that is not an identified product');
    } else {
      warnings.push(`Picture ${n} was read as another view of picture ${e.of} (the ${target.noun}): check it.`);
    }
  }

  // (4) products
  const products = [...final].filter(([, e]) => e.role === 'product').sort((a, b) => a[0] - b[0]);
  const outfit = `${body.wearing} ${body.feet} ${body.extras}`;
  const byNoun = new Map();
  const bySlot = new Map();
  for (const [n, e] of products) {
    const key = e.noun.toLowerCase();
    if (byNoun.has(key)) warnings.push(`Pictures ${byNoun.get(key)} and ${n} are both called "${e.noun}": check they are different products.`);
    else byNoun.set(key, n);
    if (e.slot && e.slot !== 'accessory') {
      if (bySlot.has(e.slot)) warnings.push(`Pictures ${bySlot.get(e.slot)} and ${n} are both ${SLOT_PLURAL[e.slot]}: check which she wears.`);
      else bySlot.set(e.slot, n);
    }
    if (!mentions(outfit, e.noun)) warnings.push(`The ${e.noun} (picture ${n}) is not in the outfit.`);
  }
  if (face == null) warnings.push(`No face picture found: the image will not be ${faceName}. Attach her face with the Face menu.`);
  if (!products.length) warnings.push('No product picture was identified: the products will not be exact.');

  // (6) Haris's own labels: check, warn on mismatch, never rewrite.
  for (const [k, said] of Object.entries(overrides)) {
    const n = Number(k);
    const e = final.get(n);
    if (!e) {
      warnings.push(`You said picture ${n} is ${said}, but there is no picture ${n}.`);
      continue;
    }
    if (e.role === 'unknown') continue; // already warned
    if (!claimMatches(said, e, final)) {
      warnings.push(`You said picture ${n} is ${said}, but the writer read it as ${labelFor(n, e, final, faceName)}: check it.`);
    }
  }

  // (6b) the writer's own report that a note of Haris's does not match the photo.
  const conflicts = flatten(tags?.conflicts || '');
  if (conflicts && !NO_CONFLICT.test(conflicts)) warnings.push(`The writer says your note does not match the pictures: ${conflicts}`);

  // (8) the prompt, in order
  const refs = [];
  if (face != null) refs.push(REF_FACE(face));
  for (const [n, e] of products) refs.push(REF_PRODUCT(n, e.noun, e.details, e.logo));
  const sorted = [...final].sort((a, b) => a[0] - b[0]);
  let scene = null;
  // The room Haris picked wins the setting over any other scene picture.
  if (roomPicture && final.get(roomPicture)?.role === 'scene') scene = roomPicture;
  for (const [n, e] of sorted) {
    if (e.role === 'same_as') {
      const t = final.get(e.of);
      refs.push(REF_SAME(n, t.noun)); // targets are always products (checked above)
    } else if (e.role === 'pose') refs.push(REF_POSE(n));
    else if (e.role === 'scene') {
      refs.push(REF_SCENE(n));
      if (scene == null) scene = n;
    }
  }
  let setting;
  if (roomPicture && scene === roomPicture) setting = SCENE_SETTING(scene); // the room Haris picked always wins
  else if (body.setting !== 'default') setting = `Setting: ${body.setting}; ${SETTING_TAIL}`;
  else if (scene != null) setting = SCENE_SETTING(scene);
  else setting = SETTING;
  const logos = products.map(([, e]) => e.logo);
  const ending = logos.some((l) => l !== 'none') ? ENDING_MULTI : ENDING.none;
  const parts = [...refs, body.wearing, body.feet, body.extras, FIXED_LOOK(body.metal), setting, `Pose: ${body.pose}`, ending];

  const pictures = sorted.map(([n, e]) => {
    const p = { n, role: e.role, label: labelFor(n, e, final, faceName) };
    if (e.slot) p.slot = e.slot;
    if (e.noun) p.noun = e.noun;
    if (e.role === 'same_as') p.of = e.of;
    return p;
  });
  return {
    prompt: parts.join(' '), warnings, pictures, needs_check: warnings.length > 0,
    defaultSetting: body.setting === 'default' && scene == null,
  };
}

// Haris's claim is matched on its HEAD NOUN only ("the red bag" -> bag), so a shared colour word
// can't make "red bag" match a "red crop top". The head noun must be a word of the writer's noun,
// the slot's name, or one of that slot's words below.
const SLOT_WORDS = {
  top: ['top', 'tee', 't-shirt', 'tshirt', 'shirt', 'blouse', 'jumper', 'fleece', 'hoodie'],
  bottoms: ['jeans', 'trousers', 'leggings', 'skirt', 'shorts', 'bottoms'],
  outerwear: ['coat', 'jacket', 'outerwear'],
  shoes: ['shoes', 'trainers', 'boots', 'heels'],
  bag: ['bag'],
  dress: ['dress'],
  accessory: ['accessory'],
};
const KEEP_PLURAL = new Set(['jeans', 'trousers', 'leggings', 'shorts', 'bottoms', 'shoes', 'trainers', 'boots', 'heels', 'dress']);
const ROLE_WORDS = { face: ['face'], pose: ['pose'], scene: ['room', 'scene', 'background', 'setting'] };
const norm = (w) => (KEEP_PLURAL.has(w) ? w : singular(w));
const claimHead = (said) => {
  const ws = String(said || '').toLowerCase().match(/[a-z0-9-]+/g)?.filter((w) => !STOP.has(w)) || [];
  return ws.length ? norm(ws[ws.length - 1]) : '';
};

/** True when Haris's "picture N is the X" agrees with what the writer read for that picture. */
export function claimMatches(said, e, final) {
  const head = claimHead(said);
  if (!head) return true;
  let entry = e;
  if (e.role === 'same_as') entry = final?.get(e.of) || e;
  if (entry.role !== 'product') return (ROLE_WORDS[entry.role] || []).includes(head);
  const nounWords = (entry.noun || '').toLowerCase().match(/[a-z0-9-]+/g)?.map(norm) || [];
  if (nounWords.includes(head)) return true;
  if (entry.slot && (head === entry.slot || (SLOT_WORDS[entry.slot] || []).map(norm).includes(head))) return true;
  return false;
}

function labelFor(n, e, final, faceName = 'Chelsea') {
  switch (e.role) {
    case 'face': return `${faceName}'s face`;
    case 'product': return e.noun;
    case 'pose': return e.note ? `pose: ${e.note}` : 'pose';
    case 'scene': return e.note ? `room: ${e.note}` : 'room';
    case 'same_as': {
      const t = final.get(e.of);
      return `same as ${e.of}${t?.noun ? ` (${t.noun})` : ''}`;
    }
    default: return 'not identified';
  }
}
