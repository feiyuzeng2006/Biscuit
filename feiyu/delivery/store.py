"""Private per-workspace store with immutable, content-addressed plan/run records."""

import json
import os
from contextlib import contextmanager
from pathlib import Path

from .. import files, session, taskstate, verification
from .common import ReviewError, check, fingerprint, identifier, new_id, stamp

# A full change inventory can include disjoint before/after lists (up to
# 8 MiB of Git paths each, escaped in JSON) plus 40,000 sets of counters.
# Test source pins retain their separate 1 MiB limit.
MAX_OBJECT = 48 * 1024 * 1024
MAX_INDEX = 8 * 1024 * 1024


def find(rows, key, field='id'):
    for item in rows:
        if item[field] == key:
            return item
    raise ReviewError('记录已更新或不存在，请刷新后再试。')


def assert_version(entry, version):
    check(entry['current'] == version, '另一份窗口已修订标准，请刷新后重试。')


class Store:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.owner = taskstate.workspace_id(self.root)
        self.path = Path(session.DIR).absolute().parent / 'delivery' / self.owner.split(':')[1]
        check(
            self.path.resolve() == self.path
            and self.root != self.path
            and self.root not in self.path.parents
            and self.path not in self.root.parents,
            '验收记录需要保存在项目外的本地私有目录。请检查 XDG_STATE_HOME。',
        )

    def _read(self, name, limit=MAX_OBJECT):
        try:
            raw, st = verification._read_safe(self.path / name, limit)
            check(st.st_uid == os.getuid() and not st.st_mode & 0o077, '验收记录权限过宽，请检查本地私有目录。')
            return json.loads(raw)
        except FileNotFoundError:
            raise
        except (ValueError, OSError, RecursionError):
            raise ReviewError('无法安全读取验收记录。请检查本地文件和权限。') from None

    def index(self):
        try:
            data = self._read('index.json', MAX_INDEX)
        except FileNotFoundError:
            return {'owner': self.owner, 'schema': 1, 'entries': []}
        check(
            isinstance(data, dict)
            and type(data.get('content')) is dict
            and data.get('sha') == fingerprint(data['content'])
            and data['content'].get('owner') == self.owner
            and data['content'].get('schema') == 1,
            '验收索引完整性检查未通过，未采用历史结论。',
        )
        return data['content']

    def entry(self, key):
        return find(self.index()['entries'], identifier(key))

    def object(self, sha):
        check(type(sha) is str and len(sha) == 64 and set(sha) <= set('0123456789abcdef'), '记录编号异常。')
        try:
            record = self._read(sha + '.json')
        except FileNotFoundError:
            raise ReviewError('对应的本地证据文件缺失，请检查备份。') from None
        check(
            type(record) is dict and record.pop('sha', None) == sha and fingerprint(record) == sha,
            '本地证据完整性检查未通过，未采用历史结论。',
        )
        record['sha'] = sha
        return record

    @contextmanager
    def lock(self):
        # Use one directory descriptor for the entire transaction. Readers only
        # observe the old or new index. A crash can leave an unreferenced object.
        import fcntl

        check(
            self.path.resolve() == self.path and taskstate.workspace_id(self.root) == self.owner,
            '目录身份已变动，请重新打开项目。',
        )
        files.private_dir(self.path)
        fd = verification._secure_open(self.path)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ReviewError('另一窗口正在写入或运行验收，稍后再试。') from None
            st = os.fstat(fd)
            check(st.st_uid == os.getuid() and not st.st_mode & 0o077, '验收记录需要私有目录。')
            yield
        finally:
            os.close(fd)

    def _commit(self, index, entry, record):
        entry['updated'] = stamp()
        index['entries'] = [entry] + [e for e in index['entries'] if e['id'] != entry['id']]
        data = {'content': index, 'sha': fingerprint(index)}
        check(
            len(json.dumps(data, ensure_ascii=False).encode()) <= MAX_INDEX
            and len(json.dumps(record, ensure_ascii=False).encode()) <= MAX_OBJECT,
            '验收存档已达到本地容量限制，未覆盖任何历史记录。',
        )
        check(taskstate.workspace_id(self.root) == self.owner, '项目已切换，未写入记录。')
        taskstate.atomic_json(self.path / (record['sha'] + '.json'), record)
        self.object(record['sha'])
        taskstate.atomic_json(self.path / 'index.json', data)
        return entry

    def add_plan(self, entry_id, plan):
        index = self.index()
        if entry_id:
            entry = find(index['entries'], identifier(entry_id))
            assert_version(entry, plan['previous'])
        else:
            check(plan['number'] == 1 and not plan['previous'], '该标准缺少修订来源。')
            entry = {'id': new_id(), 'revisions': [], 'runs': []}
        entry.update(title=plan['title'], current=plan['sha'], number=plan['number'])
        entry['revisions'].insert(0, {k: plan[k] for k in ('sha', 'number', 'at', 'title')})
        return self._commit(index, entry, plan)

    def save_run(self, entry_id, run, *, amendment=False):
        index = self.index()
        entry = find(index['entries'], identifier(entry_id))
        assert_version(entry, run['plan'])
        if amendment:
            last = entry['runs'][0]
            check(
                last['id'] == run['id'] and last['sha'] == run.get('previous'), '验收结论已更新，请重新核对。'
            )
            entry['runs'].pop(0)
        run['sha'] = fingerprint(run)
        entry['runs'].insert(0, {k: run[k] for k in ('id', 'sha', 'plan', 'at', 'state', 'number')})
        return self._commit(index, entry, run)
