// Fixed text the app adds around what the model writes, plus slot parsing and checks.
// No imports from next/*. Pure functions, so tests run with no install.
//
// Stylist mode: the model fills slots in tags; the app writes the reference lines,
// jewellery/hair line, setting and ending itself, so the model cannot drop or change them.

import { WriterError } from './errors.js';

export const FIXED_BLOCKS_VERSION = 1;

export const REF_FACE = (n) => `Use @image_${n} for her face and hair exactly (same woman).`;
export const STITCH = {
  badge: (n) => `stitching and badge exactly as @image_${n}`,
  other: (n) => `stitching and details exactly as @image_${n}`,
};
export const REF_PRODUCT = (n, noun, details, logo) =>
  `Use @image_${n} for the ${noun} exactly: ${details}; ${logo === 'badge' ? STITCH.badge(n) : STITCH.other(n)}.`;
export const NO_PRODUCT_REF = (details) => `She wears ${details}.`;
export const FIXED_LOOK = (metal) =>
  `Small ${metal} hoop earrings, a thin ${metal} bracelet, white nails, long hair down and blow-dried.`;
export const SETTING =
  'Setting: full-length mirror selfie in a bright UK bedroom with white fitted wardrobes, grey carpet and soft daylight; she holds a white iPhone in a plain white phone case at chest height so her face shows; vertical 9:16 phone photo, natural skin texture, not a studio shot.';
// The room reference, shared with Auto: the app writes it so the model cannot drop or renumber it.
export const REF_SCENE = (n) => `Use @image_${n} for the room only.`;
export const SETTING_TAIL = 'vertical 9:16 phone photo, natural skin texture, not a studio shot.';
export const SCENE_SETTING = (n) =>
  `Setting: full-length mirror selfie in the room from @image_${n}; she holds a white iPhone in a plain white phone case at chest height so her face shows; ${SETTING_TAIL}`;
export const ENDING = {
  badge: "No text, no watermark, no logos on her clothes except the product's own badge.",
  prints: "No text, no watermark, no logos on her clothes except the product's own prints.",
  none: 'No text, no watermark, no logos.',
};

// Tags the stylist answers in. NOTES_TAGS come back to the UI; they are not in the prompt.
export const NOTES_TAGS = ['recipe', 'colour_word', 'pieces', 'self_check', 'eye_checks'];
export const PROMPT_SLOTS = ['product_noun', 'product_details', 'wearing', 'feet', 'extras', 'metal', 'pose', 'logo'];
const SENTENCE_SLOTS = ['wearing', 'feet', 'extras', 'pose'];
const METALS = ['gold', 'silver'];
const LOGOS = ['badge', 'prints', 'none'];

/** First <tag>...</tag> in the text (case-insensitive), trimmed, or null. Tolerates prose around it. */
export function parseTagged(text, tag) {
  if (typeof text !== 'string') return null;
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(text);
  return m ? m[1].trim() : null;
}

export function parseStylistTags(text) {
  const out = {};
  for (const t of [...NOTES_TAGS, ...PROMPT_SLOTS, 'picture_roles']) out[t] = parseTagged(text, t);
  return out;
}

export const flatten = (s) => String(s).replace(/\s*[\r\n]+\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
export const stripTrailingPunct = (s) => s.replace(/[\s.;:,!?]+$/, '').trim();
export const ensureStop = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);
const PLACEHOLDER = /^(SETTING|END|POSE|N\/A|TBD)\.?$/i;

/**
 * Check and clean the slots. Throws bad_format (with raw) when a slot is unusable.
 * Returns cleaned slots: line breaks flattened; full stops only on sentence slots (R5);
 * no trailing punctuation on product_noun / product_details; a leading "Pose:" removed.
 */
export function validateStylistSlots(slots, raw) {
  const bad = (msg) => new WriterError('bad_format', msg, 502, { raw });
  const out = {};
  for (const name of PROMPT_SLOTS) {
    const v = slots?.[name];
    if (v == null || !String(v).trim()) throw bad(`The writer left out "${name}".`);
    let s = flatten(v);
    if (PLACEHOLDER.test(s)) throw bad(`The writer left "${name}" as a placeholder.`);
    if (/@image_/i.test(s)) throw bad(`The writer put a picture reference in "${name}"; the app writes those.`);
    if (/Setting:/i.test(s)) throw bad(`The writer wrote the setting inside "${name}"; the app writes it.`);
    if (name === 'metal') {
      s = s.toLowerCase().replace(/[.\s]+$/, '');
      if (!METALS.includes(s)) throw bad('The writer gave a jewellery metal other than gold or silver.');
    } else if (name === 'logo') {
      s = s.toLowerCase().replace(/[.\s]+$/, '');
      if (!LOGOS.includes(s)) throw bad('The writer gave a logo value other than badge, prints or none.');
    } else if (name === 'feet') {
      if (s.length < 8) throw bad('The writer gave no usable description of her feet.');
    }
    if (name === 'pose') s = s.replace(/^\s*pose\s*:\s*/i, '');
    if (name === 'product_noun' || name === 'product_details') s = stripTrailingPunct(s);
    if (SENTENCE_SLOTS.includes(name)) s = ensureStop(s);
    if (!s) throw bad(`The writer left "${name}" empty.`);
    out[name] = s;
  }
  return out;
}

/**
 * <picture_roles> like "face=1 product=2", "product=1", "face=1" or "none".
 * `sent` = how many pictures the writer was shown (max 2). Returns { face, product, unclear }.
 * Indexes are 1-based and refer to the order Haris attached the pictures (= order sent to the generator).
 */
export function parsePictureRoles(text, sent) {
  const out = { face: null, product: null, unclear: false };
  if (sent === 0) return out;
  if (text == null) return { ...out, unclear: true };
  const t = text.toLowerCase();
  const get = (k) => {
    const m = new RegExp(`${k}\\s*[=:]\\s*(\\d+|none)`).exec(t);
    if (!m) return undefined;
    if (m[1] === 'none') return null;
    const n = Number(m[1]);
    return n >= 1 && n <= sent ? n : undefined;
  };
  const face = get('face');
  const product = get('product');
  const isNone = /^\s*none\s*$/.test(t);
  if (face === undefined && product === undefined && !isNone) return { ...out, unclear: true };
  out.face = face ?? null;
  out.product = product ?? null;
  if (out.face && out.product && out.face === out.product) return { face: null, product: null, unclear: true };
  return out;
}

/**
 * Build the final stylist prompt.
 * pictureCount = pictures Haris attached (0..4). `rolesText` = the writer's <picture_roles>.
 * Returns { prompt, warnings, roles }.
 */
export function assembleStylistPrompt({ slots, rolesText, pictureCount, raw, facePicture = null, faceName = 'Chelsea', roomPicture = null }) {
  const s = validateStylistSlots(slots, raw);
  const warnings = [];
  // With a room the writer is shown pictures 1..max(3, room) (face, room and product fit), so numbers stay true.
  const sent = roomPicture ? Math.min(pictureCount, Math.max(3, roomPicture)) : Math.min(pictureCount, 2);
  // When the app already knows the face picture, roles are fixed by the app, not parsed from the writer.
  let roles;
  if (roomPicture) {
    // The app knows the face (when it says so) and the room; the writer names the product among the rest.
    const asked = parsePictureRoles(rolesText, sent);
    const ok = (n) => n && n !== roomPicture;
    const face = facePicture && facePicture !== roomPicture ? facePicture : ok(asked.face) ? asked.face : null;
    let product = ok(asked.product) && asked.product !== face ? asked.product : null;
    const rest = [];
    for (let n = 1; n <= sent; n++) if (n !== roomPicture && n !== face) rest.push(n);
    if (!product && rest.length === 1 && face) product = rest[0];
    roles = { face, product, unclear: !face && !product && asked.unclear };
    if (pictureCount > sent) warnings.push('Pictures after the room are not named in the prompt.');
    const named = new Set([roles.face, roles.product, roomPicture]);
    for (let n = 1; n <= sent; n++) if (!named.has(n) && !roles.unclear) warnings.push(`Picture ${n} is not named in the prompt.`);
  } else {
    roles = facePicture && sent > 0
      ? { face: facePicture, product: sent > 1 ? 3 - facePicture : null, unclear: false }
      : parsePictureRoles(rolesText, sent);
    if (pictureCount >= 3) warnings.push('Pictures 3+ are not named in the prompt.');
  }

  if (roles.unclear) {
    // The writer could not say which picture is which. Fall back to the hinted order
    // (1 = face, 2 = product) and say so loudly. R2: normally the writer's roles are used.
    const open = [];
    for (let n = 1; n <= sent; n++) if (n !== roomPicture) open.push(n);
    roles = open.length >= 2 ? { face: open[0], product: open[1] } : { face: open[0] ?? null, product: null };
    warnings.push(
      open.length >= 2 && roomPicture
        ? `Could not tell which picture is which: assumed picture ${open[0]} is her face and picture ${open[1]} the product. Check the order.`
        : sent >= 2
        ? 'Could not tell which picture is which: assumed picture 1 is her face and picture 2 the product. Check the order.'
        : 'Could not tell what the picture is: assumed it is her face.'
    );
  }

  const refs = [];
  if (pictureCount === 0) {
    warnings.push(`No pictures attached: the image will not be ${faceName} or the exact product.`);
    refs.push(NO_PRODUCT_REF(s.product_details));
  } else {
    if (roles.face) refs.push(REF_FACE(roles.face));
    else warnings.push(`No face picture found: the image will not be ${faceName}. Attach her face as picture 1.`);
    if (roles.product) refs.push(REF_PRODUCT(roles.product, s.product_noun, s.product_details, s.logo));
    else {
      refs.push(NO_PRODUCT_REF(s.product_details));
      if (roles.face) warnings.push('Only one picture attached: treated as her face. Attach the product photo second for an exact product.');
      else warnings.push('No product picture found: the product will not be exact.');
    }
  }

  if (roomPicture) refs.push(REF_SCENE(roomPicture));
  const parts = [...refs, s.wearing, s.feet, s.extras, FIXED_LOOK(s.metal), roomPicture ? SCENE_SETTING(roomPicture) : SETTING, `Pose: ${s.pose}`, ENDING[s.logo]];
  return { prompt: parts.join(' '), warnings, roles };
}

/** Write mode: take <prompt>...</prompt> (or the whole text), strip fences and wrapping quotes. */
export function cleanWritePrompt(text) {
  if (typeof text !== 'string') return '';
  let t = parseTagged(text, 'prompt');
  if (t == null) t = text.replace(/<note>[\s\S]*?<\/note>/gi, '');
  t = t.trim();
  t = t.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  const pairs = [['"', '"'], ["'", "'"], ['“', '”']];
  for (const [a, b] of pairs) {
    if (t.length > 1 && t.startsWith(a) && t.endsWith(b)) {
      t = t.slice(1, -1).trim();
      break;
    }
  }
  return t;
}

export function parseWriteNote(text) {
  return parseTagged(text, 'note');
}
