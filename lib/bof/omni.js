// Kling 3.0 Omni "transformation" on kie: re-perform a source clip with a face-locked element.
// Body and upload method are exactly docs/tof/motion-swipe-test-2026-11-17/omni_transform.mjs in the engine repo.
//
// Order of work (nothing is paid for until the last step):
//   1. validate the payload and classify every link (no network, no disk)
//   2. prepare the clip (read or download, ffprobe, maybe one ffmpeg pass)
//   3. read or download every picture
//   4. upload the clip and the pictures to kie's free base64 upload
//   5. createTask (the only paid call)
//
// Safety: a link is either one of our own same-origin paths (matched by an exact regex and read from disk
// through the library readers, never fetched over HTTP) or an https link on an allowed host (redirect:'error',
// timeout, streaming size cap). ffprobe/ffmpeg only ever see local files, with a protocol whitelist and a forced demuxer.

import { promises as fsp, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { ProviderError } from './errors.js';
import { isAllowedUrl, sniffType } from './prompt-writer/images.js';
import { defaultFs, openRegularFile, readRegularFile, LibraryError } from './library/safeFile.js';
import { resolveTemplateFile } from './library/templates.js';
import { readPersonaRef } from './library/personas.js';
import { readRoomImage } from './library/rooms.js';

export const OMNI_ENDPOINT = 'kling-3-omni-transformation';
export const OMNI_KIE_MODEL = 'kling-3.0-omni/transformation';
export const KIE_BASE = 'https://api.kie.ai/api/v1';
export const KIE_UPLOAD = 'https://kieai.redpandaai.co/api/file-base64-upload';

export const MIN_CLIP_SECONDS = 2;
export const MAX_CLIP_SECONDS = 10;
export const MAX_CLIP_DOWNLOAD_BYTES = 60 * 1024 * 1024;
export const MAX_CLIP_UPLOAD_BYTES = 50 * 1024 * 1024; // kie's limit for a reference video
export const MAX_PICTURE_BYTES = 12 * 1024 * 1024;
export const MAX_PIXELS = 927408; // kie: reference videos at most 720p-sized
export const FETCH_TIMEOUT_MS = 30000;
export const UPLOAD_TIMEOUT_MS = 120000; // kie's free base64 upload
export const CREATE_TASK_TIMEOUT_MS = 60000; // the paid call
export const FFMPEG_TIMEOUT_MS = 60000;
export const MAX_ELEMENT_IMAGES = 4;
export const MAX_IMAGES = 6;

const NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
const RESOLUTIONS = new Set(['720p', '1080p']);
const ASPECTS = new Set(['9:16', '16:9', '1:1']);

// Our own links, exactly. No query strings, no encoded slashes, no absolute URLs.
const TEMPLATE_FILE_RE = /^\/api\/bof\/library\/templates\/(\d{4}-\d{2}-\d{2}--[a-z0-9][a-z0-9-]{0,63})\/file\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;
const PERSONA_REF_RE = /^\/api\/bof\/personas\/([a-z0-9-]{1,48})\/refs\/([a-z0-9-]{1,48})$/;
const ROOM_RE = /^\/api\/bof\/library\/rooms\/([a-z0-9-]{1,48})\/image$/;
const CLIP_RE = /^\/api\/bof\/clips\/([0-9a-f]{32})\.mp4$/;

const bad = (msg) => new ProviderError(msg, 400);

/** { type, ... } for one link, or null when it is neither ours nor an https link on an allowed host. */
export function classifyUrl(u, env = process.env) {
  if (typeof u !== 'string' || !u || u.length > 2048) return null;
  if (u.startsWith('/')) {
    let m;
    if ((m = TEMPLATE_FILE_RE.exec(u))) return { type: 'template-file', id: m[1], name: m[2] };
    if ((m = PERSONA_REF_RE.exec(u))) return { type: 'persona-ref', id: m[1], ref: m[2] };
    if ((m = ROOM_RE.exec(u))) return { type: 'room', id: m[1] };
    if ((m = CLIP_RE.exec(u))) return { type: 'clip', id: m[1] };
    return null;
  }
  return isAllowedUrl(u, env) ? { type: 'remote', url: u } : null;
}

/**
 * Plain message when the prompt names something that does not exist, else null. Every @image_N must be 1..pictureCount
 * and any other @word must be the persona's element name exactly (kie reads @name literally). Same rule as the page
 * (packages/studio/src/libraryAttach.js promptSlotProblem), checked again here because the server is what spends the money.
 */
export function promptSlotProblem(prompt, pictureCount, elementName) {
  const seen = new Set();
  for (const m of String(prompt || '').matchAll(/(?<![A-Za-z0-9_])@([A-Za-z][A-Za-z0-9_]*)/g)) {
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
          : `The prompt names @${word}, but there ${pictureCount === 1 ? 'is only 1 picture' : `are only ${pictureCount} pictures`} (@image_1${pictureCount > 1 ? ` to @image_${pictureCount}` : ''}).`;
      }
    } else if (word !== elementName) {
      return `The prompt names @${word}, but the persona is called @${elementName} and the pictures are @image_N. Fix or remove it.`;
    }
  }
  return null;
}

const SUBMIT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const describe = (what) => `${what} is not a picture or clip this studio can read. Use one of the library pictures or attach it again.`;

/**
 * The checked, normalised request. Throws ProviderError 400 before any network or disk work.
 * Accepted fields: prompt, video_url (or videos_list[0] / video_files[0]), element{name, description, images[1-4]},
 * images_list[0-6] (order kept: it is the @image_N numbering), resolution (720p|1080p), aspect_ratio (9:16 unless 16:9 or 1:1).
 */
export function parseOmniPayload(p, env = process.env) {
  if (!p || typeof p !== 'object') throw bad('The request is empty.');
  const prompt = typeof p.prompt === 'string' ? p.prompt.trim() : '';
  if (!prompt) throw bad('A prompt is required.');
  if (prompt.length > 8000) throw bad('The prompt is too long (8000 characters at most).');

  const clipRaw = [p.video_url, Array.isArray(p.videos_list) ? p.videos_list[0] : undefined, Array.isArray(p.video_files) ? p.video_files[0] : undefined]
    .find((v) => typeof v === 'string' && v);
  if (!clipRaw) throw bad('This model needs a source clip (video_url).');
  const clip = classifyUrl(clipRaw, env);
  if (!clip || clip.type === 'room' || clip.type === 'persona-ref') throw bad(describe('The source clip'));
  if (clip.type === 'template-file' && !/\.mp4$/i.test(clip.name)) throw bad('The source clip must be an mp4 file.');

  const e = p.element;
  if (!e || typeof e !== 'object') throw bad('This model needs a persona element (name and 1-4 pictures).');
  const name = typeof e.name === 'string' ? e.name.trim().toLowerCase() : '';
  if (!NAME_RE.test(name)) throw bad('The element name must be lowercase letters, digits or underscores, starting with a letter (24 characters at most).');
  const description = (typeof e.description === 'string' && e.description.trim() ? e.description.trim() : `${name}, the woman in these reference pictures`).slice(0, 800);
  const elementRaw = Array.isArray(e.images) ? e.images : [];
  if (elementRaw.length < 1 || elementRaw.length > MAX_ELEMENT_IMAGES) throw bad(`The persona needs 1-${MAX_ELEMENT_IMAGES} pictures; this has ${elementRaw.length}.`);

  const imagesRaw = Array.isArray(p.images_list) ? p.images_list : [];
  if (imagesRaw.length > MAX_IMAGES) throw bad(`At most ${MAX_IMAGES} extra pictures; this has ${imagesRaw.length}.`);

  const pic = (raw, label) => {
    const c = classifyUrl(raw, env);
    if (!c || c.type === 'clip') throw bad(describe(label));
    if (c.type === 'template-file' && !/\.(jpe?g|png|webp)$/i.test(c.name)) throw bad(`${label} must be a picture.`);
    return c;
  };
  const elementImages = elementRaw.map((u, i) => pic(u, `Persona picture ${i + 1}`));
  const images = imagesRaw.map((u, i) => pic(u, `Picture ${i + 1}`));

  const slotProblem = promptSlotProblem(prompt, images.length, name);
  if (slotProblem) throw bad(slotProblem);
  const submitRaw = typeof p.submit_id === 'string' ? p.submit_id.trim().toLowerCase() : '';
  if (p.submit_id !== undefined && p.submit_id !== null && p.submit_id !== '' && !SUBMIT_ID_RE.test(submitRaw)) throw bad('The request id is not valid.');

  const res = typeof p.resolution === 'string' ? p.resolution.trim().toLowerCase() : '720p';
  if (!RESOLUTIONS.has(res)) throw bad('Resolution must be 720p or 1080p.');
  const aspect = typeof p.aspect_ratio === 'string' && ASPECTS.has(p.aspect_ratio.trim()) ? p.aspect_ratio.trim() : '9:16';
  return {
    prompt, clip, element: { name, description, images: elementImages }, images, resolution: res, aspect_ratio: aspect,
    submit_id: submitRaw || null, force_resend: p.force_resend === true,
  };
}

/** Same request, same fingerprint: what is being asked for, not who asked (no submit_id, no force_resend). */
export function omniFingerprint(spec) {
  const key = JSON.stringify([spec.prompt, spec.clip, spec.element, spec.images, spec.resolution, spec.aspect_ratio]);
  return crypto.createHash('sha256').update(key).digest('hex');
}

/** True for the error submitOmni throws when createTask may or may not have started a (paid) render. */
export const UNCERTAIN_MESSAGE = 'kie may have started this video — check before sending again.';

// ---------- running ffprobe / ffmpeg: one at a time, with a timeout ----------

let queueTail = Promise.resolve();
/** Run fn after every earlier queued job has finished (a failure never blocks the queue). */
export function oneAtATime(fn) {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(() => {}, () => {});
  return run;
}

export function runCommand(cmd, args, { timeoutMs = FFMPEG_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { reject(err); return; }
    let out = '';
    let errText = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new ProviderError('The clip took too long to check. Try a shorter clip.', 422)); }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < 2_000_000) out += d; });
    child.stderr.on('data', (d) => { if (errText.length < 20_000) errText += d; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, stderr: errText }); });
  });
}

export const FF_INPUT = ['-protocol_whitelist', 'file', '-f', 'mov']; // local files only, mp4/mov demuxer only

export function probeArgs(file) {
  return ['-v', 'error', ...FF_INPUT, '-print_format', 'json', '-show_format', '-show_streams', '-i', file];
}

export function transcodeArgs(input, output, info) {
  const portrait = info.height >= info.width;
  const [bw, bh] = portrait ? [720, 1280] : [1280, 720];
  const filters = [`scale=${bw}:${bh}:force_original_aspect_ratio=decrease:force_divisible_by=2`];
  if (!(info.fps >= 24 && info.fps <= 60)) filters.push(`fps=${info.fps > 60 ? 60 : 30}`);
  return ['-nostdin', '-v', 'error', '-y', ...FF_INPUT, '-i', input, '-an', '-vf', filters.join(','),
    '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4', output];
}

function parseRate(r) {
  const m = /^(\d+)\/(\d+)$/.exec(String(r || ''));
  if (!m || Number(m[2]) === 0) return 0;
  return Number(m[1]) / Number(m[2]);
}

/** { seconds, width, height, fps, codec, qt, hasVideo } from ffprobe's JSON. */
export function readProbe(json) {
  const v = (json?.streams || []).find((s) => s.codec_type === 'video');
  if (!v) return { hasVideo: false };
  let width = Number(v.width) || 0;
  let height = Number(v.height) || 0;
  const rot = (v.side_data_list || []).map((d) => Number(d.rotation)).find((r) => Number.isFinite(r)) ?? Number(v.tags?.rotate);
  if (Math.abs(rot) === 90 || Math.abs(rot) === 270) [width, height] = [height, width];
  const seconds = Number(json?.format?.duration) || Number(v.duration) || 0;
  const fps = parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate);
  const brand = String(json?.format?.tags?.major_brand || '').trim().toLowerCase();
  return { hasVideo: true, seconds, width, height, fps, codec: String(v.codec_name || ''), qt: brand === 'qt', size: Number(json?.format?.size) || 0 };
}

export async function probeClip(file, deps = {}) {
  const run = deps.run || runCommand;
  const r = await oneAtATime(() => run('ffprobe', probeArgs(file), { timeoutMs: FFMPEG_TIMEOUT_MS }));
  if (r.code !== 0) throw new ProviderError('That file is not a video this studio can read (use mp4 or mov).', 422);
  let json;
  try { json = JSON.parse(r.stdout); } catch { throw new ProviderError('That file is not a video this studio can read (use mp4 or mov).', 422); }
  const info = readProbe(json);
  if (!info.hasVideo) throw new ProviderError('That file has no video picture in it.', 422);
  return info;
}

export function checkClipLength(info) {
  if (info.seconds < MIN_CLIP_SECONDS - 0.05 || info.seconds > MAX_CLIP_SECONDS + 0.05) {
    throw new ProviderError(`Clip must be ${MIN_CLIP_SECONDS}-${MAX_CLIP_SECONDS} seconds; this one is ${info.seconds.toFixed(1)} s`, 422);
  }
}

export function needsTranscode(info) {
  return info.width * info.height > MAX_PIXELS || !(info.fps >= 24 && info.fps <= 60) || info.codec !== 'h264' || info.qt;
}

// ---------- reading links ----------

async function readCapped(res, limit) {
  const len = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(len) && len > limit) return null;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) { try { await reader.cancel(); } catch {} return null; }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > limit ? null : buf;
}

async function fetchRemote(url, limit, doFetch, label) {
  let res;
  try { res = await doFetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }); } catch { throw bad(`${label} could not be fetched.`); }
  if (!res || !res.ok) throw bad(`${label} could not be fetched.`);
  let buf;
  try { buf = await readCapped(res, limit); } catch { throw bad(`${label} could not be fetched.`); }
  if (!buf) throw bad(`${label} is too big.`);
  return { buf, type: String(res.headers?.get?.('content-type') || '').toLowerCase() };
}

function libErr(err, label) {
  if (err instanceof ProviderError) return err;
  if (err instanceof LibraryError) return new ProviderError(`${label}: ${err.message}`, err.status === 404 ? 400 : err.status);
  if (err?.code === 'too_big') return bad(`${label} is too big.`);
  return bad(`${label} could not be read.`);
}

/** { buffer, mime } for one picture link. */
export async function loadPicture(c, label, deps = {}) {
  const env = deps.env || process.env;
  const fs = deps.fs || defaultFs;
  const doFetch = deps.fetch || ((...a) => globalThis.fetch(...a));
  try {
    let buffer;
    if (c.type === 'template-file') {
      const { file, root } = await resolveTemplateFile(c.id, c.name, { env, fs, maxBytes: MAX_PICTURE_BYTES });
      buffer = await readRegularFile(fs, file, MAX_PICTURE_BYTES, root);
    } else if (c.type === 'persona-ref') {
      buffer = (await readPersonaRef(c.id, c.ref, { env, fs })).buffer;
    } else if (c.type === 'room') {
      buffer = (await readRoomImage(c.id, { env, fs })).buffer;
    } else if (c.type === 'remote') {
      buffer = (await fetchRemote(c.url, MAX_PICTURE_BYTES, doFetch, label)).buf;
    } else {
      throw bad(`${label} is not a picture.`);
    }
    const mime = sniffType(buffer);
    if (!mime) throw bad(`${label} is not a JPEG, PNG or WebP picture.`);
    return { buffer, mime };
  } catch (err) {
    throw libErr(err, label);
  }
}

/** Where uploaded clips live: <mediaDir>/clips/<id>.mp4. */
export const clipsDir = (mediaDir) => path.join(mediaDir, 'clips');

/**
 * Get the clip into a prepared mp4 the way kie accepts it. Returns { buffer, seconds, transcoded }.
 * tmp is a private folder owned by the caller (removed by the caller).
 */
export async function prepareClip(c, tmp, deps = {}) {
  const env = deps.env || process.env;
  const fs = deps.fs || defaultFs;
  const doFetch = deps.fetch || ((...a) => globalThis.fetch(...a));
  const run = deps.run || runCommand;
  let file;
  try {
    if (c.type === 'template-file') {
      file = (await resolveTemplateFile(c.id, c.name, { env, fs, maxBytes: MAX_CLIP_DOWNLOAD_BYTES })).file;
    } else if (c.type === 'clip') {
      const root = path.resolve(deps.mediaDir);
      file = path.join(clipsDir(root), `${c.id}.mp4`);
      const opened = await openRegularFile(fs, root, file, MAX_CLIP_DOWNLOAD_BYTES);
      try { await opened.handle.close(); } catch {}
    } else if (c.type === 'remote') {
      const { buf } = await fetchRemote(c.url, MAX_CLIP_DOWNLOAD_BYTES, doFetch, 'The source clip');
      file = path.join(tmp, 'in.mp4');
      await fs.writeFile(file, buf);
    } else {
      throw bad('The source clip must be a video.');
    }
  } catch (err) {
    throw libErr(err, 'The source clip');
  }

  const info = await probeClip(file, { run });
  checkClipLength(info);
  if (!needsTranscode(info)) {
    let buffer;
    try { buffer = await readRegularFile(fs, file, MAX_CLIP_UPLOAD_BYTES); } catch (err) {
      if (err?.code === 'too_big') throw new ProviderError('The clip is over 50 MB; use a shorter or smaller one.', 422);
      throw libErr(err, 'The source clip');
    }
    return { buffer, seconds: info.seconds, transcoded: false };
  }
  const out = path.join(tmp, 'out.mp4');
  const r = await oneAtATime(() => run('nice', ['-n', '15', 'ffmpeg', ...transcodeArgs(file, out, info)], { timeoutMs: FFMPEG_TIMEOUT_MS }));
  if (r.code !== 0) throw new ProviderError('The clip could not be converted to 720p. Try another file.', 422);
  let buffer;
  try { buffer = await readRegularFile(fs, out, MAX_CLIP_UPLOAD_BYTES); } catch { throw new ProviderError('The converted clip is over 50 MB; use a shorter one.', 422); }
  return { buffer, seconds: info.seconds, transcoded: true };
}

// ---------- kie ----------

const extFor = (mime) => (mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : mime === 'video/mp4' ? 'mp4' : 'jpg');

/** kie's free base64 upload; returns the https link kie can read. Unique path and name per upload. */
export async function kieUpload(buffer, mime, label, { key, fetch: doFetch }) {
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  let res;
  let j = {};
  try {
    res = await doFetch(KIE_UPLOAD, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      body: JSON.stringify({ base64Data: `data:${mime};base64,${buffer.toString('base64')}`, uploadPath: `omni-${id}`, fileName: `studio-${id}.${extFor(mime)}` }),
    });
    j = await res.json();
  } catch {
    throw new ProviderError(`Could not upload ${label} to kie.`);
  }
  const u = j?.data && (j.data.downloadUrl || j.data.fileUrl);
  if (!u) throw new ProviderError(`kie did not accept ${label} (${j?.msg || res?.status || 'no link'}).`);
  return u;
}

function uncertainError() {
  const e = new ProviderError(UNCERTAIN_MESSAGE, 502);
  e.code = 'uncertain';
  e.uncertain = true;
  return e;
}

/** The exact createTask body (omni_transform.mjs), from links kie can already read. */
export function buildKieBody(spec, { videoUrl, imageUrls, elementUrls }) {
  const input = {
    prompt: spec.prompt,
    video_urls: [videoUrl],
    resolution: spec.resolution,
    aspect_ratio: spec.aspect_ratio,
    audio: false,
    elements: [{ name: spec.element.name, description: spec.element.description, element_input_urls: elementUrls }],
  };
  if (imageUrls.length) input.image_urls = imageUrls;
  return { model: OMNI_KIE_MODEL, input };
}

/**
 * The whole submit: returns the kie taskId. Nothing is created at kie unless every check, read and upload worked.
 * deps: { key, fetch, env, fs, run, mediaDir, tmpRoot }
 */
export async function submitOmni(payload, deps = {}) {
  const env = deps.env || process.env;
  const doFetch = deps.fetch || ((...a) => globalThis.fetch(...a));
  const spec = parseOmniPayload(payload, env);
  if (!deps.key) throw new ProviderError('KIE_API_KEY is not set on the server', 500);
  if (!deps.mediaDir) throw new ProviderError('The media folder is not set', 500);

  const tmp = await fsp.mkdtemp(path.join(deps.tmpRoot || os.tmpdir(), 'bof-omni-'));
  try {
    const clip = await prepareClip(spec.clip, tmp, { ...deps, env, fetch: doFetch });
    const elementPics = [];
    for (let i = 0; i < spec.element.images.length; i++) elementPics.push(await loadPicture(spec.element.images[i], `Persona picture ${i + 1}`, { ...deps, env, fetch: doFetch }));
    const pics = [];
    for (let i = 0; i < spec.images.length; i++) pics.push(await loadPicture(spec.images[i], `Picture ${i + 1}`, { ...deps, env, fetch: doFetch }));

    const up = { key: deps.key, fetch: doFetch };
    const videoUrl = await kieUpload(clip.buffer, 'video/mp4', 'the source clip', up);
    const imageUrls = [];
    for (let i = 0; i < pics.length; i++) imageUrls.push(await kieUpload(pics[i].buffer, pics[i].mime, `picture ${i + 1}`, up));
    const elementUrls = [];
    for (let i = 0; i < elementPics.length; i++) elementUrls.push(await kieUpload(elementPics[i].buffer, elementPics[i].mime, `persona picture ${i + 1}`, up));

    const body = buildKieBody(spec, { videoUrl, imageUrls, elementUrls });
    let r;
    try {
      r = await doFetch(`${KIE_BASE}/jobs/createTask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deps.key}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(CREATE_TASK_TIMEOUT_MS),
        body: JSON.stringify(body),
      });
    } catch {
      // The request was sent (or may have been) and no answer came back: kie may be making the video.
      throw uncertainError();
    }
    const j = await r.json().catch(() => null);
    const taskId = j?.data?.taskId;
    if (r.ok && j?.code === 200 && taskId) return taskId;
    const code = Number(j?.code);
    const refused = (r.status >= 400 && r.status < 500) || (code >= 400 && code < 500);
    if (!refused) throw uncertainError(); // 5xx, an unreadable answer or no task id: it may still have started
    throw new ProviderError(`kie refused: ${j?.msg || j?.message || r.status}`);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------- paid-job records ----------
// MEDIA_DIR/jobs/<bof-uuid>.json. For an Omni render the record is written BEFORE the paid call (state 'pending'),
// so a second click, a retry or a restart can never pay twice, then moves to 'submitted' (task id known),
// 'uncertain' (createTask may have started a render), or 'failed'. The file name is the request id.

export const jobsDir = (mediaDir) => path.join(mediaDir, 'jobs');
const REQUEST_ID_RE = /^bof-[0-9a-f-]{36}$/;
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

/** Write the kie task id to disk the moment it exists, so a restart never loses a paid render. */
export async function persistJob(mediaDir, requestId, record, fs = defaultFs) {
  if (!REQUEST_ID_RE.test(requestId)) return false;
  try {
    await fs.mkdir(jobsDir(mediaDir), { recursive: true });
    const file = path.join(jobsDir(mediaDir), `${requestId}.json`);
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    await fs.writeFile(tmp, JSON.stringify(record));
    await fs.rename(tmp, file);
    return true;
  } catch {
    console.warn('[omni] could not write the job record');
    return false;
  }
}

/** The record whatever its state, or null. */
export async function readJob(mediaDir, requestId, fs = defaultFs) {
  if (!REQUEST_ID_RE.test(requestId)) return null;
  try {
    const j = JSON.parse(await fs.readFile(path.join(jobsDir(mediaDir), `${requestId}.json`), 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

/** The record only when it has a task id (a render that exists at kie). */
export async function loadJob(mediaDir, requestId, fs = defaultFs) {
  const j = await readJob(mediaDir, requestId, fs);
  return j && typeof j.taskId === 'string' && j.taskId ? j : null;
}

export async function removeJob(mediaDir, requestId, fs = defaultFs) {
  if (!REQUEST_ID_RE.test(requestId)) return;
  try { await fs.rm(path.join(jobsDir(mediaDir), `${requestId}.json`), { force: true }); } catch {}
}

/**
 * Create the record only if none exists (hard link of a temp file fails when the name is taken, so two callers can never
 * both win). Returns { created: true } or { created: false, existing }. Throws ProviderError 500 when it cannot be written:
 * the caller must then NOT go on to spend.
 */
export async function createJobRecord(mediaDir, requestId, record, fs = defaultFs) {
  if (!REQUEST_ID_RE.test(requestId)) throw new ProviderError('The request id is not valid.', 400);
  const dir = jobsDir(mediaDir);
  const file = path.join(dir, `${requestId}.json`);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(record));
    try {
      await fs.link(tmp, file);
    } catch (e) {
      if (e?.code === 'EEXIST') return { created: false, existing: (await readJob(mediaDir, requestId, fs)) || { state: 'pending' } };
      throw e;
    }
    return { created: true };
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    console.warn('[omni] could not write the job record');
    throw new ProviderError('The server could not write down this job, so nothing was sent to kie. Try again in a moment.', 500);
  } finally {
    try { await fs.rm(tmp, { force: true }); } catch {}
  }
}

/** Merge fields into an existing record (atomic replace). Returns false if it could not be written. */
export async function updateJob(mediaDir, requestId, patch, fs = defaultFs) {
  const cur = (await readJob(mediaDir, requestId, fs)) || {};
  return persistJob(mediaDir, requestId, { ...cur, ...patch }, fs);
}

/** [{ id, ...record }] for every readable record in MEDIA_DIR/jobs. */
export async function listJobs(mediaDir, fs = defaultFs) {
  let names;
  try { names = await fs.readdir(jobsDir(mediaDir)); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = /^(bof-[0-9a-f-]{36})\.json$/.exec(n);
    if (!m) continue;
    const rec = await readJob(mediaDir, m[1], fs);
    if (rec) out.push({ id: m[1], ...rec });
  }
  return out;
}

let cachedBootId;
/** An id that changes at every reboot, so a pid recorded before a reboot is never mistaken for a live process. Null if unknown. */
export function currentBootId() {
  if (cachedBootId !== undefined) return cachedBootId;
  let id = null;
  try { id = readBootId(); } catch {}
  cachedBootId = id;
  return id;
}
function readBootId() {
  try {
    const t = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (t) return t;
  } catch {}
  if (process.platform === 'darwin') {
    const t = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 2000 }).trim();
    if (t) return t;
  }
  return null;
}

/** The owner fields a pending record carries: this process and this boot. */
export const ownerStamp = () => ({ pid: process.pid, bootId: currentBootId() });

/** true / false when the record's owning process is known alive / gone; null when the record carries no owner (older record). */
export function ownerAlive(rec, { isPidAlive = defaultPidAlive, bootId = currentBootId() } = {}) {
  if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 0) return null;
  if (rec.bootId && bootId && rec.bootId !== bootId) return false;
  return isPidAlive(rec.pid);
}
function defaultPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

export const OWNER_GONE_MESSAGE = 'The server stopped while this video was being sent, so it may or may not have reached kie. Check your kie dashboard before sending it again.';

/**
 * An unfinished record with the same fingerprint, or null. A record that is still `pending`/`uploading` blocks for as long as its
 * owning process is alive, however long the upload takes (never aged out); one whose owner is gone becomes `uncertain` (kie may
 * be making it) and is returned as such, never silently reused. Other unfinished records block for the last 10 minutes.
 */
export async function findRecentDuplicate(mediaDir, fingerprint, { now = Date.now(), windowMs = DUPLICATE_WINDOW_MS, fs = defaultFs, isPidAlive, bootId } = {}) {
  for (let rec of await listJobs(mediaDir, fs)) {
    if (rec.fingerprint !== fingerprint) continue;
    if (!['pending', 'uploading', 'submitted', 'uncertain'].includes(rec.state || 'submitted')) continue;
    if (rec.state === 'pending' || rec.state === 'uploading') {
      const alive = ownerAlive(rec, { ...(isPidAlive ? { isPidAlive } : {}), ...(bootId !== undefined ? { bootId } : {}) });
      if (alive === true) return rec;
      if (alive === false) {
        const patch = { state: 'uncertain', error: OWNER_GONE_MESSAGE };
        await updateJob(mediaDir, rec.id, patch, fs);
        return { ...rec, ...patch };
      }
      // an older record with no owner stamp: fall back to the time window
    }
    const at = Date.parse(rec.createdAt);
    if (Number.isFinite(at) && now - at <= windowMs) return rec;
  }
  return null;
}
