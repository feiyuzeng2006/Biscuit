"""One optional, path-limited Git revision for explicitly selected test files.

Preserve the real object IDs. A commit necessarily reveals its message, author,
parent IDs and root tree names. Never copy a checkout's .git, refs, index, object
packs, alternates, configuration, hooks, or credential helpers.
"""

import hashlib
import struct
import zlib
from dataclasses import dataclass

from .common import check, digest, fingerprint, relative
from .repository import HASH, MAX_LIST

MAX_OBJECTS = 4096
MAX_BYTES = 32 * 1024 * 1024
INVALID = '无法核对这份 Git 历史的范围或对象，请检查本地提交。'


def _selection(request, items, extended):
    check(
        type(request) is dict and request.keys() <= {'commit', 'roots', 'tests', 'guest'},
        '请检查只读 Git 历史设置。',
    )
    commit = request.get('commit')
    check(type(commit) is str and HASH.fullmatch(commit), '请填写完整的小写 Git 提交哈希。')
    options = {'commit': commit}
    for key, limit in (('roots', 16), ('tests', 20), ('guest', 20)):
        values = request.get(key, [] if key == 'guest' else None)
        minimum = 0 if key == 'guest' else 1
        check(type(values) is list and minimum <= len(values) <= limit,
              '请选择历史路径及需要历史的测试文件。')
        paths = sorted(relative(x) for x in values)
        check(len(set(paths)) == len(paths), '请移除重复的历史路径或测试文件。')
        options[key] = paths
    check(all('/' not in p and len(p.encode()) <= 255 for p in options['roots']),
          '每项只能是根目录下的文件名或目录名，最多 16 项。')
    suites = {row['path']: row['engine'] for row in items if row['kind'] == 'suite'}
    check(set(options['tests']) <= suites.keys(), '只可为当前标准中的测试文件提供历史。')
    check(not options['guest'] or (
        extended and set(options['guest']) <= set(options['tests'])
        and all(suites[p] == 'python' for p in options['guest'])
    ), '离线虚拟机仅用于已选择历史并允许长测试的 Python 测试文件。')
    return options


def _index(blobs, hash_fn):
    """Deterministic Git index v2 for the selected tree only, with no host stat data."""
    parts = [struct.pack('>4sII', b'DIRC', 2, len(blobs))]
    for path, (mode, oid) in sorted(blobs.items()):
        name = path.encode()
        stat = struct.pack('>10I', 0, 0, 0, 0, 0, 0, int(mode, 8), 0, 0, 0)
        row = stat + bytes.fromhex(oid) + struct.pack('>H', min(len(name), 4095)) + name
        parts.append(row + bytes(8 - len(row) % 8))
    data = b''.join(parts)
    return data + hash_fn(data).digest()


@dataclass(frozen=True)
class History:
    options: dict
    files: dict
    summary: dict

    def materialize(self, job, interrupt):
        dest = job / '.git'
        dest.mkdir(mode=0o700)
        (dest / 'refs').mkdir(mode=0o700)
        for name, data in self.files.items():
            interrupt()
            target = dest / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with target.open('xb') as out:
                out.write(data)
            target.chmod(0o400)


def capture(repo, request, items, extended):
    options = _selection(request, items, extended)
    commit, roots = options['commit'], options['roots']
    check(repo.readable('.git') and repo.readable('.git/objects')
          and not repo.denied('list_files', '.git', str(repo.root / '.git')),
          '权限设置禁止提供 Git 历史。')
    check(repo.resolve(commit) == commit, '只允许本地提交本身的完整哈希。')
    # The top-level tree is needed even when selecting just one file. Reject
    # scope if its names cannot be shown, before reading any blob contents.
    top = repo.git('ls-tree', '-z', '--name-only', commit)
    names = {repo._path(raw) for raw in top.split(b'\0') if raw}
    check(set(roots) <= names, '所选顶层路径不在该历史提交中。')
    check(all(repo.allowed(p) for p in names), '该提交的根目录含受限名称，无法提供历史。')
    tree = repo.git('rev-parse', '--verify', commit + '^{tree}').strip().decode('ascii')
    objects = {commit: 'commit', tree: 'tree'}
    blobs = {}
    listing = repo.git('ls-tree', '-rtz', commit, '--', *(':(literal)' + p for p in roots))
    for line in listing.split(b'\0'):
        if not line:
            continue
        repo.interrupt()
        meta, raw = line.split(b'\t', 1)
        path = repo._path(raw)
        mode, kind, oid = meta.decode('ascii').split()
        check(path.split('/')[0] in roots and repo.allowed(path),
              '所选历史中有受限路径，无法提供完整的只读副本。')
        check((mode, kind) in {('100644', 'blob'), ('100755', 'blob'), ('040000', 'tree')},
              '所选历史路径包含链接或子模块，请缩小范围。')
        check(len(objects) < MAX_OBJECTS and len(blobs) < MAX_OBJECTS, '历史对象过多，请缩小范围。')
        check(HASH.fullmatch(oid) and len(oid) == len(commit) and path not in blobs, INVALID)
        objects[oid] = kind
        if kind == 'blob':
            blobs[path] = (mode, oid)
    check(blobs and HASH.fullmatch(tree) and len(tree) == len(commit), INVALID)

    # Binary batch output is framed by the byte length, not line breaks.
    # Recompute every object name before putting it in the private loose store.
    raw = repo.git('cat-file', '--batch', data=''.join(k + '\n' for k in objects).encode(),
                   limit=MAX_BYTES + MAX_LIST, message=INVALID)
    # SHA-1 is used solely for compatibility with native Git object names.
    hash_fn = hashlib.sha256 if len(commit) == 64 else hashlib.sha1
    files = {'HEAD': (commit + '\n').encode(), 'shallow': (commit + '\n').encode()}
    if len(commit) == 64:
        files['config'] = b'[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n'
    start = total = 0
    for oid, kind in objects.items():
        repo.interrupt()
        end = raw.find(b'\n', start, start + 100)
        prefix = (oid + ' ' + kind + ' ').encode()
        check(end > start and raw.startswith(prefix, start), INVALID)
        size = raw[start + len(prefix):end]
        check(size.isdigit(), INVALID)
        length = int(size)
        total += length
        check(total <= MAX_BYTES, '历史对象超过 32 MiB，请缩小范围。')
        start = end + 1 + length
        check(raw[start:start + 1] == b'\n', INVALID)
        data = raw[end + 1:start]
        start += 1
        if kind == 'commit':
            check(data.startswith(('tree ' + tree + '\n').encode()), INVALID)
        obj = kind.encode() + b' ' + size + b'\0' + data
        check(hash_fn(obj).hexdigest() == oid, INVALID)
        files['objects/' + oid[:2] + '/' + oid[2:]] = zlib.compress(obj)
    check(start == len(raw), INVALID)
    files['index'] = _index(blobs, hash_fn)
    return History(options, files, {
        'files': len(blobs), 'objects': len(objects), 'bytes': total,
        'sha': fingerprint([(name, digest(data)) for name, data in sorted(files.items())]),
    })
