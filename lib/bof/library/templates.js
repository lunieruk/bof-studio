// Library templates: how a night-shift video was built. templates/index.json lists them;
// templates/<date>/<persona>-<slot>/template.json holds one, next to its poster, preview and input pictures.
// Ids look like <date>--<persona>-<slot>. File names are served only if template.json lists them.

import {
  FILE_NAME_RE, FILE_TYPES, LibraryError, defaultFs, libraryRoot, openRegularFile, readJsonFile, resolveInside, streamFileResponse, typeForName,
} from './safeFile.js';

export const MAX_TEMPLATE_FILE_BYTES = 80 * 1024 * 1024;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REST_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ROLES = new Set(['poster', 'preview', 'product', 'room', 'check', 'ref', 'source']);
const TOP_KEYS = ['date', 'persona', 'slot', 'vid', 'product', 'kind', 'blocks', 'element', 'resolution', 'credits', 'klass', 'why', 'check'];
const PICTURE_ROLES = new Set(['product', 'room', 'image']);
const ELEMENT_NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;

function need(env) {
  const root = libraryRoot(env);
  if (!root) throw new LibraryError('library_off', 'The library is not set up on this server.', 404);
  return root;
}

const str = (v, n = 400) => (typeof v === 'string' ? v.slice(0, n) : '');

function listEntry(e) {
  return {
    id: str(e.id, 100), date: str(e.date, 10), persona: str(e.persona, 48), slot: str(e.slot, 48), vid: str(e.vid, 48),
    product: str(e.product, 200), kind: str(e.kind, 48), poster: e.poster === true, klass: str(e.klass, 48),
    why: str(e.why, 400), credits: typeof e.credits === 'number' && Number.isFinite(e.credits) ? e.credits : null,
  };
}

async function readIndex({ env, fs }) {
  const root = need(env);
  const j = await readJsonFile(fs, resolveInside(root, 'templates', 'index.json'), 8 * 1024 * 1024, root);
  const arr = Array.isArray(j) ? j : Array.isArray(j?.templates) ? j.templates : [];
  return arr
    .filter((e) => e && typeof e === 'object' && typeof e.id === 'string' && parseTemplateId(e.id))
    .map(listEntry);
}

/** { date, rest } from "<date>--<rest>", or null. */
export function parseTemplateId(id) {
  if (typeof id !== 'string') return null;
  const i = id.indexOf('--');
  if (i < 0) return null;
  const date = id.slice(0, i);
  const rest = id.slice(i + 2);
  return DATE_RE.test(date) && REST_RE.test(rest) ? { date, rest } : null;
}

/** { dates:[newest first], templates:[...] } filtered by optional date and persona. */
export async function listTemplates({ date, persona, env = process.env, fs = defaultFs } = {}) {
  if (!libraryRoot(env)) return { dates: [], templates: [] };
  const all = await readIndex({ env, fs });
  const dates = [...new Set(all.map((t) => t.date))].filter(Boolean).sort().reverse();
  let templates = all;
  if (date) templates = templates.filter((t) => t.date === date);
  if (persona) templates = templates.filter((t) => t.persona === persona);
  templates = [...templates].sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? 1 : -1));
  return { dates, templates };
}

const fileName = (v) => (typeof v === 'string' && FILE_NAME_RE.test(v) && !v.includes('..') ? v : null);

/**
 * template.studio keeps only known fields of known types: never an absolute path, link or task id.
 * Shape: { target, model, prompt, persona, element:{name, description, files, missing_element}, pictures:[{role, file, n}],
 * source, resolution, aspect_ratio, missing_element, unusable }.
 */
export function cleanStudio(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return undefined;
  const out = {};
  out.target = s.target === 'image' ? 'image' : 'video';
  if (typeof s.model === 'string' && /^[a-z0-9._-]{1,64}$/.test(s.model)) out.model = s.model;
  if (typeof s.prompt === 'string') out.prompt = s.prompt.slice(0, 12000);
  if (typeof s.persona === 'string' && /^[a-z0-9-]{1,48}$/.test(s.persona)) out.persona = s.persona;
  if (s.element && typeof s.element === 'object') {
    const e = s.element;
    out.element = {
      name: typeof e.name === 'string' && ELEMENT_NAME_RE.test(e.name) ? e.name : '',
      description: str(e.description, 800),
      files: (Array.isArray(e.files) ? e.files : []).map(fileName).filter(Boolean).slice(0, 4),
    };
    if (e.missing_element === true) out.element.missing_element = true;
  }
  if (Array.isArray(s.pictures)) {
    out.pictures = s.pictures
      .filter((p) => p && typeof p === 'object' && fileName(p.file))
      .map((p) => {
        const o = { role: PICTURE_ROLES.has(p.role) ? p.role : 'image', file: p.file };
        if (Number.isInteger(p.n) && p.n >= 1 && p.n <= 20) o.n = p.n;
        return o;
      })
      .slice(0, 12);
  }
  if (s.source === null) out.source = null;
  else if (fileName(s.source)) out.source = s.source;
  if (typeof s.resolution === 'string' && /^(720p|1080p)$/.test(s.resolution)) out.resolution = s.resolution;
  if (typeof s.aspect_ratio === 'string' && /^(9:16|16:9|1:1)$/.test(s.aspect_ratio)) out.aspect_ratio = s.aspect_ratio;
  if (s.missing_element === true) out.missing_element = true;
  if (typeof s.unusable === 'string' && s.unusable.trim()) out.unusable = s.unusable.trim().slice(0, 300);
  return out;
}

async function loadTemplate(id, { env, fs }) {
  const root = need(env);
  const p = parseTemplateId(id);
  if (!p) return null;
  if (!(await readIndex({ env, fs })).some((t) => t.id === id)) return null;
  const file = resolveInside(root, 'templates', p.date, p.rest, 'template.json');
  if (!file) return null;
  const j = await readJsonFile(fs, file, undefined, root);
  if (!j || typeof j !== 'object') return null;
  const out = {};
  for (const k of TOP_KEYS) if (j[k] !== undefined) out[k] = j[k];
  out.id = id;
  const studio = cleanStudio(j.studio);
  if (studio) out.studio = studio;
  out.files = (Array.isArray(j.files) ? j.files : [])
    .filter((f) => f && typeof f.name === 'string' && FILE_NAME_RE.test(f.name) && !f.name.includes('..') && typeFor(f.name))
    .map((f) => ({ name: f.name, role: ROLES.has(f.role) ? f.role : 'ref' }))
    .slice(0, 60);
  return { template: out, dir: [root, 'templates', p.date, p.rest] };
}

const typeFor = (name) => typeForName(name, FILE_TYPES);

/** The template.json (whitelisted top-level fields plus id and files). Throws LibraryError 404. */
export async function getTemplate(id, { env = process.env, fs = defaultFs } = {}) {
  const t = await loadTemplate(id, { env, fs });
  if (!t) throw new LibraryError('not_found', 'No such template.', 404);
  return t.template;
}

/**
 * { file, root, size } for one listed file of a template: the path on disk after the same checks as a read
 * (listed in template.json, inside the library, no symlinks, a regular file under maxBytes). Throws LibraryError 404/422.
 */
export async function resolveTemplateFile(id, name, { env = process.env, fs = defaultFs, maxBytes = MAX_TEMPLATE_FILE_BYTES } = {}) {
  const notFound = () => new LibraryError('not_found', 'No such file.', 404);
  const t = await loadTemplate(id, { env, fs });
  if (!t || typeof name !== 'string' || !t.template.files.some((f) => f.name === name)) throw notFound();
  const file = resolveInside(...t.dir, name);
  if (!file) throw notFound();
  const root = need(env);
  let opened;
  try { opened = await openRegularFile(fs, root, file, maxBytes); } catch (err) {
    if (err?.code === 'too_big') throw new LibraryError('too_big', 'That file is too big.', 422);
    throw notFound();
  }
  try { await opened.handle.close(); } catch {}
  return { file, root, size: opened.size };
}

/** { status, headers, body } for one listed file of a template; body is a stream of just the requested bytes; mp4 honours Range. */
export async function readTemplateFile(id, name, { range, env = process.env, fs = defaultFs } = {}) {
  const notFound = () => new LibraryError('not_found', 'No such file.', 404);
  const t = await loadTemplate(id, { env, fs });
  if (!t || typeof name !== 'string' || !t.template.files.some((f) => f.name === name)) throw notFound();
  const file = resolveInside(...t.dir, name);
  if (!file) throw notFound();
  const root = need(env);
  let opened;
  try { opened = await openRegularFile(fs, root, file, MAX_TEMPLATE_FILE_BYTES); } catch { throw notFound(); }
  const type = typeFor(name);
  const isVideo = type === 'video/mp4';
  return streamFileResponse(opened.handle, opened.size, type, isVideo ? range : null, {
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  });
}
