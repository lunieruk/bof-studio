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
