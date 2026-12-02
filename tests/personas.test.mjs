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
  assert.deepEqual(await listPersonas({ env, fs: good() }), [{ id: 'ann', name: 'Ann' }]);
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
  assert.deepEqual(await listPersonas({ env, fs }), [{ id: 'ok', name: 'Ok' }]);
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
  f2.open = async (p) => ({ ...(await o2(p)), stat: async () => ({ isFile: () => true, size: 10 }) });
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
