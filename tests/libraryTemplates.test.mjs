import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listTemplates, getTemplate, readTemplateFile, parseTemplateId, resolveTemplateFile, cleanStudio } from '../lib/bof/library/templates.js';

const collect = async (r) => (r.body ? Buffer.from(await new Response(r.body).arrayBuffer()) : Buffer.alloc(0));
const MP4 = Buffer.from('0123456789abcdefghij');
const JPG = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lib-tpl-'));
  const entries = [];
  const add = (date, persona, slot, extra = {}, files = [{ name: 'preview.mp4', role: 'preview' }, { name: 'poster.jpg', role: 'poster' }]) => {
    const id = `${date}--${persona}-${slot}`;
    const dir = path.join(root, 'templates', date, `${persona}-${slot}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'preview.mp4'), MP4);
    writeFileSync(path.join(dir, 'poster.jpg'), JPG);
    writeFileSync(path.join(dir, 'secret.txt'), 'not listed');
    writeFileSync(path.join(dir, 'template.json'), JSON.stringify({
      date, persona, slot, vid: 'V-1', product: 'Made-up scarf', kind: 'talking',
      blocks: [{ label: 'Person', text: 'A woman.' }, { label: 'Place', text: 'A room.' }],
      credits: 40, klass: 'A', why: 'test', files,
      taskId: 'SHOULD-NOT-LEAK', absolutePath: '/srv/x', ...extra,
    }));
    entries.push({ id, date, persona, slot, vid: 'V-1', product: 'Made-up scarf', kind: 'talking', poster: true, klass: 'A', why: 'test', credits: 40 });
    writeFileSync(path.join(root, 'templates', 'index.json'), JSON.stringify({ templates: entries }));
    return id;
  };
  return { root, env: { BOF_LIBRARY_DIR: root }, add, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('parseTemplateId: date--rest only', () => {
  assert.deepEqual(parseTemplateId('2026-12-02--ann-s01'), { date: '2026-12-02', rest: 'ann-s01' });
  for (const bad of ['2026-12-02-ann', '12-02--ann', '2026-12-02--', '2026-12-02--../x', '2026-12-02--A', 5, null]) assert.equal(parseTemplateId(bad), null, String(bad));
});

test('list: dates newest first, filters by date and persona', async () => {
  const s = setup();
  try {
    s.add('2026-11-30', 'ann', 's01');
    s.add('2026-12-02', 'ann', 's01');
    s.add('2026-12-02', 'bea', 's02');
    const all = await listTemplates({ env: s.env });
    assert.deepEqual(all.dates, ['2026-12-02', '2026-11-30']);
    assert.equal(all.templates.length, 3);
    assert.equal(all.templates[0].date, '2026-12-02');
    assert.deepEqual((await listTemplates({ env: s.env, date: '2026-12-02' })).templates.map((t) => t.id), ['2026-12-02--ann-s01', '2026-12-02--bea-s02']);
    assert.deepEqual((await listTemplates({ env: s.env, persona: 'bea' })).templates.map((t) => t.id), ['2026-12-02--bea-s02']);
    assert.deepEqual(Object.keys(all.templates[0]).sort(), ['credits', 'date', 'id', 'kind', 'klass', 'persona', 'poster', 'product', 'slot', 'vid', 'why']);
    assert.deepEqual(await listTemplates({ env: {} }), { dates: [], templates: [] });
  } finally { s.clean(); }
});

test('get: whitelisted fields only; unlisted ids and traversal are 404', async () => {
  const s = setup();
  try {
    const id = s.add('2026-12-02', 'ann', 's01');
    const t = await getTemplate(id, { env: s.env });
    assert.equal(t.blocks.length, 2);
    assert.equal(t.taskId, undefined);
    assert.equal(t.absolutePath, undefined);
    assert.deepEqual(t.files, [{ name: 'preview.mp4', role: 'preview' }, { name: 'poster.jpg', role: 'poster' }]);
    await assert.rejects(getTemplate('2026-12-02--nobody-s9', { env: s.env }), { status: 404 });
    await assert.rejects(getTemplate('2026-12-02--../x', { env: s.env }), { status: 404 });
    await assert.rejects(getTemplate('nonsense', { env: s.env }), { status: 404 });
  } finally { s.clean(); }
});

test('files: only names listed in template.json; bad names, unknown extensions and symlinks are 404', async () => {
  const s = setup();
  try {
    const id = s.add('2026-12-02', 'ann', 's01', {}, [
      { name: 'preview.mp4', role: 'preview' }, { name: 'poster.jpg', role: 'poster' }, { name: '../template.json', role: 'ref' },
      { name: 'run.sh', role: 'ref' }, { name: 'link.jpg', role: 'ref' },
    ]);
    symlinkSync(path.join(s.root, 'templates', 'index.json'), path.join(s.root, 'templates', '2026-12-02', 'ann-s01', 'link.jpg'));
    assert.deepEqual((await getTemplate(id, { env: s.env })).files.map((f) => f.name), ['preview.mp4', 'poster.jpg', 'link.jpg']);
    const ok = await readTemplateFile(id, 'poster.jpg', { env: s.env });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['Content-Type'], 'image/jpeg');
    assert.equal(ok.headers['X-Content-Type-Options'], 'nosniff');
    for (const n of ['secret.txt', 'template.json', '../template.json', 'run.sh', 'link.jpg', 'nope.jpg']) {
      await assert.rejects(readTemplateFile(id, n, { env: s.env }), { status: 404 }, n);
    }
  } finally { s.clean(); }
});

test('mp4 Range: 206 slices, open-ended and suffix work, 416 on bad or past-the-end; images ignore Range', async () => {
  const s = setup();
  try {
    const id = s.add('2026-12-02', 'ann', 's01');
    const get = (range) => readTemplateFile(id, 'preview.mp4', { env: s.env, range });
    const full = await get(null);
    assert.equal(full.status, 200);
    assert.equal(full.headers['Accept-Ranges'], 'bytes');
    assert.equal((await collect(full)).toString(), MP4.toString());
    const a = await get('bytes=0-4');
    assert.equal(a.status, 206);
    assert.equal((await collect(a)).toString(), '01234');
    assert.equal(a.headers['Content-Range'], 'bytes 0-4/20');
    assert.equal((await collect(await get('bytes=15-'))).toString(), 'fghij');
    assert.equal((await collect(await get('bytes=-3'))).toString(), 'hij');
    assert.equal((await get('bytes=10-999')).headers['Content-Range'], 'bytes 10-19/20');
    for (const bad of ['bytes=20-', 'bytes=5-2', 'bytes=0-1,3-4', 'garbage']) {
      const r = await get(bad);
      assert.equal(r.status, 416, bad);
      assert.equal(r.headers['Content-Range'], 'bytes */20');
    }
    const img = await readTemplateFile(id, 'poster.jpg', { env: s.env, range: 'bytes=0-1' });
    assert.equal(img.status, 200);
  } finally { s.clean(); }
});

test('source role: the clip is listed, served with Range, and resolves to a path; studio keeps only whitelisted fields', async () => {
  const s = setup();
  try {
    const id = s.add('2026-12-02', 'ann', 's01', {
      studio: {
        target: 'video', model: 'kling-3-omni-transformation', prompt: 'Make @ann dance', persona: 'ann', source: 'source.mp4', resolution: '720p', aspect_ratio: '9:16',
        element: { name: 'ann', description: 'A made-up woman', files: ['el-1.jpg', '../../etc/passwd', '/srv/x.jpg'], missing_element: false, taskId: 'LEAK' },
        pictures: [{ role: 'product', file: 'in-product.jpg', n: 1 }, { role: 'weird', file: '/srv/abs.jpg' }],
        taskId: 'LEAK', absolutePath: '/srv/x', url: 'https://tmp.example/x?token=abc',
      },
    }, [{ name: 'preview.mp4', role: 'preview' }, { name: 'poster.jpg', role: 'poster' }, { name: 'source.mp4', role: 'source' }]);
    writeFileSync(path.join(s.root, 'templates', '2026-12-02', 'ann-s01', 'source.mp4'), MP4);
    const t = await getTemplate(id, { env: s.env });
    assert.ok(t.files.some((f) => f.name === 'source.mp4' && f.role === 'source'));
    assert.deepEqual(t.studio, {
      target: 'video', model: 'kling-3-omni-transformation', prompt: 'Make @ann dance', persona: 'ann',
      element: { name: 'ann', description: 'A made-up woman', files: ['el-1.jpg'] },
      pictures: [{ role: 'product', file: 'in-product.jpg', n: 1 }],
      source: 'source.mp4', resolution: '720p', aspect_ratio: '9:16',
    });
    assert.doesNotMatch(JSON.stringify(t), /LEAK|\/srv|token=/);
    const r = await readTemplateFile(id, 'source.mp4', { env: s.env, range: 'bytes=2-5' });
    assert.equal(r.status, 206);
    assert.equal((await collect(r)).toString(), '2345');
    const f = await resolveTemplateFile(id, 'source.mp4', { env: s.env });
    assert.equal(f.size, MP4.length);
    assert.ok(f.file.endsWith(path.join('ann-s01', 'source.mp4')));
    await assert.rejects(resolveTemplateFile(id, 'secret.txt', { env: s.env }), (e) => e.status === 404);
    await assert.rejects(resolveTemplateFile(id, 'source.mp4', { env: s.env, maxBytes: 3 }), (e) => e.status === 422);
    assert.equal(cleanStudio('x'), undefined);
    assert.deepEqual(cleanStudio({ source: null, missing_element: true }), { target: 'video', source: null, missing_element: true });
  } finally { s.clean(); }
});
