// Pure logic for attaching Library pictures (face / ref / product / room) to a studio's
// reference-picture list. No React, no fetch: unit-tested in tests/libraryAttach.test.mjs.
//
// Slot rules (the reason: prompts name pictures by number, @image_2 etc., so a swap must not
// shift the numbers of the other pictures):
//   face    index 0, replaced by removing the old face and putting the new one first.
//   ref     appended as a plain picture.
//   room    ONE slot. First attach appends it last; picking another room replaces it at the
//           same index; removing it just drops it.

export const ATTACH_EVENT = "bof:library-attach";
export const ATTACH_ROLES = ["face", "ref", "room", "product"];
export const MAX_ATTACH_PICTURES = 8;
export const MAX_ROOM_NAME = 60; // same cap as the server (lib/bof/library/rooms.js)

/** Only same-server API paths are ever fetched (no external hosts from an event). */
export function isAllowedAttachSrc(src) {
  return typeof src === "string" && /^\/api\/bof\/[A-Za-z0-9._~%\-\/]+(\?[A-Za-z0-9._~%=&\-]*)?$/.test(src) && !src.includes("..");
}

/**
 * Check a 'bof:library-attach' detail for one studio. Returns { ok, pictures, prompt, reason }.
 * Pictures with a bad role or src are dropped; ok is false when none survive or the target differs.
 */
export function validateAttachDetail(detail, target) {
  if (!detail || typeof detail !== "object") return { ok: false, pictures: [], reason: "no detail" };
  if (detail.target !== target) return { ok: false, pictures: [], reason: "other target" };
  const list = Array.isArray(detail.pictures) ? detail.pictures : [];
  const pictures = [];
  let seenRoom = false;
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    if (!ATTACH_ROLES.includes(p.role)) continue;
    if (!isAllowedAttachSrc(p.src)) continue;
    if (p.role === "room") {
      if (seenRoom) continue; // only one room slot: first one wins
      seenRoom = true;
    }
    pictures.push({
      role: p.role,
      src: p.src,
      name: typeof p.name === "string" && p.name.trim() ? p.name.trim().slice(0, 80) : p.role,
      personaId: typeof p.personaId === "string" ? p.personaId : undefined,
      refId: typeof p.refId === "string" ? p.refId : undefined,
      roomId: typeof p.roomId === "string" ? p.roomId : undefined,
    });
    if (pictures.length >= MAX_ATTACH_PICTURES) break;
  }
  const prompt = typeof detail.prompt === "string" ? detail.prompt : undefined;
  return { ok: pictures.length > 0, pictures, prompt, reason: pictures.length ? "" : "no usable pictures" };
}

/** Face goes first; the previous face (if any) is removed. Same result shape as promptWriter.withFace. */
export function placeFace(urls, oldFaceUrl, newFaceUrl) {
  const others = (Array.isArray(urls) ? urls : []).filter((u) => u !== oldFaceUrl && u !== newFaceUrl);
  return newFaceUrl ? [newFaceUrl, ...others] : others;
}

/**
 * Put the room picture in its single slot. Replaces oldRoomUrl at the same index; otherwise appends last.
 * Returns { urls, index, replaced, overflow, shifted }. overflow = true (and urls unchanged) when appending would
 * pass `limit`. shifted = true when some unrelated picture changed number.
 *
 * The slot is followed by identity (its index), not by URL: if the new room's picture is already in the list as
 * another picture, that existing slot becomes the room slot (nothing is duplicated and nothing before it moves),
 * and the old room's slot is the only one dropped. Only pictures after the dropped slot move up, and then
 * shifted is true so the caller can warn that picture numbers moved.
 */
export function placeRoom(urls, oldRoomUrl, newRoomUrl, limit = Infinity) {
  const list = Array.isArray(urls) ? [...urls] : [];
  const oldIdx = oldRoomUrl ? list.indexOf(oldRoomUrl) : -1;
  if (!newRoomUrl) return { urls: list, index: -1, replaced: false, overflow: false, shifted: false };
  if (oldIdx >= 0) {
    const dupIdx = newRoomUrl === oldRoomUrl ? -1 : list.indexOf(newRoomUrl);
    if (dupIdx < 0) {
      list[oldIdx] = newRoomUrl;
      return { urls: list, index: oldIdx, replaced: true, overflow: false, shifted: false };
    }
    list.splice(oldIdx, 1);
    return { urls: list, index: list.indexOf(newRoomUrl), replaced: true, overflow: false, shifted: oldIdx < list.length };
  }
  if (list.includes(newRoomUrl)) return { urls: list, index: list.indexOf(newRoomUrl), replaced: false, overflow: false, shifted: false };
  if (list.length >= limit) return { urls: list, index: -1, replaced: false, overflow: true, shifted: false };
  list.push(newRoomUrl);
  return { urls: list, index: list.length - 1, replaced: false, overflow: false, shifted: false };
}

export function removeRoom(urls, roomUrl) {
  return (Array.isArray(urls) ? urls : []).filter((u) => u !== roomUrl);
}

/** True when dropping the room picture would change the number of a picture that comes after it. */
export function roomRemovalShifts(urls, roomUrl) {
  const list = Array.isArray(urls) ? urls : [];
  const i = list.indexOf(roomUrl);
  return i >= 0 && i < list.length - 1;
}

/** Append a plain picture (ref/product). Returns { urls, overflow }; unchanged when present or over the limit. */
export function appendPicture(urls, url, limit = Infinity) {
  const list = Array.isArray(urls) ? urls : [];
  if (!url || list.includes(url)) return { urls: list, overflow: false };
  if (list.length >= limit) return { urls: list, overflow: true };
  return { urls: [...list, url], overflow: false };
}

/** Route for a persona picture: the chosen reference, or the default face when refId is absent. */
export function personaPicturePath(personaId, refId) {
  const id = encodeURIComponent(personaId);
  return refId ? `/api/bof/personas/${id}/refs/${encodeURIComponent(refId)}` : `/api/bof/personas/${id}/face`;
}

/** 'bof-<uuid>-N.ext' from a studio result URL ('/api/media/<name>' or an absolute URL to it), else null. */
export function mediaFileFromUrl(url) {
  if (typeof url !== "string") return null;
  let path = url;
  try {
    path = new URL(url, "http://local.invalid").pathname;
  } catch {
    return null;
  }
  const m = /^\/api\/media\/(bof-[0-9a-f-]{36}-\d+\.[a-z0-9]{2,4})$/.exec(path);
  return m ? m[1] : null;
}

/** Body for POST /api/bof/library/rooms from a generated result: mediaFile when local, else url. */
export function roomBodyFromResult(name, url) {
  const clean = String(name || "").trim().slice(0, MAX_ROOM_NAME);
  if (!clean) return null;
  const mediaFile = mediaFileFromUrl(url);
  if (mediaFile) return { name: clean, mediaFile };
  if (typeof url === "string" && /^https:\/\//.test(url)) return { name: clean, url };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Kling 3.0 Omni "copy a clip" mode (night-shift model). Pure logic, no React.
//
// Why numbering matters: the prompt says @image_1, @image_2 ... and kie reads the pictures in the
// order we send them. So `numberPictures` is the one source of both the labels on screen and the
// order of images_list, and product/room are slots replaced in place so a swap never renumbers.
// The persona element pictures are NOT part of images_list; the prompt names her as @<element name>.
// ---------------------------------------------------------------------------------------------

export const OMNI_MODEL_ID = "kling-3-omni-transformation";
export const OMNI_MODEL_LABEL = "Kling 3.0 Omni — copy a clip (night-shift model)";
export const OMNI_CLIP_MIN_SECONDS = 2;
export const OMNI_CLIP_MAX_SECONDS = 10;
export const OMNI_MAX_CLIP_BYTES = 60 * 1024 * 1024;
export const MAX_OMNI_PICTURES = 6;
export const MAX_ELEMENT_IMAGES = 4;
export const OMNI_RESOLUTIONS = ["720p", "1080p"];
export const OMNI_ASPECT_RATIOS = ["9:16", "16:9", "1:1"];
const OMNI_PICTURE_ROLES = ["product", "room", "image"];
const ELEMENT_NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
const SAFE_NAME_RE = /^[A-Za-z0-9._~-]+$/;

const fmtSeconds = (n) => String(Math.round(n * 10) / 10);

/** Null when the clip length is fine (or not known yet); else the same message the server gives. */
export function clipLengthProblem(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  if (seconds < OMNI_CLIP_MIN_SECONDS || seconds > OMNI_CLIP_MAX_SECONDS) {
    return `Clip must be ${OMNI_CLIP_MIN_SECONDS}–${OMNI_CLIP_MAX_SECONDS} seconds; this one is ${fmtSeconds(seconds)} s`;
  }
  return null;
}

/** Content-Type for a clip upload (mp4 or mov), from the file's type or its extension; null = unsupported. */
export function clipContentType(file) {
  const type = String(file?.type || "").toLowerCase();
  if (type === "video/mp4" || type === "video/quicktime") return type;
  const name = String(file?.name || "").toLowerCase();
  if (/\.mp4$/.test(name)) return "video/mp4";
  if (/\.mov$/.test(name)) return "video/quicktime";
  return null;
}

/** First problem with a file chosen as the source clip (type, size), or null. Length is checked once read. */
export function clipFileProblem(file) {
  if (!file) return "Pick a clip first.";
  if (!clipContentType(file)) return "The source clip must be an mp4 or mov file.";
  if (file.size > OMNI_MAX_CLIP_BYTES) return "That clip is over 60 MB. Trim or compress it first.";
  return null;
}

/** Element name used in the prompt as @<name>: lowercased persona id that fits kie's rule, or "". */
export function elementNameFor(raw) {
  let s = String(raw || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (s && !/^[a-z]/.test(s)) s = `p_${s}`;
  s = s.slice(0, 24).replace(/_+$/g, "");
  return ELEMENT_NAME_RE.test(s) ? s : "";
}

export function defaultElementDescription(displayName) {
  const n = String(displayName || "").trim();
  return `${n || "Her"}, the woman in these reference pictures`;
}

/** Persona refs -> element pictures: default face first, then the library's own order, at most 4. */
export function pickElementRefs(refs, limit = MAX_ELEMENT_IMAGES) {
  const list = Array.isArray(refs) ? refs.filter((r) => r && r.id) : [];
  const first = list.filter((r) => r.isDefault);
  const rest = list.filter((r) => !r.isDefault);
  return [...first, ...rest].slice(0, limit);
}

/** Pictures with their prompt labels: @image_1, @image_2 ... in the exact order images_list is sent. */
export function numberPictures(pictures) {
  return (Array.isArray(pictures) ? pictures : []).map((p, i) => ({ ...p, number: i + 1, label: `@image_${i + 1}` }));
}

/**
 * Put a picture in the Omni list. product and room are single slots: a new one replaces the old at the
 * same position (nothing renumbers); a first one appends. Extras ("image") append, no duplicates.
 * Returns { pictures, overflow }; unchanged on overflow.
 */
export function placeOmniPicture(pictures, pic, limit = MAX_OMNI_PICTURES) {
  const list = Array.isArray(pictures) ? [...pictures] : [];
  if (!pic || !pic.src || !OMNI_PICTURE_ROLES.includes(pic.role)) return { pictures: list, overflow: false };
  const entry = { role: pic.role, src: pic.src, name: pic.name || pic.role, ...(pic.roomId ? { roomId: pic.roomId } : {}) };
  if (pic.role !== "image") {
    const at = list.findIndex((p) => p.role === pic.role);
    if (at >= 0) {
      list[at] = entry;
      return { pictures: list, overflow: false };
    }
  } else if (list.some((p) => p.src === entry.src)) {
    return { pictures: list, overflow: false };
  }
  if (list.length >= limit) return { pictures: list, overflow: true };
  list.push(entry);
  return { pictures: list, overflow: false };
}

/** Drop picture `index`. shifted = true when a later picture changes number. */
export function removeOmniPicture(pictures, index) {
  const list = Array.isArray(pictures) ? pictures : [];
  if (index < 0 || index >= list.length) return { pictures: list, shifted: false };
  return { pictures: list.filter((_, i) => i !== index), shifted: index < list.length - 1 };
}

export const emptyOmniState = () => ({ clip: null, element: null, pictures: [], resolution: "720p", aspect_ratio: "9:16" });

/** Same-origin template file link for the attach (name parts checked first; null when unsafe). */
export function templateFileSrc(id, name) {
  if (typeof id !== "string" || typeof name !== "string") return null;
  if (!SAFE_NAME_RE.test(id) || !SAFE_NAME_RE.test(name) || id.includes("..") || name.includes("..")) return null;
  return `/api/bof/library/templates/${encodeURIComponent(id)}/file/${encodeURIComponent(name)}`;
}

/**
 * Turn a 'Use in Studio' attach ({ target:"video", template:{ id, studio } }) into a COMPLETE Omni state.
 * It never merges with what was there: the caller replaces its pictures, clip and element with this.
 * Returns { ok, reason, notice, prompt, state }. `notice` is a plain message to show him (missing element
 * pictures); a picture that cannot be loaded makes the whole attach fail, because dropping it would
 * silently renumber the @image_N the prompt uses.
 */
export function omniStateFromTemplateAttach(detail) {
  const fail = (reason) => ({ ok: false, reason, notice: "", prompt: "", state: emptyOmniState() });
  if (!detail || typeof detail !== "object" || detail.target !== "video") return fail("other target");
  const t = detail.template;
  const studio = t && typeof t === "object" ? t.studio : null;
  if (!studio || typeof studio !== "object") return fail("no studio data");
  if (studio.model !== OMNI_MODEL_ID) return fail("not an Omni template");
  const clipSrc = typeof studio.source === "string" ? templateFileSrc(t.id, studio.source) : null;
  if (!clipSrc) return fail("no source clip");

  if (typeof studio.unusable === "string" && studio.unusable) return fail(studio.unusable);

  // The prompt counts pictures by number, so the numbers the template recorded (n) are kept; if they do not run 1..k
  // the template cannot be reopened honestly (compacting them would point @image_N at the wrong picture).
  const rawPictures = Array.isArray(studio.pictures) ? studio.pictures : [];
  const gap = pictureGapProblem(rawPictures.map((p) => (p && Number.isInteger(p.n) ? p.n : undefined)));
  if (gap) return fail(gap);
  const mixed = rawPictures.some((p) => p && Number.isInteger(p.n)) && rawPictures.some((p) => !(p && Number.isInteger(p.n)));
  if (mixed) return fail("some of its pictures have no number");
  const pictures = [];
  for (const p of rawPictures) {
    const src = p && OMNI_PICTURE_ROLES.includes(p.role) ? templateFileSrc(t.id, p.file) : null;
    if (!src) return fail("a picture in this template cannot be loaded");
    pictures.push({ role: p.role, src, name: p.role === "product" ? "Product" : p.role === "room" ? "Room" : "Picture" });
  }
  if (pictures.length > MAX_OMNI_PICTURES) return fail(`more than ${MAX_OMNI_PICTURES} pictures`);

  const el = studio.element && typeof studio.element === "object" ? studio.element : null;
  const name = el ? (ELEMENT_NAME_RE.test(el.name || "") ? el.name : elementNameFor(el.name)) : "";
  const imgs = [];
  for (const f of el && Array.isArray(el.files) ? el.files : []) {
    const src = templateFileSrc(t.id, f);
    if (src) imgs.push({ src, label: f });
    if (imgs.length >= MAX_ELEMENT_IMAGES) break;
  }
  const missing = !el || el.missing_element === true || studio.missing_element === true || !name || imgs.length === 0;
  const element = missing ? null : {
    name,
    description: typeof el.description === "string" && el.description.trim() ? el.description.trim() : defaultElementDescription(name),
    ...(typeof studio.persona === "string" && studio.persona ? { personaId: studio.persona } : {}),
    images: imgs,
  };
  return {
    ok: true,
    reason: "",
    notice: missing ? "This template has no saved picture set for her. Pick a persona in the Persona slot before you generate." : "",
    prompt: typeof studio.prompt === "string" ? studio.prompt : "",
    state: {
      clip: { src: clipSrc, seconds: null, name: studio.source, from: "template" },
      element,
      pictures,
      resolution: OMNI_RESOLUTIONS.includes(studio.resolution) ? studio.resolution : "720p",
      aspect_ratio: OMNI_ASPECT_RATIOS.includes(studio.aspect_ratio) ? studio.aspect_ratio : "9:16",
    },
  };
}

/**
 * Plain message when the prompt names a picture or persona that is not there, else null. Every @image_N must be 1..pictureCount;
 * any other @word must be the persona's element name exactly. The server runs the same rule again (lib/bof/omni.js promptSlotProblem).
 */
export function promptSlotProblem(prompt, pictureCount, elementName) {
  const seen = new Set();
  for (const m of String(prompt || "").matchAll(/(?<![A-Za-z0-9_])@([A-Za-z][A-Za-z0-9_]*)/g)) {
    const word = m[1];
    if (seen.has(word)) continue;
    seen.add(word);
    if (/^image_/.test(word) && !/^image_([1-9]\d*)$/.test(word)) {
      return `The prompt names @${word}, but pictures are written exactly @image_1, @image_2 and so on (a plain number, no leading zero). Fix the spelling.`;
    }
    const img = /^image_([1-9]\d*)$/.exec(word);
    if (img) {
      const n = Number(img[1]);
      if (n < 1 || n > pictureCount) {
        return pictureCount === 0
          ? `The prompt names @${word}, but there are no pictures. Add the picture or take the mention out.`
          : `The prompt names @${word}, but there ${pictureCount === 1 ? "is only 1 picture" : `are only ${pictureCount} pictures`} (@image_1${pictureCount > 1 ? ` to @image_${pictureCount}` : ""}).`;
      }
    } else if (word !== elementName) {
      return `The prompt names @${word}, but the persona is called @${elementName} and the pictures are @image_N. Fix or remove it.`;
    }
  }
  return null;
}

/** Change @oldName to @newName in a prompt (whole names only: @ann does not touch @anna). Returns { prompt, changed }. */
export function renamePersonaMention(prompt, oldName, newName) {
  const text = String(prompt || "");
  if (!oldName || !newName || oldName === newName || !ELEMENT_NAME_RE.test(oldName) || !ELEMENT_NAME_RE.test(newName)) return { prompt: text, changed: false };
  const re = new RegExp(`(?<![A-Za-z0-9_])@${oldName}(?![A-Za-z0-9_])`, "g");
  const next = text.replace(re, `@${newName}`);
  return { prompt: next, changed: next !== text };
}

/** Why Generate must wait while something is still uploading or being sent, or null. Pure so the rule is tested. */
export function omniBusyReason({ pictureUploading = false, clipUploading = false, sending = false, preparing = 0 } = {}) {
  if (sending) return "Sending to kie. Wait for it to answer.";
  if (preparing > 0) return "Still loading your clip, persona or pictures. Wait for it to finish.";
  if (clipUploading) return "The clip is still uploading. Wait for it to finish.";
  if (pictureUploading) return "A picture is still uploading. Wait for it to finish.";
  return null;
}

/** Null when picture numbers run 1..k in order (what @image_N in the prompt needs), else a plain reason. */
export function pictureGapProblem(numbers) {
  const list = Array.isArray(numbers) ? numbers : [];
  if (list.length === 0) return null;
  if (list.every((n) => n === undefined || n === null)) return null; // older template with no numbering: its own order
  for (let i = 0; i < list.length; i++) {
    if (list[i] !== i + 1) return `Its pictures are numbered ${list.map((n) => n ?? "?").join(", ")}, not 1 to ${list.length}, so @image_N in the prompt would point at the wrong picture.`;
  }
  return null;
}

/** Plain-English reason the Omni form cannot be sent yet, or null when it can. */
export function omniProblem(state, prompt) {
  const s = state || emptyOmniState();
  if (!s.clip) return "Add the source clip first (the video to copy).";
  const len = clipLengthProblem(s.clip.seconds);
  if (len) return len;
  if (!s.element || !ELEMENT_NAME_RE.test(s.element.name || "")) return "Pick a persona (the woman who appears in the video).";
  const n = s.element.images?.length || 0;
  if (n < 1 || n > MAX_ELEMENT_IMAGES) return `The persona needs 1 to ${MAX_ELEMENT_IMAGES} pictures.`;
  if (!String(prompt || "").trim()) return "Write a prompt.";
  if ((s.pictures || []).length > MAX_OMNI_PICTURES) return `Use at most ${MAX_OMNI_PICTURES} pictures.`;
  return promptSlotProblem(prompt, (s.pictures || []).length, s.element.name);
}

/** The generate payload (see the contract): clip, element, images_list in the exact numbered order. */
export function buildOmniParams(state, prompt, { submitId, forceResend } = {}) {
  const s = state || emptyOmniState();
  return {
    ...(submitId ? { submit_id: submitId } : {}),
    ...(forceResend === true ? { force_resend: true } : {}),
    model: OMNI_MODEL_ID,
    prompt: String(prompt || "").trim(),
    video_url: s.clip?.src || "",
    element: {
      name: s.element?.name || "",
      description: s.element?.description || "",
      images: (s.element?.images || []).map((i) => i.src),
    },
    images_list: (s.pictures || []).map((p) => p.src),
    resolution: OMNI_RESOLUTIONS.includes(s.resolution) ? s.resolution : "720p",
    aspect_ratio: OMNI_ASPECT_RATIOS.includes(s.aspect_ratio) ? s.aspect_ratio : "9:16",
  };
}

/** What the page puts on the wire for the Omni model: only these fields, never anything else. */
export function omniWirePayload(params) {
  const p = params || {};
  const out = {
    prompt: p.prompt,
    video_url: p.video_url,
    element: p.element,
    images_list: Array.isArray(p.images_list) ? p.images_list : [],
    resolution: p.resolution || "720p",
    aspect_ratio: p.aspect_ratio || "9:16",
  };
  if (p.request_id) out.request_id = p.request_id;
  if (typeof p.submit_id === "string" && p.submit_id) out.submit_id = p.submit_id;
  if (p.force_resend === true) out.force_resend = true;
  return out;
}

/**
 * A v4 UUID for the per-click submit id. crypto.randomUUID only exists on secure (https / localhost) pages, and the studio is
 * often opened over plain http, so fall back to crypto.getRandomValues (available everywhere). Never Math.random or the clock:
 * the id is what stops a repeated request paying twice, so two clicks must never share one.
 */
export function newSubmitId(c = globalThis.crypto) {
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  if (typeof c?.getRandomValues !== "function") throw new Error("This browser cannot make a safe request id.");
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
