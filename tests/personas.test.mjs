import test from 'node:test';
import assert from 'node:assert/strict';
import { listPersonas, readPersonaFace, MAX_FACE_BYTES, MAX_JSON_BYTES } from '../lib/bof/personas.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const DIR = '/srv/personas';
const env = { BOF_PERSONAS_DIR: DIR };

// fake fs: files = { '<abs path>': Buffer|string }; links = set of paths that are symlinks
function fakeFs(files, links = new Set()) {
  const get = (p) => {
    if (!(p in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return files[p];
  };
  return {
    readFile: async (p, enc) => {
      const v = get(p);
      return enc ? String(v) : Buffer.from(v);
    },
    lstat: async (p) => {
      const v = get(p);
      return { isFile: () => !links.has(p), size: Buffer.from(v).length };
    },
    open: async (p) => {
      if (links.has(p)) throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' }); // O_NOFOLLOW
      const data = Buffer.from(get(p));
      return {
        stat: async () => ({ isFile: () => true, size: data.length }),
        read: async (buf, off, len, pos) => {
          const n = Math.min(len, Math.max(0, data.length - pos));
          data.copy(buf, off, pos, pos + n);
          return { bytesRead: n };
        },
        close: async () => {},
      };
    },
  };
}
const list = (arr) => JSON.stringify(arr);
const good = () => fakeFs({
  [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Ann', face: 'ann.jpg' }]),
  [`${DIR}/ann.jpg`]: JPEG,
});

test('listPersonas: valid entries are listed without the face file name', async () => {
  assert.deepEqual(await listPersonas({ env, fs: good() }), [{ id: 'ann', name: 'Ann', status: 'active', refCount: 1 }]);
});

test('listPersonas: unset env, missing dir or broken json is an empty list, never a throw', async () => {
  assert.deepEqual(await listPersonas({ env: {}, fs: good() }), []);
  assert.deepEqual(await listPersonas({ env, fs: fakeFs({}) }), []);
  assert.deepEqual(await listPersonas({ env, fs: fakeFs({ [`${DIR}/personas.json`]: '{nope' }) }), []);
  assert.deepEqual(await listPersonas({ env, fs: fakeFs({ [`${DIR}/personas.json`]: '{"a":1}' }) }), []);
});

test('listPersonas: bad ids, traversal faces and duplicates are dropped', async () => {
  const fs = fakeFs({
    [`${DIR}/personas.json`]: list([
      { id: 'Bad_ID', name: 'x', face: 'a.jpg' },
      { id: 'up', name: 'x', face: '../a.jpg' },
      { id: 'sl', name: 'x', face: 'sub/a.jpg' },
      { id: 'bs', name: 'x', face: 'sub\\a.jpg' },
      { id: 'ok', name: 'Ok', face: 'ok.png' },
      { id: 'ok', name: 'Dup', face: 'dup.png' },
      { id: 'noname', face: 'a.jpg' },
    ]),
  });
  assert.deepEqual(await listPersonas({ env, fs }), [{ id: 'ok', name: 'Ok', status: 'active', refCount: 1 }]);
});

test('readPersonaFace: returns the bytes and the type sniffed from them', async () => {
  const r = await readPersonaFace('ann', { env, fs: good() });
  assert.equal(r.mediaType, 'image/jpeg');
  assert.ok(r.buffer.equals(JPEG));
});

test('readPersonaFace: unknown or malformed id is 404; traversal in the id never reaches the disk', async () => {
  for (const id of ['nobody', '../ann', 'ann/../ann', 'ANN', '', 'a'.repeat(33), null, undefined, 5]) {
    await assert.rejects(readPersonaFace(id, { env, fs: good() }), (e) => e.status === 404, String(id));
  }
});

test('readPersonaFace: a face path that tries to leave the directory is refused', async () => {
  const fs = fakeFs({
    [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Ann', face: '../secret.jpg' }]),
    '/srv/secret.jpg': JPEG,
  });
  await assert.rejects(readPersonaFace('ann', { env, fs }), (e) => e.status === 404);
});

test('readPersonaFace: not an image is 422, oversize is 422, missing file or env is 404', async () => {
  const text = fakeFs({ [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Ann', face: 'ann.jpg' }]), [`${DIR}/ann.jpg`]: 'hello, not an image' });
  await assert.rejects(readPersonaFace('ann', { env, fs: text }), (e) => e.status === 422 && e.code === 'bad_image');
  const big = fakeFs({ [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Ann', face: 'ann.jpg' }]), [`${DIR}/ann.jpg`]: Buffer.concat([JPEG, Buffer.alloc(MAX_FACE_BYTES)]) });
  await assert.rejects(readPersonaFace('ann', { env, fs: big }), (e) => e.status === 422 && e.code === 'too_big');
  const gone = fakeFs({ [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Ann', face: 'ann.jpg' }]) });
  await assert.rejects(readPersonaFace('ann', { env, fs: gone }), (e) => e.status === 404);
  await assert.rejects(readPersonaFace('ann', { env: {}, fs: good() }), (e) => e.status === 404);
});

test('readPersonaFace: a symlink is refused even when it points at a real image', async () => {
  const files = {
    [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Ann', face: 'ann.jpg' }]),
    [`${DIR}/ann.jpg`]: JPEG,
  };
  await assert.rejects(readPersonaFace('ann', { env, fs: fakeFs(files, new Set([`${DIR}/ann.jpg`])) }), (e) => e.status === 404);
});

test('readPersonaFace: a file that grew past the limit after the size check is still refused (read capped at MAX+1)', async () => {
  const bigFiles = {
    [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Ann', face: 'ann.jpg' }]),
    [`${DIR}/ann.jpg`]: Buffer.concat([JPEG, Buffer.alloc(MAX_FACE_BYTES)]),
  };
  const f2 = fakeFs(bigFiles); // its handle lies about the size
  const o2 = f2.open;
  f2.open = async (p) => (p.endsWith('ann.jpg') ? { ...(await o2(p)), stat: async () => ({ isFile: () => true, size: 10 }) } : o2(p));
  await assert.rejects(readPersonaFace('ann', { env, fs: f2 }), (e) => e.code === 'too_big');
});

test('warnings: a broken personas.json or a skipped entry logs a short line with no contents', async () => {
  const lines = [];
  const orig = console.warn;
  console.warn = (m) => lines.push(String(m));
  try {
    await listPersonas({ env, fs: fakeFs({ [`${DIR}/personas.json`]: '{nope SECRETCONTENT' }) });
    await listPersonas({ env, fs: fakeFs({ [`${DIR}/personas.json`]: list([{ id: 'BAD', name: 'x', face: 'a.jpg' }]) }) });
  } finally {
    console.warn = orig;
  }
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => l.startsWith('[personas] personas:')));
  assert.ok(!lines.join('').includes('SECRETCONTENT') && !lines.join('').includes('/srv'));
});

test('personas.json: a symlink or an over-64KB file gives an empty list and a warning', async () => {
  const warns = [];
  const orig = console.warn;
  console.warn = (m) => warns.push(String(m));
  try {
    const json = list([{ id: 'ann', name: 'Ann', face: 'ann.jpg' }]);
    assert.deepEqual(await listPersonas({ env, fs: fakeFs({ [`${DIR}/personas.json`]: json }, new Set([`${DIR}/personas.json`])) }), []);
    const big = list([{ id: 'ann', name: 'Ann'.padEnd(MAX_JSON_BYTES, 'x'), face: 'ann.jpg' }]);
    assert.deepEqual(await listPersonas({ env, fs: fakeFs({ [`${DIR}/personas.json`]: big }) }), []);
  } finally {
    console.warn = orig;
  }
  assert.equal(warns.length, 2);
});

// ---- library delegation (BOF_LIBRARY_DIR) ----
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listPersonaRefs, readPersonaRef } from '../lib/bof/library/personas.js';

function makeLibrary() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lib-personas-'));
  const put = (id, rec, files = {}) => {
    mkdirSync(path.join(root, 'personas', id, 'img'), { recursive: true });
    mkdirSync(path.join(root, 'personas', id, 'thumb'), { recursive: true });
    writeFileSync(path.join(root, 'personas', id, 'persona.json'), JSON.stringify({ id, ...rec }));
    for (const [rel, data] of Object.entries(files)) writeFileSync(path.join(root, 'personas', id, rel), data);
  };
  return { root, put };
}
const PNGISH = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);

test('library: lists personas with status and refCount, active first', async () => {
  const { root, put } = makeLibrary();
  try {
    put('zed', { name: 'Zed', status: 'active', refs: [{ id: 'a', kind: 'face', set: 'render', label: 'A' }, { id: 'b', kind: 'body', set: 'pack', label: 'B' }] });
    put('amy', { name: 'Amy', status: 'retired', refs: [{ id: 'a', kind: 'face', set: 'pack', label: 'A' }] });
    put('bob', { name: 'Bob', refs: [] });
    const out = await listPersonas({ env: { BOF_LIBRARY_DIR: root }, all: true });
    assert.deepEqual((await listPersonas({ env: { BOF_LIBRARY_DIR: root } })).map((p) => p.id), ['bob', 'zed'], 'retired left out by default');
    assert.deepEqual(out, [
      { id: 'bob', name: 'Bob', status: 'active', refCount: 0 },
      { id: 'zed', name: 'Zed', status: 'active', refCount: 2 },
      { id: 'amy', name: 'Amy', status: 'retired', refCount: 1 },
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('library: face is the default ref; refs list marks the default; thumb falls back to the image', async () => {
  const { root, put } = makeLibrary();
  try {
    put('zed', { name: 'Zed', defaultRef: 'b', refs: [{ id: 'a', kind: 'face', label: 'A' }, { id: 'b', kind: 'face', label: 'B' }, { id: 'weird', kind: 'nonsense', set: 'x' }] },
      { 'img/a.jpg': JPEG, 'img/b.jpg': PNGISH, 'thumb/a.jpg': Buffer.from([0xff, 0xd8, 0xff, 7]) });
    const env = { BOF_LIBRARY_DIR: root };
    const face = await readPersonaFace('zed', { env });
    assert.equal(face.mediaType, 'image/png');
    const refs = await listPersonaRefs('zed', { env });
    assert.deepEqual(refs.persona, { id: 'zed', name: 'Zed', status: 'active' });
    assert.deepEqual(refs.refs.map((r) => [r.id, r.isDefault]), [['a', false], ['b', true], ['weird', false]]);
    assert.equal(refs.refs[2].kind, 'other');
    assert.equal(refs.refs[2].set, 'pack');
    assert.equal((await readPersonaRef('zed', 'a', { env, thumb: true })).buffer[3], 7);
    assert.equal((await readPersonaRef('zed', 'b', { env, thumb: true })).mediaType, 'image/png');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('library: unknown persona, unknown ref, traversal ids and symlinked images are refused', async () => {
  const { root, put } = makeLibrary();
  try {
    put('zed', { name: 'Zed', refs: [{ id: 'a', kind: 'face', label: 'A' }, { id: 'link', kind: 'face', label: 'L' }] }, { 'img/a.jpg': JPEG });
    writeFileSync(path.join(root, 'secret.jpg'), JPEG);
    symlinkSync(path.join(root, 'secret.jpg'), path.join(root, 'personas', 'zed', 'img', 'link.jpg'));
    const env = { BOF_LIBRARY_DIR: root };
    await assert.rejects(readPersonaRef('nope', 'a', { env }), { status: 404 });
    await assert.rejects(readPersonaRef('zed', 'missing', { env }), { status: 404 });
    await assert.rejects(readPersonaRef('zed', '../a', { env }), { status: 404 });
    await assert.rejects(readPersonaRef('..', 'a', { env }), { status: 404 });
    await assert.rejects(readPersonaRef('zed', 'link', { env }), { status: 404 });
    await assert.rejects(listPersonaRefs('Zed', { env }), { status: 404 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('library: empty or unset library falls back to BOF_PERSONAS_DIR', async () => {
  const { root } = makeLibrary();
  try {
    const out = await listPersonas({ env: { BOF_LIBRARY_DIR: root, BOF_PERSONAS_DIR: DIR }, fs: good() });
    assert.deepEqual(out, [{ id: 'ann', name: 'Ann', status: 'active', refCount: 1 }]);
    const face = await readPersonaFace('ann', { env: { BOF_LIBRARY_DIR: root, BOF_PERSONAS_DIR: DIR }, fs: good() });
    assert.equal(face.mediaType, 'image/jpeg');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- face menu: folder and library merge by id; folder faces are never replaced ----
test('merge: folder and library personas are a union; an id in both keeps its folder face', async () => {
  const { root, put } = makeLibrary();
  try {
    put('ann', { name: 'Library Ann', refs: [{ id: 'a', kind: 'face', label: 'A' }, { id: 'b', kind: 'face', label: 'B' }], defaultRef: 'b' }, { 'img/a.jpg': PNGISH, 'img/b.jpg': PNGISH });
    put('lib-only', { name: 'Lib Only', refs: [{ id: 'a', kind: 'face', label: 'A' }] }, { 'img/a.jpg': PNGISH });
    put('old', { name: 'Old', status: 'retired', refs: [] });
    const files = {
      [`${DIR}/personas.json`]: list([{ id: 'ann', name: 'Folder Ann', face: 'ann.jpg' }, { id: 'dir-only', name: 'Dir Only', face: 'd.jpg' }]),
      [`${DIR}/ann.jpg`]: JPEG,
      [`${DIR}/d.jpg`]: JPEG,
    };
    const e = { BOF_PERSONAS_DIR: DIR, BOF_LIBRARY_DIR: root };
    const fs = fakeFs(files);
    // the library paths use real files, so give the merged fs a real-file fallback for the library root
    const { promises: real } = await import('node:fs');
    const both = new Proxy(real, { get: (t, k) => (['lstat', 'open', 'readdir', 'readFile'].includes(k)
      ? (p, ...r) => (String(p).startsWith(DIR) ? fs[k](p, ...r) : t[k](p, ...r)) : t[k]) });
    const ids = (await listPersonas({ env: e, fs: both })).map((p) => p.id).sort();
    assert.deepEqual(ids, ['ann', 'dir-only', 'lib-only'], 'union, retired hidden by default');
    const all = (await listPersonas({ env: e, fs: both, all: true })).map((p) => p.id).sort();
    assert.deepEqual(all, ['ann', 'dir-only', 'lib-only', 'old']);
    assert.equal((await listPersonas({ env: e, fs: both })).find((p) => p.id === 'ann').name, 'Folder Ann');
    // the folder persona's face is the folder file, even though the library has an 'ann' with another default
    const face = await readPersonaFace('ann', { env: e, fs: both });
    assert.equal(face.mediaType, 'image/jpeg');
    assert.deepEqual([...face.buffer], [...JPEG]);
    // a library-only persona gets the library default
    assert.equal((await readPersonaFace('lib-only', { env: e, fs: both })).mediaType, 'image/png');
    // a folder-only persona still works
    assert.equal((await readPersonaFace('dir-only', { env: e, fs: both })).mediaType, 'image/jpeg');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
