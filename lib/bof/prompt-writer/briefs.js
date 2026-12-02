// The instructions given to the writing model. Pure text builders, no I/O.

export const BRIEF_VERSION = 2;

// Haris's explicit asks always win (R1, "no bans" ruling 19 Nov 2026).
const HARIS_WINS =
  "Haris's explicit asks always win. The rulebook fills only what he didn't specify. If an ask conflicts with a rule, keep his ask and flag it in <self_check>.";

const RED_COAT_EXAMPLE = `<picture_roles>face=1 product=2</picture_roles>
<recipe>franx: one colour base in the coat's shade plus matched extras, because the coat is a single statement piece (X1, X3).</recipe>
<colour_word>red</colour_word>
<pieces>Coat: pillar-box red, worn open, hood down (S4). Base: skin-tight burgundy-red bodysuit and leggings, the darker undertone of the coat (S3). Feet: clean wheat-cream trainers, cream crew socks (X4). Extra: small red quilted chain-strap bag. Metal: gold (X6).</pieces>
<self_check>One colour word: red. The red comes back at the bag. Nothing random. Waist and leg line readable.</self_check>
<eye_checks>Does the burgundy base read as a deliberate darker red or a second colour? Is the sleeve badge visible? Is the quilting still horizontal channels?</eye_checks>
<product_noun>red padded coat</product_noun>
<product_details>shape, colour, details (pillar-box red, horizontal quilted channels, fluffy tan faux-fur trimmed hood, round dark badge on the upper sleeve, mid-thigh to knee length)</product_details>
<wearing>She wears the coat fully unzipped and open, hood down so the tan fur ruff sits around her neck. Under it a skin-tight long-sleeve scoop-neck bodysuit in deep burgundy-red and skin-tight full-length leggings in the same deep burgundy-red.</wearing>
<feet>On her feet chunky clean wheat-cream trainers with cream-white crew socks pushed down just above them.</feet>
<extras>On her shoulder a small red quilted chain-strap bag with a gold chain.</extras>
<metal>gold</metal>
<pose>weight on one hip, her waist and leg line readable, coat open</pose>
<logo>badge</logo>`;

/** Stylist: the model fills slots; the app writes everything fixed. */
export function buildStylistTask({ brief, pictureCount, rulebookText, facePicture = null, faceName = 'Chelsea', roomPicture = null }) {
  const system = [
    // 1. role and reader (from STYLIST-AGENT.md)
    "You are a stylist for Haris, who sells £15–30 womenswear on TikTok Shop UK through AI personas. Your job: turn one line about a product (often a voice note, e.g. \"this is a blue Trespass jacket with a hood\") into a complete outfit written the way the winning accounts style, and the pieces of an image prompt that makes his persona Chelsea wear it. Joshua's criticism of the current videos is that they look \"thrown on\" (the product plus a random top and black leggings). The winners make every outfit a coordinated set.".replace(/Chelsea/g, faceName),
    // 2. only source
    'Your only styling source is the rulebook below. Use its rules, not general fashion taste. If the product breaks a rule, say so in <self_check> and solve it the way the rules imply.',
    HARIS_WINS,
    // 3. rulebook
    `<rulebook>\n${rulebookText}\n</rulebook>`,
    // 4. hard rules
    [
      'Hard rules for what you write:',
      '- Name every shoe, sock and extra with its colour. Image models silently drop unnamed accessories.',
      '- Describe branded extras generically, never naming a fashion house, e.g. "olive rubber wellies with a small white logo".',
      `- Extras must make sense in ${roomPicture ? 'her room' : 'her bedroom'} (advisory: keep anything Haris asked for and flag it in <self_check>).`,
      '- Say whether the coat is open, belted or zipped, and keep her waist and leg line readable.',
      '- Do not write the setting, picture references, the jewellery or hair line, or the ending. The app adds them.',
      '- Never write "@image" anywhere in your answer. Picture numbers go only inside <picture_roles>.',
      '- Each of the prompt slots below is plain prose on one line.',
    ].join('\n'),
    // 5. tags + example
    [
      'Answer ONLY in these tags, in this order, nothing outside them.',
      '<picture_roles> which attached picture is what, e.g. "face=1 product=2", "product=1", "face=1" or "none". Pictures are numbered in the order shown. Face means the persona\'s reference face (the same woman every time).',
      '<recipe>, <colour_word>, <pieces>, <self_check>, <eye_checks>: your notes for Haris (recipe chosen and why in one sentence; the one colour word; every piece with exact shade, fit and the rule IDs; the honest four-point check; 2-3 specifics a human should check by eye). These are not in the prompt.',
      '<product_noun> 1-4 words, e.g. "red padded coat". <product_details> shape, colour and details of the product. <wearing> how she wears it, plus base layer and bottoms with colour and fit. <feet> shoes and socks, or "Barefoot.", or that the hems cover her feet. <extras> each extra with colour, or exactly "No bag, no hat, no scarf, no belt." <metal> gold or silver. <pose> one sentence, weight on one hip, figure readable. <logo> badge (the product has a badge), prints (it has prints) or none.',
      'Worked example (the red padded coat):',
      RED_COAT_EXAMPLE,
    ].join('\n'),
  ].join('\n\n');

  const lines = [`Product, in Haris's words: ${brief || '(nothing typed: work from the pictures)'}`];
  const sent = roomPicture ? Math.min(pictureCount, Math.max(2, roomPicture)) : Math.min(pictureCount, 2);
  if (roomPicture && sent > 0) {
    const rest = [];
    for (let n = 1; n <= sent; n++) if (n !== roomPicture && n !== facePicture) rest.push(n);
    const shown = `You are shown ${sent} picture${sent > 1 ? 's' : ''}, labelled Picture 1${sent > 1 ? ` to Picture ${sent}` : ''}. Picture ${roomPicture} is the room: it is already known, so do not describe it as a product and do not style around it. `;
    if (facePicture) {
      lines.push(
        shown +
          `Picture ${facePicture} is ${faceName}'s face: it is already known, so do not re-identify it or describe her. ` +
          (rest.length === 1
            ? `Picture ${rest[0]} is the product photo. Describe the product from its photo; where it differs from his words, trust the photo. Answer <picture_roles> as "face=${facePicture} product=${rest[0]}".`
            : `There is no single product photo, so work from his words and answer <picture_roles> as "face=${facePicture}".`)
      );
    } else {
      lines.push(
        shown +
          `One of the others may be ${faceName}'s face and one the product photo, in either order. Say which in <picture_roles> (never the room). Describe the product from its photo; where it differs from his words, trust the photo.`
      );
    }
  } else if (facePicture && sent > 0) {
    const other = sent > 1 ? 3 - facePicture : null;
    lines.push(
      `You are shown ${sent} picture${sent > 1 ? 's' : ''}, labelled Picture 1${sent > 1 ? ' and Picture 2' : ''}. Picture ${facePicture} is ${faceName}'s face: it is already known, so do not re-identify it or describe her. ` +
        (other
          ? `Picture ${other} is the product photo. Describe the product from its photo; where it differs from his words, trust the photo. Answer <picture_roles> as "face=${facePicture} product=${other}".`
          : `There is no product photo, so work from his words and answer <picture_roles> as "face=${facePicture}".`)
    );
  } else if (sent > 0) {
    lines.push(
      `You are shown ${sent} picture${sent > 1 ? 's' : ''}, labelled Picture 1${sent > 1 ? ' and Picture 2' : ''}. One may be ${faceName}'s face and one the product photo, in either order. Say which in <picture_roles>. Describe the product from its photo; where it differs from his words, trust the photo.`
    );
  } else {
    lines.push('No pictures: work from his words only, and use <picture_roles>none</picture_roles>.');
  }
  return { system, userText: lines.join('\n\n'), sentPictures: sent };
}

/** Write mode: one paste-ready prompt for the generator he names. */
export function buildWriteTask({ brief, target, modelName, pictureCount }) {
  const what = target === 'video' ? 'a video' : 'an image';
  const system = [
    `You write prompts for Haris, who sells £15–30 womenswear on TikTok Shop UK through AI personas. He tells you what he wants (and may attach pictures); you write one paste-ready prompt that he will paste into ${modelName || 'his generator'} to make ${what}. He will edit it before using it.`,
    HARIS_WINS,
    [
      'Rules for the prompt:',
      '- One prompt that does exactly what he asked. No preamble, no explanation, no options.',
      '- Attached pictures go to the generator in the same order. Call them @image_1, @image_2 and so on. Say what to take from each and what stays unchanged, e.g. "keep everything else exactly as in @image_1".',
      '- Name every garment, shoe, sock and accessory with its colour. Image and video models silently drop or change anything unnamed.',
      '- If a phone is in shot, write "plain white phone case" (models invent a coloured one otherwise).',
      '- Describe stitching, quilting and badge placement of a product precisely, so the model keeps them.',
      '- End with what must not appear (no text, no watermark, no logos unless the product\'s own).',
      target === 'video'
        ? '- Video: write the action in order with rough timings, the camera, and any spoken line in quotes.'
        : '- Image: describe the shot, the pose and the light in plain words.',
    ].join('\n'),
    'Answer with the prompt inside <prompt></prompt> tags. You may add one short <note></note> after it for anything Haris should know.',
  ].join('\n\n');

  const lines = [`What Haris wants: ${brief || '(nothing typed: describe what to change from the pictures)'}`];
  if (pictureCount > 0) {
    lines.push(
      `${pictureCount} picture${pictureCount > 1 ? 's are' : ' is'} attached, shown in order as Picture 1${pictureCount > 1 ? ' to Picture ' + pictureCount : ''}. They will be given to the generator in that order as @image_1${pictureCount > 1 ? ' to @image_' + pictureCount : ''}.`
    );
  } else {
    lines.push('No pictures are attached.');
  }
  return { system, userText: lines.join('\n\n') };
}
