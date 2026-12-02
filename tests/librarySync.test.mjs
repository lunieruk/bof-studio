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

function py(code) {
  const prelude = `import importlib.util, json, os, sys\nspec = importlib.util.spec_from_file_location('sync', ${JSON.stringify(SCRIPT)})\nm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n`;
  const r = spawnSync('python3', ['-I', '-c', prelude + code], { encoding: 'utf8' });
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
