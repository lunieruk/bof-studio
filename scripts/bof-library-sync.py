#!/usr/bin/env python3
"""Fill and refresh the Studio library (personas, rooms, templates) on the server.

Generic by design: no names, handles or paths live in this file. Everything specific comes from a
private sources file (default ~/hq/config/studio-library-sources.json, never in git).

Two halves, one script:
  --mode mac   (default, run on the laptop) reads laptop sources, resizes pictures in memory, makes
               previews for laptop-held videos, and streams the result as a tar over
               `ssh <host> tar -x -C <staging>` (nothing is written to the laptop's disk except short-lived
               ffmpeg temp files in one task-owned folder). Then it copies this script to the server and runs
               the other half there.
  --mode bof   (run on the server) adds what the server already holds (night-shift templates under its
               offload folder, server-side persona pictures), then MERGES the staging folder into the library:
               never clobbers rooms Haris edited, made or removed, swaps folders instead of renaming over them,
               rebuilds templates/index.json. Idempotent.

Usage:
  python3 scripts/bof-library-sync.py --dry-run          # measure only, send nothing
  python3 scripts/bof-library-sync.py                     # the real run
Needs: python3 + Pillow, ffmpeg/ffprobe on whichever machine builds videos, ssh alias for the server.
"""
import argparse
import hashlib
import io
import json
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone

try:
    from PIL import Image, ImageOps
except ImportError:  # pragma: no cover
    Image = None

ID_RE = re.compile(r'^[a-z0-9-]{1,48}$')
IMG_EXT = ('.png', '.jpg', '.jpeg', '.webp')
SF_DATALESS = 0x40000000
PERSONA_FULL, PERSONA_THUMB, PERSONA_Q = 1600, 360, 88
ROOM_FULL, ROOM_THUMB, ROOM_Q = 2048, 360, 85
PREVIEW_W, PREVIEW_H = 540, 960
OMNI_MODEL = 'kling-3-omni-transformation'
ELEMENT_SIDE, ELEMENT_Q = 1024, 85      # the persona pictures an Omni render copies the face from
OMNI_PIC_SIDE = 1024                    # product and room pictures of an Omni render
MAX_SOURCE_BYTES = 40 * 1024 * 1024
ELEMENT_NAME_RE = re.compile(r'^[a-z][a-z0-9_]{0,23}$')
ELEMENT_PATH_RE = re.compile(r'/(\d{4}-\d{2}-\d{2}[^/]*)/_elements/([^/]+)/([^/]+)$')
# Where this half of the sync is running: set by run_mac / run_bof. {'side', 'batches', 'staging', 'cache'}
CTX = {'side': None, 'batches': None, 'staging': None, 'cache': {}}
PROMPT_LABELS = ('Product', 'Person', 'Place', 'Light', 'Camera', 'Movement', 'Avoid', 'Voice', 'Delivery', 'Dialogue', 'Script', 'Setting', 'Style')
SLOT_RE = re.compile(r'^[A-Z]\d{2}$')
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


# ---------------------------------------------------------------- small helpers
def log(msg):
    print(msg, flush=True)


def slug(text, limit=40):
    s = re.sub(r'[^a-z0-9]+', '-', str(text).lower()).strip('-')
    if len(s) > limit:
        s = s[: limit - 9].rstrip('-') + '-' + hashlib.sha1(str(text).encode()).hexdigest()[:8]
    return s or 'x'


def fmt_bytes(n):
    for unit in ('B', 'KB', 'MB', 'GB'):
        if n < 1024 or unit == 'GB':
            return f'{n:.1f} {unit}' if unit != 'B' else f'{int(n)} B'
        n /= 1024.0


def expand(p):
    return os.path.expanduser(os.path.expandvars(p))


def is_dataless(path):
    """True for an iCloud file whose bytes are not on this disk (reading it would trigger a download)."""
    try:
        st = os.stat(path)
    except OSError:
        return True
    if getattr(st, 'st_flags', 0) & SF_DATALESS:
        return True
    return st.st_size > 0 and getattr(st, 'st_blocks', 1) == 0


def sha1_file(path):
    h = hashlib.sha1()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def scrub(text):
    """Remove absolute paths, temp links and task ids from free text going into a template."""
    t = str(text)
    t = re.sub(r'(/Users|/home|/var/folders|/private|/tmp)/[^\s"\',;)]+', '', t)
    t = re.sub(r'https?://\S+', '', t)
    t = re.sub(r'\b[0-9a-f]{32}\b', '', t)
    return re.sub(r'[ \t]{2,}', ' ', t).strip()


def jpeg_bytes(img, side, quality):
    img = ImageOps.exif_transpose(img)
    if img.mode not in ('RGB', 'L'):
        bg = Image.new('RGB', img.size, (255, 255, 255))
        if img.mode in ('RGBA', 'LA', 'P'):
            img = img.convert('RGBA')
            bg.paste(img, mask=img.split()[-1])
            img = bg
        else:
            img = img.convert('RGB')
    elif img.mode == 'L':
        img = img.convert('RGB')
    img.thumbnail((side, side), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=quality, optimize=True)  # no exif written
    return buf.getvalue()


def make_pair(path, full_side, thumb_side, quality):
    Image.MAX_IMAGE_PIXELS = 120_000_000
    with Image.open(path) as im:
        im.load()
        return jpeg_bytes(im, full_side, quality), jpeg_bytes(im, thumb_side, 80)


# ---------------------------------------------------------------- sinks (where built files go)
class DirSink:
    def __init__(self, root):
        self.root, self.bytes, self.files = root, 0, 0

    def link(self, rel, src):
        """Put an existing file in place without copying when the disk is the same (hard link), else copy."""
        dest = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        try:
            os.link(src, dest)
        except OSError:
            shutil.copyfile(src, dest)
        self.bytes += os.path.getsize(dest)
        self.files += 1

    def add(self, rel, data):
        dest = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, 'wb') as f:
            f.write(data)
        self.bytes += len(data)
        self.files += 1

    def close(self):
        pass


class CountSink:
    """Dry run: counts bytes, writes nothing."""
    def __init__(self):
        self.bytes, self.files, self.names = 0, 0, set()

    def link(self, rel, src):
        self.bytes += os.path.getsize(src)
        self.files += 1
        self.names.add(rel)

    def add(self, rel, data):
        self.bytes += len(data)
        self.files += 1
        self.names.add(rel)

    def close(self):
        pass


class TarSink:
    def __init__(self, fileobj):
        self.tar = tarfile.open(fileobj=fileobj, mode='w|')
        self.bytes, self.files = 0, 0

    def link(self, rel, src):
        info = self.tar.gettarinfo(src, arcname=rel)
        info.mode, info.uid, info.gid, info.uname, info.gname = 0o644, 0, 0, '', ''
        with open(src, 'rb') as f:
            self.tar.addfile(info, f)
        self.bytes += info.size
        self.files += 1

    def add(self, rel, data):
        info = tarfile.TarInfo(rel)
        info.size = len(data)
        info.mtime = int(time.time())
        info.mode = 0o644
        self.tar.addfile(info, io.BytesIO(data))
        self.bytes += len(data)
        self.files += 1

    def close(self):
        self.tar.close()


# ---------------------------------------------------------------- personas
def classify_kind(name):
    n = name.lower()
    if 'eye' in n or 'macro' in n:
        return 'eyes'
    if 'body' in n or 'full' in n:
        return 'body'
    if any(w in n for w in ('face', 'front', 'angled', 'looking', 'profile', 'three', 'quarter', 'closeup', 'close-up', 'portrait', 'side')):
        return 'face'
    return 'other'


def list_images(spec):
    """[(abs path, file name)] for one source spec: {dir, glob?, recurse?, exclude?}. Skips dataless and hidden."""
    import fnmatch
    base = expand(spec['dir'])
    out, skipped = [], []
    pats = spec.get('glob') or ['*']
    pats = [pats] if isinstance(pats, str) else pats
    skip_dirs = set(spec.get('skip_dirs', ['_orig-with-metadata', '_candidates', '_old-for-compare']))
    for root, dirs, files in os.walk(base):
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in skip_dirs and spec.get('recurse', False))
        for f in sorted(files):
            if f.startswith('.') or not f.lower().endswith(IMG_EXT):
                continue
            if f.startswith('BOARD-') or re.search(r'-r2\.', f):
                continue
            if not any(fnmatch.fnmatch(f, p) for p in pats):
                continue
            if any(fnmatch.fnmatch(f, p) for p in spec.get('exclude', [])):
                continue
            p = os.path.join(root, f)
            if is_dataless(p):
                skipped.append(p)
                continue
            out.append((p, f))
        if not spec.get('recurse', False):
            break
    return out, skipped


def build_personas(cfg, sink, stats, side):
    """Persona folders for every persona that has readable pictures on this machine (side: 'mac' or 'bof')."""
    key = 'sources' if side == 'mac' else 'bof_sources'
    for p in cfg.get('personas', []):
        specs = p.get(key) or []
        if not specs:
            continue
        pid = p['id']
        if not ID_RE.match(pid):
            log(f'  skip persona with bad id: {slug(pid)}')
            continue
        refs, seen_hash, used_ids, n_other = [], set(), set(), 0
        for spec in specs:
            imgs, skipped = list_images(spec)
            for sp in skipped:
                stats['skipped_dataless'].append(os.path.basename(sp))
            for path, fname in imgs:
                h = sha1_file(path)
                if h in seen_hash:
                    stats['dup'] += 1
                    continue
                seen_hash.add(h)
                stem = os.path.splitext(fname)[0]
                rid = slug(f"{spec.get('set', 'pack')}-{stem}", 48)
                base_id, i = rid, 2
                while rid in used_ids:
                    rid = f'{base_id[:44]}-{i}'
                    i += 1
                used_ids.add(rid)
                full, thumb = make_pair(path, PERSONA_FULL, PERSONA_THUMB, PERSONA_Q)
                sink.add(f'personas/{pid}/img/{rid}.jpg', full)
                sink.add(f'personas/{pid}/thumb/{rid}.jpg', thumb)
                label = re.sub(r'[_-]+', ' ', stem).strip()
                if len(label) > 40 or label.lower().startswith('magnific'):
                    n_other += 1
                    label = f"{spec.get('set', 'pack').title()} picture {n_other}"
                kind = spec.get('kind') or classify_kind(stem)
                refs.append({'id': rid, 'kind': kind, 'set': spec.get('set', 'pack'), 'label': label[:80], '_stem': stem.lower()})
                stats['refs'] += 1
        if not refs:
            continue
        default = None
        want = (p.get('default') or 'front').lower()
        for r in refs:
            if r['kind'] == 'face' and slug(want) in slug(r['_stem'], 200):
                default = r['id']
                break
        if not default:
            default = next((r['id'] for r in refs if r['kind'] == 'face'), refs[0]['id'])
        for r in refs:
            r.pop('_stem')
        rec = {'id': pid, 'name': p['name'], 'status': 'retired' if p.get('status') == 'retired' else 'active',
               'account': p.get('account', ''), 'description': p.get('description', ''), 'defaultRef': default, 'refs': refs}
        sink.add(f'personas/{pid}/persona.json', json.dumps(rec, indent=2).encode())
        stats['personas'] += 1
        log(f"  persona {pid}: {len(refs)} refs")


# ---------------------------------------------------------------- rooms
def build_rooms(cfg, sink, stats, side):
    key = 'rooms' if side == 'mac' else 'bof_rooms'
    seen_hash = set()
    for spec in cfg.get(key, []):
        imgs, skipped = list_images(spec)
        for sp in skipped:
            stats['skipped_dataless'].append(os.path.basename(sp))
        for path, fname in imgs:
            h = sha1_file(path)
            if h in seen_hash:
                stats['dup'] += 1
                continue
            seen_hash.add(h)
            stem = os.path.splitext(fname)[0]
            status = 'waiting'
            for rule in spec.get('saved_when', []):
                if re.search(rule, fname):
                    status = 'saved'
                    break
            kind = 'mirror' if re.search(spec.get('mirror_when', r'(?i)mirror'), fname) else 'room'
            rid = slug(f"{spec.get('label', 'rm')}-{stem}", 40) + '-' + hashlib.sha1(f"{spec['dir']}/{fname}".encode()).hexdigest()[:6]
            name = re.sub(r'[_-]+', ' ', stem).strip()
            name = re.sub(r'(?i)^room\b[ -]*', '', name)
            name = f"{spec.get('title', '')} {name}".strip()[:60]
            full, thumb = make_pair(path, ROOM_FULL, ROOM_THUMB, ROOM_Q)
            now = datetime.fromtimestamp(os.path.getmtime(path), timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
            room = {'id': rid, 'name': name, 'status': status, 'kind': kind, 'account': spec.get('account', ''),
                    'persona': spec.get('persona', ''), 'source': {'type': 'import', 'from': spec.get('label', ''), 'date': now[:10]},
                    'note': spec.get('note', ''), 'addedAt': now}
            sink.add(f'rooms/{rid}/img.jpg', full)
            sink.add(f'rooms/{rid}/thumb.jpg', thumb)
            sink.add(f'rooms/{rid}/room.json', json.dumps(room, indent=2).encode())
            stats['rooms_' + status] += 1
    return


# ---------------------------------------------------------------- templates
def split_blocks(prompt, dance):
    blocks = []
    for para in re.split(r'\n\s*\n', str(prompt).strip()):
        para = para.strip()
        if not para:
            continue
        m = re.match(r'^([A-Z][A-Za-z]{2,14}):\s*(.*)$', para, re.S)
        if m and m.group(1) in PROMPT_LABELS:
            label, text = m.group(1), m.group(2)
        else:
            label, text = ('Movement' if dance else 'Note'), para
        blocks.append({'label': label, 'text': scrub(text)})
    return blocks


def parse_ready_line(text):
    """V-id|Persona|class|why|file|path|... -> dict, or {}."""
    line = next((l for l in text.splitlines() if l.startswith('V-')), '')
    parts = line.split('|')
    if len(parts) < 5:
        return {}
    fname = parts[4]
    return {'vid': parts[0], 'klass': parts[2], 'why': parts[3], 'file': fname}


def parse_final_name(fname):
    """'<id> - sound S1 - <product> - <kind> - <Persona>.mp4' -> (product, kind)."""
    stem = re.sub(r'\.mp4$', '', fname)
    parts = [p.strip() for p in stem.split(' - ')]
    if len(parts) < 4:
        return '', ''
    kind = parts[-2].lower()
    middle = parts[1:-2]
    middle = [m for m in middle if not re.match(r'^sound\s', m, re.I) and not re.match(r'^\d+k$|^\d+up$', m)]
    return (middle[-1] if middle else ''), kind


def parse_tables(report_dir):
    """_report/PER-VIDEO-TABLE.md -> {persona_lower: {slot: {...}}}"""
    path = os.path.join(report_dir, 'PER-VIDEO-TABLE.md')
    out = {}
    if not os.path.exists(path) or is_dataless(path):
        return out
    persona = None
    for line in open(path, encoding='utf-8', errors='replace'):
        if line.startswith('### '):
            persona = line[4:].split()[0].lower() if line[4:].strip() else None
            continue
        cells = [c.strip() for c in line.strip().strip('|').split('|')]
        if persona and len(cells) >= 8 and SLOT_RE.match(cells[0]):
            out.setdefault(persona, {})[cells[0]] = {
                'vid': cells[1], 'product': cells[2], 'res': cells[5], 'klass': cells[6].replace('*', '').lower(), 'why': cells[7]}
    return out


def read_credits(slot_dir):
    best = None
    for f in sorted(os.listdir(slot_dir)):
        if f.endswith('.log') and not is_dataless(os.path.join(slot_dir, f)):
            try:
                for m in re.finditer(r'done credits ([0-9.]+)', open(os.path.join(slot_dir, f), errors='replace').read()):
                    best = float(m.group(1))
            except OSError:
                pass
    return best


def newest_prompt_json(slot_dir):
    """The latest <name>.json that carries a prompt (r2 reruns count: they are the video you see)."""
    cands = []
    for f in os.listdir(slot_dir):
        if not f.endswith('.json') or f.endswith('.task.json') or f in ('appearances.json', 'card.json', 'VOICE.json'):
            continue
        p = os.path.join(slot_dir, f)
        if is_dataless(p):
            continue
        cands.append((os.path.getmtime(p), p))
    for _, p in sorted(cands, reverse=True):
        try:
            d = json.load(open(p))
        except (OSError, ValueError):
            continue
        if isinstance(d, dict) and 'prompt' in d:
            return d
        if isinstance(d, dict) and isinstance(d.get('input'), dict) and 'prompt' in d['input']:
            return d['input']
    bp = os.path.join(slot_dir, 'body.json')
    if os.path.exists(bp) and not is_dataless(bp):
        try:
            d = json.load(open(bp))
            if isinstance(d.get('input'), dict) and 'prompt' in d['input']:
                return d['input']
        except (OSError, ValueError):
            pass
    return None


def first_image(folder, prefer=None):
    if not os.path.isdir(folder):
        return None
    names = sorted(f for f in os.listdir(folder) if f.lower().endswith(IMG_EXT) and not f.startswith('.')
                   and not is_dataless(os.path.join(folder, f)))
    if prefer:
        for f in names:
            if re.search(prefer, f):
                return os.path.join(folder, f)
    return os.path.join(folder, names[0]) if names else None


def find_final(slot_dir):
    post = os.path.join(slot_dir, 'POST')
    if not os.path.isdir(post):
        return None
    for f in sorted(os.listdir(post)):
        p = os.path.join(post, f)
        if f.lower().endswith('.mp4') and os.path.isfile(p) and not is_dataless(p):
            return p
    return None


def run_ffmpeg(args, tmpdir):
    cmd = ['nice', '-n', '15', 'ffmpeg', '-v', 'error', '-y'] + args
    return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=240, cwd=tmpdir).returncode == 0


def make_preview_and_poster(final, tmpdir):
    prev = os.path.join(tmpdir, 'preview.mp4')
    poster = os.path.join(tmpdir, 'poster.jpg')
    vf = f'scale={PREVIEW_W}:{PREVIEW_H}:force_original_aspect_ratio=decrease,pad={PREVIEW_W}:{PREVIEW_H}:(ow-iw)/2:(oh-ih)/2,setsar=1'
    ok = run_ffmpeg(['-i', final, '-vf', vf, '-c:v', 'libx264', '-crf', '30', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
                     '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', prev], tmpdir)
    ok2 = run_ffmpeg(['-ss', '1', '-i', final, '-frames:v', '1', '-vf', vf, '-q:v', '4', poster], tmpdir)
    return (prev if ok and os.path.exists(prev) else None), (poster if ok2 and os.path.exists(poster) else None)


def small_jpeg(path, side, q=80):
    Image.MAX_IMAGE_PIXELS = 120_000_000
    with Image.open(path) as im:
        im.load()
        return jpeg_bytes(im, side, q)


def find_source_clip(slot_dir, job):
    """The creator clip this video copied: the job's own video file name if it is in the slot, else src.mp4, else *-src.mp4."""
    names = []
    v = job.get('video') if isinstance(job, dict) else None
    if isinstance(v, str) and v:
        names.append(os.path.basename(v))
    names.append('src.mp4')
    try:
        names += sorted(f for f in os.listdir(slot_dir) if f.endswith('-src.mp4'))
    except OSError:
        pass
    for n in names:
        p = os.path.join(slot_dir, n)
        if n.lower().endswith('.mp4') and os.path.isfile(p) and not os.path.islink(p) and not is_dataless(p):
            if os.path.getsize(p) <= MAX_SOURCE_BYTES:
                return p
    return None


def read_manifest(date):
    """{'persona/file': sha256} from <date>/_elements/SHA256.txt on this machine, or the copy the laptop shipped."""
    cache = CTX['cache']
    key = ('manifest', date)
    if key in cache:
        return cache[key]
    out = {}
    paths = []
    if CTX.get('batches'):
        paths.append(os.path.join(CTX['batches'], date, '_elements', 'SHA256.txt'))
    if CTX.get('staging'):
        paths.append(os.path.join(CTX['staging'], '_meta', 'elements-manifest', date + '.txt'))
    for path in paths:
        if os.path.isfile(path) and not is_dataless(path):
            for line in open(path, encoding='utf-8', errors='replace'):
                m = re.match(r'^([0-9a-f]{64})\s+\*?(\S.*?)\s*$', line)
                if m:
                    out.setdefault(m.group(2), m.group(1))
    cache[key] = out
    return out


def verified_original(date, persona, fname):
    """Path of the original picture a job named, or None. Its own '<date>/_elements/<persona>/<file>' when present; else the
    same file from another date's folder, only when its SHA-256 equals the one the job's own date recorded (the same bytes,
    never a look-alike)."""
    root = CTX.get('batches')
    if not root:
        return None
    own = os.path.join(root, date, '_elements', persona, fname)
    if os.path.isfile(own) and not is_dataless(own):
        return own
    want = read_manifest(date).get(f'{persona}/{fname}')
    if not want:
        return None
    try:
        dates = sorted(d for d in os.listdir(root) if DATE_RE.match(d[:10]) and d != date)
    except OSError:
        return None
    for d in dates:
        cand = os.path.join(root, d, '_elements', persona, fname)
        if os.path.isfile(cand) and not is_dataless(cand) and sha256_file(cand) == want:
            return cand
    return None


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def element_jpeg(job_path, fallback_date=None):
    """JPEG bytes for one persona element picture named in a job file, or None (never a stand-in).
    The job names a path on the machine that made it; only its '<date>/_elements/<persona>/<file>' tail is used."""
    m = ELEMENT_PATH_RE.search(str(job_path))
    if not m:
        return None
    date, persona, fname = m.group(1), m.group(2), m.group(3)
    key = (date, persona, fname)
    cache = CTX['cache']
    if key in cache:
        return cache[key]
    out = None
    local = verified_original(date, persona, fname)
    if local:
        try:
            out = small_jpeg(local, ELEMENT_SIDE, ELEMENT_Q)
        except Exception:
            out = None
    if out is None and CTX.get('staging'):
        shipped = os.path.join(CTX['staging'], '_meta', 'elements', date, persona, os.path.splitext(fname)[0] + '.jpg')
        if os.path.isfile(shipped):
            out = open(shipped, 'rb').read()
    cache[key] = out
    return out


def ship_elements_mac(cfg, sink, stats):
    """Hand the server what it cannot read itself: the manifests, and every persona element picture this laptop holds
    (its own, or the same bytes from another date, SHA-256 checked) so the server half can finish templates built there."""
    root = expand(cfg['batches']['mac'])
    for date in cfg['batches']['dates']:
        edir = os.path.join(root, date, '_elements')
        if not os.path.isdir(edir):
            continue
        man = os.path.join(edir, 'SHA256.txt')
        if os.path.isfile(man) and not is_dataless(man):
            sink.add(f'_meta/elements-manifest/{date}.txt', open(man, 'rb').read())
        wanted = set(read_manifest(date))
        for persona in sorted(os.listdir(edir)):
            pdir = os.path.join(edir, persona)
            if persona.startswith('.') or not os.path.isdir(pdir):
                continue
            wanted |= {f'{persona}/{f}' for f in os.listdir(pdir)}
        for item in sorted(wanted):
            persona, _, f = item.partition('/')
            if not f or f.startswith('.') or not f.lower().endswith(IMG_EXT):
                continue
            p = verified_original(date, persona, f)
            if not p:
                continue
            try:
                sink.add(f'_meta/elements/{date}/{persona}/{os.path.splitext(f)[0]}.jpg', small_jpeg(p, ELEMENT_SIDE, ELEMENT_Q))
                stats['elements_shipped'] += 1
            except Exception:
                stats['elements_unreadable'] += 1


def build_slot(slot_dir, date, persona_dir, slot, tables, sink, stats, tmpdir, estimate_only=False, fallback_json=None):
    """One night-shift slot -> templates/<date>/<persona>-<slot>/... . Returns True when a template was written."""
    pid = persona_dir.lower()
    if not ID_RE.match(pid):
        return False
    sid = slot.lower()
    prompt_src = newest_prompt_json(slot_dir) or fallback_json
    if not prompt_src:
        stats['slot_no_prompt'] += 1
        return False
    dance = 'video' in prompt_src or 'element' in prompt_src
    prompt = prompt_src.get('prompt', '')
    ready = {}
    rl = os.path.join(slot_dir, 'READY-LINE.txt')
    if os.path.exists(rl) and not is_dataless(rl):
        ready = parse_ready_line(open(rl, errors='replace').read())
    final = find_final(slot_dir)
    final_name = os.path.basename(final) if final else ready.get('file', '')
    product, kind = parse_final_name(final_name) if final_name else ('', '')
    if not final_name:  # no final on this disk: try the overlay file name in POST
        post = os.path.join(slot_dir, 'POST')
        if os.path.isdir(post):
            for f in os.listdir(post):
                if f.endswith('.mp4.overlay.json'):
                    product, kind = parse_final_name(f[: -len('.overlay.json')])
                    break
    row = tables.get(pid, {}).get(slot, {})
    product = row.get('product') or product
    kind = kind or ('dance' if dance else 'talking')
    vid = row.get('vid') or ready.get('vid', '')
    klass = (row.get('klass') or ready.get('klass') or '').lower()
    why = scrub(row.get('why') or ready.get('why') or '')[:400]
    elem = prompt_src.get('element') or {}
    tdir = f'templates/{date}/{pid}-{sid}'
    files = []

    def put(name, role, data):
        sink.add(f'{tdir}/{name}', data)
        files.append({'name': name, 'role': role})

    if final and not estimate_only:
        prev, poster = make_preview_and_poster(final, tmpdir)
        if prev:
            put('preview.mp4', 'preview', open(prev, 'rb').read())
            os.remove(prev)
        if poster:
            put('poster.jpg', 'poster', open(poster, 'rb').read())
            os.remove(poster)
    elif final and estimate_only:
        sink.add(f'{tdir}/preview.mp4', b'\0' * 800_000)
        files.append({'name': 'preview.mp4', 'role': 'preview'})
        sink.add(f'{tdir}/poster.jpg', b'\0' * 40_000)
        files.append({'name': 'poster.jpg', 'role': 'poster'})
    pictures = []
    unmapped_ns = []
    job_images = prompt_src.get('images') if dance and isinstance(prompt_src.get('images'), list) else None
    if job_images:
        # Omni render: the pictures in the job's own order, because @image_N in the prompt counts them in that order.
        seen_role = {}
        for n, ip in enumerate(job_images, 1):
            parts = str(ip).replace('\\', '/').split('/')
            fp = os.path.join(slot_dir, *parts[-2:]) if len(parts) >= 2 else None
            if not fp or not os.path.isfile(fp) or os.path.islink(fp) or is_dataless(fp):
                stats['pictures_unmapped'] += 1
                unmapped_ns.append(n)
                continue
            role = {'refs': 'product', 'room': 'room'}.get(parts[-2], 'image')
            seen_role[role] = seen_role.get(role, 0) + 1
            name = f'in-{role}.jpg' if seen_role[role] == 1 else f'in-{role}-{seen_role[role]}.jpg'
            try:
                put(name, role, small_jpeg(fp, OMNI_PIC_SIDE))
            except Exception:
                stats['pictures_unmapped'] += 1
                unmapped_ns.append(n)
                continue
            pictures.append({'role': role, 'file': name, 'n': n})
    else:
        for folder, name, role, side in (('refs', 'in-product.jpg', 'product', 720), ('room', 'in-room.jpg', 'room', 540)):
            fp = first_image(os.path.join(slot_dir, folder))
            if fp:
                put(name, role, small_jpeg(fp, side))
                pictures.append({'role': role, 'file': name})
    cp = first_image(os.path.join(slot_dir, 'checks'), prefer=r'(?i)sheet|compare|vs')
    if cp:
        put('check.jpg', 'check', small_jpeg(cp, 900))
    credits = read_credits(slot_dir)
    studio_prompt = '\n\n'.join(f"{b['label']}: {b['text']}" if b['label'] not in ('Note',) else b['text'] for b in split_blocks(prompt, dance))
    studio = {'target': 'video', 'prompt': studio_prompt, 'persona': pid, 'pictures': pictures}
    if dance and elem:
        # Everything the render was made from, so one click in Video Studio can make a variation.
        ename = str(elem.get('name') or '').lower()
        if not ELEMENT_NAME_RE.match(ename):
            ename = re.sub(r'[^a-z0-9_]+', '_', pid)[:24] or 'persona'
            if not ename[0].isalpha():
                ename = 'p' + ename[:23]
        efiles = []
        for ip in (elem.get('images') or [])[:4]:
            data = element_jpeg(ip, date)
            if data:
                name = f'el-{len(efiles) + 1}.jpg'
                put(name, 'ref', data)
                efiles.append(name)
        src = find_source_clip(slot_dir, prompt_src)
        if src:
            sink.link(f'{tdir}/source.mp4', src)  # a hard link on the server when the disk is the same, else a copy
            files.append({'name': 'source.mp4', 'role': 'source'})
            stats['with_source'] += 1
        res_v = str(prompt_src.get('resolution') or row.get('res', '')).lower()
        studio = {
            'target': 'video', 'model': OMNI_MODEL, 'prompt': scrub(prompt), 'persona': pid,
            'element': {'name': ename, 'description': scrub(elem.get('description', ''))[:800], 'files': efiles},
            'pictures': pictures, 'source': 'source.mp4' if src else None,
            'resolution': res_v if res_v in ('720p', '1080p') else '720p',
            'aspect_ratio': prompt_src.get('aspect_ratio') if prompt_src.get('aspect_ratio') in ('9:16', '16:9', '1:1') else '9:16',
        }
        stats['dance_templates'] += 1
        if efiles:
            stats['with_element'] += 1
            if len(efiles) == 4:
                stats['with_full_element'] += 1
        else:
            studio['element']['missing_element'] = True
            studio['missing_element'] = True
            stats['missing_element'] += 1
    if dance and elem and job_images:
        # @image_N counts the job's pictures in order. A picture we could not save leaves a hole (or shortens the list), and
        # compacting would point the prompt's numbers at the wrong pictures, so the template says it cannot be reopened.
        have = [p['n'] for p in pictures]
        if unmapped_ns or have != list(range(1, len(have) + 1)):
            studio['unusable'] = ('Picture ' + ', '.join(str(x) for x in unmapped_ns) + ' of this render could not be saved, so @image_N in its prompt would point at the wrong picture.') if unmapped_ns else ('Its pictures are numbered ' + ', '.join(str(x) for x in have) + ', not 1 to ' + str(len(have)) + '.')
            stats['unusable'] += 1
    tpl = {
        'date': date, 'persona': pid, 'slot': sid, 'vid': vid, 'product': product, 'kind': kind,
        'blocks': split_blocks(prompt, dance),
        'element': {'description': scrub(elem.get('description', '')), 'set': [os.path.basename(i) for i in elem.get('images', [])][:8]},
        'resolution': prompt_src.get('resolution') or row.get('res', ''),
        'credits': credits, 'klass': klass, 'why': why,
        'studio': studio,
        'files': files,
    }
    sink.add(f'{tdir}/template.json', json.dumps(tpl, indent=2, ensure_ascii=False).encode())
    stats['templates'] += 1
    stats['previews'] += 1 if any(f['role'] == 'preview' for f in files) else 0
    return True


def walk_slots(batches_root, dates):
    for date in dates:
        droot = os.path.join(batches_root, date)
        if not os.path.isdir(droot):
            continue
        for persona_dir in sorted(os.listdir(droot)):
            pdir = os.path.join(droot, persona_dir)
            if persona_dir.startswith('_') or not os.path.isdir(pdir):
                continue
            for slot in sorted(os.listdir(pdir)):
                sd = os.path.join(pdir, slot)
                if SLOT_RE.match(slot) and os.path.isdir(sd):
                    yield date, persona_dir, slot, sd


def build_templates_mac(cfg, sink, stats, tmpdir, estimate_only):
    root = expand(cfg['batches']['mac'])
    dates = cfg['batches']['dates']
    tables = {}
    for d in dates:
        tables[d] = parse_tables(os.path.join(root, d, '_report'))
    sink.add('_meta/tables.json', json.dumps(tables).encode())
    for date, persona_dir, slot, sd in walk_slots(root, dates):
        if os.path.exists(os.path.join(sd, 'NOTE-OFFLOADED.txt')):
            stats['slot_offloaded_stub'] += 1  # the server holds the real files
            continue
        build_slot(sd, date, persona_dir, slot, tables[date], sink, stats, tmpdir, estimate_only)
        # also hand the server the prompt json for slots whose media lives only there
        pj = newest_prompt_json(sd)
        if pj:
            sink.add(f'_meta/prompts/{date}/{persona_dir.lower()}-{slot.lower()}.json', json.dumps(pj).encode())


def build_templates_bof(cfg, sink, stats, tmpdir, staging, estimate_only):
    root = expand(cfg['batches']['bof'])
    dates = cfg['batches']['dates']
    tables = {}
    tpath = os.path.join(staging, '_meta', 'tables.json')
    if os.path.exists(tpath):
        tables = json.load(open(tpath))
    for date, persona_dir, slot, sd in walk_slots(root, dates):
        fb = None
        fp = os.path.join(staging, '_meta', 'prompts', date, f'{persona_dir.lower()}-{slot.lower()}.json')
        if os.path.exists(fp):
            fb = json.load(open(fp))
        if os.path.exists(os.path.join(staging, 'templates', date, f'{persona_dir.lower()}-{slot.lower()}', 'template.json')):
            continue  # the laptop already built a richer one for this slot
        if not find_final(sd) and not fb and not newest_prompt_json(sd):
            continue
        build_slot(sd, date, persona_dir, slot, tables.get(date, {}), sink, stats, tmpdir, estimate_only, fallback_json=fb)


# ---------------------------------------------------------------- merge (server side)
def tree_digest(path):
    h = hashlib.sha1()
    for root, dirs, files in os.walk(path):
        dirs.sort()
        for f in sorted(files):
            p = os.path.join(root, f)
            h.update(os.path.relpath(p, path).encode())
            h.update(sha1_file(p).encode())
    return h.hexdigest()


def tree_bytes(path):
    total = 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def swap_dir(src, dest):
    """Put src in place of dest without renaming over it: dest -> .old, src -> dest, drop .old."""
    parent = os.path.dirname(dest)
    os.makedirs(parent, exist_ok=True)
    old = None
    if os.path.exists(dest):
        old = os.path.join(parent, f'.old-{os.path.basename(dest)}-{os.getpid()}')
        os.rename(dest, old)
    try:
        # staging is a sibling of the library (same filesystem), so a plain rename is atomic:
        # it either fully succeeds or leaves dest absent; never a half-copied live folder.
        os.rename(src, dest)
    except BaseException:
        if old and not os.path.exists(dest):
            os.rename(old, dest)  # put the live folder back before failing
        raise
    if old:
        shutil.rmtree(old, ignore_errors=True)


def load_json(path, default):
    try:
        return json.load(open(path))
    except (OSError, ValueError):
        return default


LOCK_STALE_SECONDS = 60
LOCK_WAIT_SECONDS = 120
DEFAULT_MAX_BYTES = 600 * 1024 * 1024
STAGING_PREFIX = '.library-staging'


class _NoLock:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def read_token(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return ''


def holder_alive(token):
    """False only when the token's pid is known dead on this machine (empty token counts as dead once stale)."""
    if not token:
        return False
    try:
        pid = int(token.split('-')[0])
    except ValueError:
        return True
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


class LibraryLock:
    """rooms/.lock, taken with O_EXCL. Same file and stale timeout (60 s) as the web app's room writes."""

    def __init__(self, library, wait=LOCK_WAIT_SECONDS, stale=LOCK_STALE_SECONDS):
        self.path = os.path.join(library, 'rooms', '.lock')
        self.wait, self.stale, self.held = wait, stale, False

    def __enter__(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        deadline = time.time() + self.wait
        while True:
            try:
                fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                self.token = f'{os.getpid()}-{time.time_ns()}-{os.urandom(4).hex()}'
                os.write(fd, self.token.encode())
                os.close(fd)
                self.held = True
                return self
            except FileExistsError:
                try:
                    seen = read_token(self.path)
                    # only a lock whose holder process is gone is taken over; a live holder is never displaced
                    if time.time() - os.stat(self.path).st_mtime > self.stale and not holder_alive(seen):
                        aside = f'{self.path}.stale-{os.getpid()}-{time.time_ns()}'
                        os.rename(self.path, aside)
                        if read_token(aside) != seen:
                            # we moved a fresh lock someone else just took: put it back (link fails if a newer one exists)
                            try:
                                os.link(aside, self.path)
                            except OSError:
                                pass
                        os.unlink(aside)
                        continue
                except OSError:
                    continue
                if time.time() > deadline:
                    raise RuntimeError('the library is busy (rooms/.lock held); try again shortly')
                time.sleep(0.2)

    def __exit__(self, *exc):
        if self.held:
            try:
                # only remove our own lock, never one another process took over after a stale timeout
                with open(self.path) as f:
                    if f.read().strip() == self.token:
                        os.unlink(self.path)
            except OSError:
                pass
            self.held = False


def check_staging(staging, library):
    """Refuse a staging folder that is not a dedicated sibling of the library (never the library, / or $HOME)."""
    if not staging or not isinstance(staging, str) or not os.path.isabs(staging):
        raise ValueError('staging must be an absolute path')
    st, lib = os.path.realpath(staging), os.path.realpath(library)
    home = os.path.realpath(os.path.expanduser('~'))
    if st in ('/', home, lib) or lib.startswith(st + os.sep):
        raise ValueError('refusing a staging folder that is, or contains, the library or a broad path')
    if os.path.dirname(st) != os.path.dirname(lib) or not os.path.basename(st).startswith(STAGING_PREFIX):
        raise ValueError(f'staging must be a {STAGING_PREFIX}* folder next to the library')
    return st


def max_library_bytes(env=None):
    try:
        v = int((env if env is not None else os.environ).get('BOF_LIBRARY_MAX_BYTES', ''))
        return v if v > 0 else DEFAULT_MAX_BYTES
    except ValueError:
        return DEFAULT_MAX_BYTES


def projected_bytes(staging, library):
    """Existing library bytes plus what the merge could add: for each staged folder, its growth over the folder it replaces."""
    total = tree_bytes(library) if os.path.isdir(library) else 0
    units = []
    for sub in ('personas', 'rooms'):
        d = os.path.join(staging, sub)
        units += [(os.path.join(d, n), os.path.join(library, sub, n)) for n in sorted(os.listdir(d))] if os.path.isdir(d) else []
    d = os.path.join(staging, 'templates')
    for date in sorted(os.listdir(d)) if os.path.isdir(d) else []:
        units += [(os.path.join(d, date, n), os.path.join(library, 'templates', date, n)) for n in sorted(os.listdir(os.path.join(d, date)))]
    for src, dest in units:
        total += max(0, tree_bytes(src) - (tree_bytes(dest) if os.path.isdir(dest) else 0))
    return total


def remote_quote(*parts):
    return ' '.join(shlex.quote(p) for p in parts)


def merge(staging, library, dry_run, report):
    os.makedirs(library, exist_ok=True)
    for sub in ('personas', 'rooms', 'templates'):
        os.makedirs(os.path.join(library, sub), exist_ok=True)
    # personas
    sdir = os.path.join(staging, 'personas')
    for pid in sorted(os.listdir(sdir)) if os.path.isdir(sdir) else []:
        src, dest = os.path.join(sdir, pid), os.path.join(library, 'personas', pid)
        if os.path.isdir(dest) and tree_digest(src) == tree_digest(dest):
            report['personas_same'] += 1
            continue
        report['personas_written'] += 1
        if not dry_run:
            swap_dir(src, dest)
    # rooms: each decision is taken under the library lock, re-reading .removed.json and room.json at that moment
    sdir = os.path.join(staging, 'rooms')
    for rid in sorted(os.listdir(sdir)) if os.path.isdir(sdir) else []:
        src, dest = os.path.join(sdir, rid), os.path.join(library, 'rooms', rid)
        with (LibraryLock(library) if not dry_run else _NoLock()):
            removed = set(load_json(os.path.join(library, 'rooms', '.removed.json'), []))
            if rid in removed:
                report['rooms_removed_kept'] += 1
                continue
            existing = load_json(os.path.join(dest, 'room.json'), None) if os.path.isdir(dest) else None
            if existing and (existing.get('userEdited') or (existing.get('source') or {}).get('type') in ('studio', 'upload')):
                report['rooms_protected'] += 1
                continue
            if existing and tree_digest(src) == tree_digest(dest):
                report['rooms_same'] += 1
                continue
            report['rooms_written'] += 1
            if not dry_run:
                swap_dir(src, dest)
    # templates
    sdir = os.path.join(staging, 'templates')
    for date in sorted(os.listdir(sdir)) if os.path.isdir(sdir) else []:
        for tid in sorted(os.listdir(os.path.join(sdir, date))):
            src, dest = os.path.join(sdir, date, tid), os.path.join(library, 'templates', date, tid)
            if os.path.isdir(dest) and tree_digest(src) == tree_digest(dest):
                report['templates_same'] += 1
                continue
            report['templates_written'] += 1
            if not dry_run:
                swap_dir(src, dest)
    if not dry_run:
        rebuild_index(library)


def rebuild_index(library):
    entries = []
    troot = os.path.join(library, 'templates')
    for date in sorted(os.listdir(troot)):
        if not DATE_RE.match(date):
            continue
        for tid in sorted(os.listdir(os.path.join(troot, date))):
            t = load_json(os.path.join(troot, date, tid, 'template.json'), None)
            if not isinstance(t, dict):
                continue
            entries.append({'id': f'{date}--{tid}', 'date': date, 'persona': t.get('persona', ''), 'slot': t.get('slot', ''),
                            'vid': t.get('vid', ''), 'product': t.get('product', ''), 'kind': t.get('kind', ''),
                            'poster': any(f.get('role') == 'poster' for f in t.get('files', [])),
                            'klass': t.get('klass', ''), 'why': t.get('why', ''), 'credits': t.get('credits')})
    tmp = os.path.join(troot, '.index.json.tmp')
    with open(tmp, 'w') as f:
        json.dump({'templates': entries}, f)
    os.replace(tmp, os.path.join(troot, 'index.json'))


# ---------------------------------------------------------------- entry points
def new_stats():
    from collections import defaultdict
    s = defaultdict(int)
    s['skipped_dataless'] = []
    return s


def print_stats(title, stats, sink):
    log(f'--- {title}')
    for k in ('personas', 'refs', 'rooms_saved', 'rooms_waiting', 'templates', 'previews', 'dance_templates', 'with_source', 'with_element', 'with_full_element', 'missing_element', 'pictures_unmapped', 'unusable', 'elements_shipped', 'dup', 'slot_no_prompt', 'slot_offloaded_stub'):
        log(f'  {k}: {stats[k]}')
    if stats['skipped_dataless']:
        log(f"  skipped (iCloud files not on disk): {len(stats['skipped_dataless'])}")
    log(f'  files: {sink.files}, bytes: {fmt_bytes(sink.bytes)} ({sink.bytes})')


def ssh_out(host, command):
    return subprocess.check_output(['ssh', host, command]).decode().strip()


def run_mac(args):
    if Image is None:
        sys.exit('Pillow is required (pip install pillow).')
    cfg = json.load(open(expand(args.sources)))
    host, library = cfg['host'], cfg['library']
    if not posixpath.isabs(library) or library.rstrip('/') in ('', '/'):
        sys.exit('"library" in the sources file must be an absolute server path.')
    stats = new_stats()
    tmpdir = tempfile.mkdtemp(prefix='bof-lib-sync-')
    proc = None
    staging = work = None
    try:
        if args.dry_run:
            sink = CountSink()
        else:
            # The server makes the staging folder itself, next to the library; nothing from config names it.
            parent = posixpath.dirname(library.rstrip('/'))
            template = posixpath.join(parent, STAGING_PREFIX + '-XXXXXX')
            staging = ssh_out(host, 'mktemp -d ' + shlex.quote(template))
            if (not posixpath.isabs(staging) or posixpath.dirname(staging) != parent
                    or not posixpath.basename(staging).startswith(STAGING_PREFIX) or staging.rstrip('/') == library.rstrip('/')):
                staging = None
                sys.exit('The server returned an unexpected staging folder; nothing was sent.')
            proc = subprocess.Popen(['ssh', host, 'tar -x -C ' + shlex.quote(staging)], stdin=subprocess.PIPE)
            sink = TarSink(proc.stdin)
        CTX.update(side='mac', batches=expand(cfg['batches']['mac']), staging=None, cache={})
        build_personas(cfg, sink, stats, 'mac')
        build_rooms(cfg, sink, stats, 'mac')
        ship_elements_mac(cfg, sink, stats)
        build_templates_mac(cfg, sink, stats, tmpdir, estimate_only=args.dry_run)
        sink.close()
        if proc:
            proc.stdin.close()
            if proc.wait() != 0:
                sys.exit('tar on the server failed; nothing was merged.')
        print_stats('laptop half' + (' (dry run)' if args.dry_run else ''), stats, sink)
        # server half, from a private work folder on the server
        work = ssh_out(host, 'mktemp -d')
        if not posixpath.isabs(work) or work == '/':
            work = None
            sys.exit('The server returned an unexpected work folder.')
        script_remote, cfg_remote = posixpath.join(work, 'sync.py'), posixpath.join(work, 'sources.json')
        subprocess.check_call(['scp', '-q', os.path.abspath(__file__), f'{host}:{script_remote}'])
        subprocess.run(['ssh', host, 'cat > ' + shlex.quote(cfg_remote)], input=json.dumps(cfg).encode(), check=True)
        parts = ['nice', '-n', '15', 'python3', script_remote, '--mode', 'bof', '--sources', cfg_remote]
        if staging:
            parts += ['--staging', staging]
        if args.dry_run:
            parts.append('--dry-run')
        rc = subprocess.call(['ssh', host, remote_quote(*parts)])
        if rc != 0:
            sys.exit(f'server half failed (exit {rc}).')
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
        if work:
            subprocess.call(['ssh', host, remote_quote('rm', '-rf', '--', work)])
        # Never leave a staging folder behind (failed tar, failed server half, Ctrl-C, over budget).
        # Only a validated .library-staging* sibling of the library is removed; the server half
        # already removes it after a successful merge, so this is a no-op then.
        if staging and posixpath.basename(staging.rstrip('/')).startswith(STAGING_PREFIX):
            subprocess.call(['ssh', host, remote_quote('rm', '-rf', '--', staging)])


def run_bof(args):
    if Image is None:
        sys.exit('Pillow is required on the server.')
    cfg = json.load(open(expand(args.sources)))
    library = cfg['library']
    if args.dry_run:
        staging = args.staging or tempfile.mkdtemp(prefix='bof-lib-dry-')
    else:
        if not args.staging:
            sys.exit('--staging is required for a real run (the laptop half makes it with mktemp -d).')
        try:
            staging = check_staging(args.staging, library)
        except ValueError as e:
            sys.exit(str(e))
    os.makedirs(staging, exist_ok=True)
    stats = new_stats()
    tmpdir = tempfile.mkdtemp(prefix='bof-lib-sync-')
    try:
        sink = CountSink() if args.dry_run else DirSink(staging)
        CTX.update(side='bof', batches=expand(cfg['batches']['bof']), staging=staging, cache={})
        build_personas(cfg, sink, stats, 'bof')
        build_rooms(cfg, sink, stats, 'bof')
        build_templates_bof(cfg, sink, stats, tmpdir, staging, estimate_only=args.dry_run)
        print_stats('server half' + (' (dry run)' if args.dry_run else ''), stats, sink)
        if args.dry_run:
            return
        cap = max_library_bytes()
        existing = tree_bytes(library) if os.path.isdir(library) else 0
        projected = projected_bytes(staging, library)
        log(f'staging {fmt_bytes(tree_bytes(staging))}, library now {fmt_bytes(existing)}, after merge at most {fmt_bytes(projected)}, budget {fmt_bytes(cap)}')
        if projected > cap:
            sys.exit('Over budget: nothing merged.')
        report = new_stats()
        merge(staging, library, False, report)
        log('--- merge')
        for k in sorted(k for k in report if k != 'skipped_dataless'):
            log(f'  {k}: {report[k]}')
        log(f'library now {fmt_bytes(tree_bytes(library))}')
        shutil.rmtree(staging, ignore_errors=True)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
        if args.dry_run and not args.staging:
            shutil.rmtree(staging, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--mode', choices=('mac', 'bof'), default='mac')
    ap.add_argument('--sources', default='~/hq/config/studio-library-sources.json')
    ap.add_argument('--staging', default=None, help='server half only: the folder the laptop half made with mktemp -d')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()
    (run_mac if args.mode == 'mac' else run_bof)(args)


if __name__ == '__main__':
    main()
