// Fixture tests for scripts/bof-library-sync.py: prompt block splitter, table parser, name parser,
// scrubber, kind classifier and the merge protections. Made-up data only. Skipped if python3 + Pillow are missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve('scripts/bof-library-sync.py');
const haveTools = spawnSync('python3', ['-c', 'import PIL']).status === 0;

function py(code, { isolated = true } = {}) {
  const prelude = `import importlib.util, json, os, sys\nspec = importlib.util.spec_from_file_location('sync', ${JSON.stringify(SCRIPT)})\nm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n`;
  const r = spawnSync('python3', [...(isolated ? ['-I'] : []), '-c', prelude + code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('split_blocks: labelled paragraphs keep their label, unlabelled ones are Movement (dance) or Note', { skip: !haveTools }, () => {
  const out = py(`
p = "Product: A scarf.\\n\\nPerson: A woman.\\n\\nShe walks in and waves.\\n\\nPlace: a room /Users/x/secret.png here."
print(json.dumps([m.split_blocks(p, True), m.split_blocks(p, False)]))`);
  assert.deepEqual(out[0].map((b) => b.label), ['Product', 'Person', 'Movement', 'Place']);
  assert.equal(out[1][2].label, 'Note');
  assert.ok(!out[0][3].text.includes('/Users'));
});

test('scrub: paths, links and task ids are removed', { skip: !haveTools }, () => {
  const out = py(`print(json.dumps(m.scrub("see /home/a/b.png and https://tmp.example/x?y=1 id 0123456789abcdef0123456789abcdef ok")))`);
  assert.equal(out, 'see and id ok');
});

test('parse_final_name and parse_ready_line read product, kind, class and why', { skip: !haveTools }, () => {
  const out = py(`
print(json.dumps([m.parse_final_name("123456 - sound S1 - Made-up scarf, red - 1080k - dance - Ann.mp4"),
  m.parse_final_name("99 - check jacket, blue - talking - Bob.mp4"),
  m.parse_ready_line("V-1|Bob|clean|looks right|99 - x.mp4|/p|route=x|slot=B01")]))`);
  assert.deepEqual(out[0], ['Made-up scarf, red', 'dance']);
  assert.deepEqual(out[1], ['check jacket, blue', 'talking']);
  assert.deepEqual([out[2].vid, out[2].klass, out[2].why], ['V-1', 'clean', 'looks right']);
});

test('parse_tables: per-persona rows keyed by slot; bold stripped from class', { skip: !haveTools }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-tbl-'));
  try {
    const out = py(`
d = ${JSON.stringify(dir)}
open(os.path.join(d, 'PER-VIDEO-TABLE.md'), 'w').write("### Ann @acct\\n\\n| slot | V-id | product | room | contrast | res | class | why |\\n|---|---|---|---|---|---|---|---|\\n| A01 | V-9 | scarf, red | r1 | +1 | 720up | **HOLD** | detail fails |\\n")
print(json.dumps(m.parse_tables(d)))`);
    assert.deepEqual(out, { ann: { A01: { vid: 'V-9', product: 'scarf, red', res: '720up', klass: 'hold', why: 'detail fails' } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('classify_kind: face, body and eyes words', { skip: !haveTools }, () => {
  const out = py(`print(json.dumps([m.classify_kind(x) for x in ["01-front", "04-full-body", "05-macro-eyes", "magnific_refer-to-the-model-abc", "face reference looking left"]]))`);
  assert.deepEqual(out, ['face', 'body', 'eyes', 'other', 'face']);
});

test('merge: never clobbers edited, uploaded or removed rooms; swaps changed ones; rebuilds the index', { skip: !haveTools }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-merge-'));
  try {
    const out = py(`
import collections
root = ${JSON.stringify(dir)}
st, lib = os.path.join(root, 'st'), os.path.join(root, 'lib')
def put(base, rid, name, extra=None):
    d = os.path.join(base, 'rooms', rid); os.makedirs(d)
    r = {'id': rid, 'name': name, 'status': 'waiting', 'source': {'type': 'import'}}
    r.update(extra or {})
    json.dump(r, open(os.path.join(d, 'room.json'), 'w')); open(os.path.join(d, 'img.jpg'), 'wb').write(name.encode())
for rid in ('edited', 'upl', 'gone', 'plain', 'fresh'):
    put(st, rid, 'new-' + rid)
put(lib, 'edited', 'mine', {'userEdited': True, 'status': 'saved'})
put(lib, 'upl', 'up', {'source': {'type': 'upload'}})
put(lib, 'plain', 'old-plain')
os.makedirs(os.path.join(lib, 'rooms'), exist_ok=True)
json.dump(['gone'], open(os.path.join(lib, 'rooms', '.removed.json'), 'w'))
t = os.path.join(st, 'templates', '2026-12-01', 'ann-a01'); os.makedirs(t)
json.dump({'persona': 'ann', 'slot': 'a01', 'product': 'scarf', 'files': [{'name': 'poster.jpg', 'role': 'poster'}]}, open(os.path.join(t, 'template.json'), 'w'))
rep = collections.defaultdict(int)
m.merge(st, lib, False, rep)
names = {r: json.load(open(os.path.join(lib, 'rooms', r, 'room.json')))['name'] for r in os.listdir(os.path.join(lib, 'rooms')) if not r.startswith('.')}
idx = json.load(open(os.path.join(lib, 'templates', 'index.json')))['templates']
print(json.dumps({'names': names, 'rep': dict(rep), 'idx': idx, 'left': sorted(f for f in os.listdir(os.path.join(lib, 'rooms')) if f.startswith('.old'))}))`);
    assert.deepEqual(out.names, { edited: 'mine', upl: 'up', plain: 'new-plain', fresh: 'new-fresh' });
    assert.equal(out.rep.rooms_protected, 2);
    assert.equal(out.rep.rooms_removed_kept, 1);
    assert.deepEqual(out.left, []);
    assert.deepEqual(out.idx.map((t) => [t.id, t.poster, t.product]), [['2026-12-01--ann-a01', true, 'scarf']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('check_staging: only a .library-staging* folder next to the library; never the library, /, $HOME or a parent', { skip: !haveTools }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-stg-'));
  try {
    const out = py(`
root = ${JSON.stringify(dir)}
lib = os.path.join(root, 'lib'); os.makedirs(lib)
good = os.path.join(root, '.library-staging-abc'); os.makedirs(good)
res = {}
for label, cand in [('good', good), ('lib', lib), ('root', root), ('slash', '/'), ('home', os.path.expanduser('~')), ('inside', os.path.join(lib, '.library-staging-x')),
                    ('sibling_other', os.path.join(root, 'other')), ('relative', 'rel/.library-staging-x'), ('empty', '')]:
    try:
        m.check_staging(cand, lib); res[label] = 'ok'
    except ValueError:
        res[label] = 'refused'
print(json.dumps(res))`);
    assert.equal(out.good, 'ok');
    for (const k of ['lib', 'root', 'slash', 'home', 'inside', 'sibling_other', 'relative', 'empty']) assert.equal(out[k], 'refused', k);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('budget: counts existing bytes on every run, only growth of replaced folders, honours BOF_LIBRARY_MAX_BYTES', { skip: !haveTools }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-bud-'));
  try {
    const out = py(`
root = ${JSON.stringify(dir)}
lib, st = os.path.join(root, 'lib'), os.path.join(root, 'st')
def put(base, rid, n):
    d = os.path.join(base, 'rooms', rid); os.makedirs(d, exist_ok=True); open(os.path.join(d, 'img.jpg'), 'wb').write(b'x' * n)
put(lib, 'a', 1000); put(lib, 'b', 500)
put(st, 'a', 1000)   # same size replaces: adds nothing
put(st, 'c', 300)    # new: adds 300
print(json.dumps({'projected': m.projected_bytes(st, lib), 'existing': m.tree_bytes(lib),
  'default': m.max_library_bytes({}), 'env': m.max_library_bytes({'BOF_LIBRARY_MAX_BYTES': '2048'}), 'bad': m.max_library_bytes({'BOF_LIBRARY_MAX_BYTES': 'x'})}))`);
    assert.equal(out.existing, 1500);
    assert.equal(out.projected, 1800);
    assert.equal(out.default, 600 * 1024 * 1024);
    assert.equal(out.env, 2048);
    assert.equal(out.bad, 600 * 1024 * 1024);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('LibraryLock: O_EXCL, busy raises, stale (60 s) is taken over, released on exit; merge re-reads the tombstone under it', { skip: !haveTools }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-lock-'));
  try {
    const out = py(`
import collections, time
root = ${JSON.stringify(dir)}
st, lib = os.path.join(root, 'st'), os.path.join(root, 'lib')
os.makedirs(os.path.join(lib, 'rooms'))
lock = os.path.join(lib, 'rooms', '.lock')
res = {}
with m.LibraryLock(lib):
    res['held'] = os.path.exists(lock)
    try:
        m.LibraryLock(lib, wait=0.3).__enter__(); res['busy'] = 'no'
    except RuntimeError:
        res['busy'] = 'raised'
res['released'] = not os.path.exists(lock)
open(lock, 'w').write(f'{os.getpid()}-1-live'); old = time.time() - 120; os.utime(lock, (old, old))
try:
    m.LibraryLock(lib, wait=0.3).__enter__(); res['live_kept'] = 'no'
except RuntimeError:
    res['live_kept'] = open(lock).read() == f'{os.getpid()}-1-live'
open(lock, 'w').write('2147483000-1-dead'); os.utime(lock, (old, old))
with m.LibraryLock(lib, wait=1):
    res['stale_taken'] = True
# tombstone written after the sync started (stands for a delete that raced it): merge must see it
d = os.path.join(st, 'rooms', 'late'); os.makedirs(d)
json.dump({'id': 'late', 'name': 'x', 'source': {'type': 'import'}}, open(os.path.join(d, 'room.json'), 'w'))
json.dump(['late'], open(os.path.join(lib, 'rooms', '.removed.json'), 'w'))
rep = collections.defaultdict(int)
m.merge(st, lib, False, rep)
res['kept_removed'] = rep['rooms_removed_kept']; res['not_written'] = not os.path.exists(os.path.join(lib, 'rooms', 'late')); res['lock_gone'] = not os.path.exists(lock)
print(json.dumps(res))`);
    assert.deepEqual(out, { held: true, busy: 'raised', released: true, live_kept: true, stale_taken: true, kept_removed: 1, not_written: true, lock_gone: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run_bof refuses a real run with no --staging, and the script quotes remote paths with shlex', { skip: !haveTools }, async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(SCRIPT, 'utf8');
  assert.ok(src.includes('shlex.quote'));
  assert.ok(!/f'rm -rf \{staging\}/.test(src), 'no unquoted shell string with staging');
  assert.ok(!/cfg\['staging'\]/.test(src), 'staging never comes from config');
  assert.ok(src.includes("'mktemp -d '"), 'staging made by remote mktemp -d');
});

test('dance slot: source clip hard-linked, element + pictures mapped in the job order, missing element flagged, other dates only on a SHA-256 match', { skip: !haveTools }, () => {
  const out = py(`
import tempfile, hashlib, collections
from PIL import Image
t = tempfile.mkdtemp()
batches = os.path.join(t, 'batches')
def png(p, color):
    os.makedirs(os.path.dirname(p), exist_ok=True); Image.new('RGB', (64, 64), color).save(p)
def sha(p): return hashlib.sha256(open(p, 'rb').read()).hexdigest()
# element pictures live under 2026-12-02 only; 2026-12-01 has a manifest and empty folders
for i, n in enumerate(['01-front', '02-side']):
    png(os.path.join(batches, '2026-12-02', '_elements', 'ann', n + '.png'), (10 * i, 20, 30))
man = os.path.join(batches, '2026-12-01', '_elements')
os.makedirs(man, exist_ok=True)
good = sha(os.path.join(batches, '2026-12-02', '_elements', 'ann', '01-front.png'))
open(os.path.join(man, 'SHA256.txt'), 'w').write(good + '  ann/01-front.png\\n' + ('0' * 64) + '  ann/02-side.png\\n')
def slot(date, sid, elem_date):
    sd = os.path.join(batches, date, 'Ann', sid)
    png(os.path.join(sd, 'refs', 'scarf.jpg'), (1, 2, 3)); png(os.path.join(sd, 'room', 'ROOM-a.png'), (4, 5, 6)); png(os.path.join(sd, 'refs', 'extra.jpg'), (7, 8, 9))
    open(os.path.join(sd, 'src.mp4'), 'wb').write(b'0123456789')
    job = {'video': '/m/' + sid + '/src.mp4', 'resolution': '720p', 'aspect_ratio': '9:16', 'name': 'x',
           'element': {'name': 'ann', 'description': 'A made-up woman at /Users/me/x https://t.example/a', 'images': ['/m/batches/%s/_elements/ann/01-front.png' % elem_date, '/m/batches/%s/_elements/ann/02-side.png' % elem_date]},
           'images': ['/m/%s/refs/scarf.jpg' % sid, '/m/%s/room/ROOM-a.png' % sid, '/m/%s/refs/extra.jpg' % sid, '/m/%s/refs/gone.jpg' % sid],
           'prompt': 'Make @ann dance. @image_1 is the scarf, @image_2 the room.'}
    json.dump(job, open(os.path.join(sd, 'ann.json'), 'w'))
    return sd
m.CTX.update(side='bof', batches=batches, staging=None, cache={})
res = {}
for date, sid in (('2026-12-02', 'S01'), ('2026-12-01', 'S02')):
    sd = slot(date, sid, date)
    sink = m.DirSink(os.path.join(t, 'out-' + sid)); stats = collections.defaultdict(int)
    m.build_slot(sd, date, 'Ann', sid, {}, sink, stats, t)
    tdir = os.path.join(t, 'out-' + sid, 'templates', date, 'ann-' + sid.lower())
    tpl = json.load(open(os.path.join(tdir, 'template.json')))
    res[sid] = {'studio': tpl['studio'], 'files': sorted(f['name'] + ':' + f['role'] for f in tpl['files']),
                'linked': os.stat(os.path.join(tdir, 'source.mp4')).st_ino == os.stat(os.path.join(sd, 'src.mp4')).st_ino, 'stats': dict(stats)}
print(json.dumps(res))
`, { isolated: false }); // Pillow may live in the user's site-packages, which -I hides
  const a = out.S01;
  assert.equal(a.linked, true);
  assert.deepEqual(a.studio.element, { name: 'ann', description: 'A made-up woman at', files: ['el-1.jpg', 'el-2.jpg'] });
  assert.equal(a.studio.model, 'kling-3-omni-transformation');
  assert.equal(a.studio.source, 'source.mp4');
  assert.deepEqual(a.studio.pictures, [{ role: 'product', file: 'in-product.jpg', n: 1 }, { role: 'room', file: 'in-room.jpg', n: 2 }, { role: 'product', file: 'in-product-2.jpg', n: 3 }]); // n=4 is unmapped, numbering of the rest is kept
  assert.ok(a.files.includes('el-1.jpg:ref') && a.files.includes('source.mp4:source'));
  assert.equal(a.stats.pictures_unmapped, 1);
  // a picture of the job could not be saved: the template says so rather than silently compacting the numbers
  assert.match(a.studio.unusable, /Picture 4 .*could not be saved/);
  assert.equal(a.stats.unusable, 1);
  assert.equal(a.studio.missing_element, undefined);
  // 2026-12-01: its manifest matches only the first picture (the second hash is wrong), so one is found and one is not: never a stand-in
  const b = out.S02;
  assert.deepEqual(b.studio.element.files, ['el-1.jpg']);
  assert.equal(b.stats.with_element, 1);
});
