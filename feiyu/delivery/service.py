"""Trusted desktop service. Two user approvals, no model or shell entry point."""

import time
from pathlib import Path

from .. import taskstate
from . import access, criteria, dependencies, runner
from .common import (
    Cancelled,
    ReviewError,
    check,
    fingerprint,
    identifier,
    label,
    new_id,
    stamp,
)
from .repository import Repository
from .store import Store, assert_version, find

LIFETIME = 10 * 60
_READ = {'list', 'open', 'report', 'standard'}
_ACTIVATION = {'inspect_license', 'activate'}


def _index_entry(e):
    last = e['runs'][0] if e['runs'] and e['runs'][0]['plan'] == e['current'] else None
    return {
        **{k: e[k] for k in ('title', 'updated', 'number', 'id', 'current')},
        'count': len(e['runs']),
        'last': last,
    }


def _decision(run):
    if run.get('stopped'):
        return 'stopped'
    if run.get('invalid'):
        return 'stale'
    outcome = runner.verdict(run['rows'])
    if run['drift'] and outcome in ('pending', 'passed'):
        return 'blocked'
    return 'partial' if outcome == 'passed' and run['uncovered'] else outcome


def _compare_results(previous, run):
    """Surface reversals under a single standard. Never inherit a check or manual decision."""
    if any(record.get('stopped') or record.get('invalid') for record in (previous, run)):
        return None
    if (
        previous['plan'] != run['plan']
        or previous['runtime']['sha'] != run['runtime']['sha']
        or previous['before'] != run['before']
    ):
        return None
    positive = {'kept', 'fixed'}
    negative = {'missed', 'regressed'}
    prior = {r['key']: r['state'] for r in previous['rows']}
    changes = {}
    for row in run['rows']:
        then = prior.get(row['key'])
        now = row['state']
        if then in positive and now in negative:
            changes[row['key']] = 'broken'
        elif then in negative and now in positive:
            changes[row['key']] = 'restored'
    if changes:
        return {'id': previous['id'], 'sha': previous['sha'], 'at': previous['at'], 'changes': changes}
    return None


def _header(plan, old, new, runtime):
    change = criteria.differences(old, new, plan['pins'])
    return {
        'plan': plan['sha'],
        'before': old.info,
        'after': new.info,
        'runtime': runtime,
        'change': change,
        'drift': change['manifest'] != plan['diff']['manifest'],
        'uncovered': len(plan['uncovered']),
        'overlaid': [
            p
            for p in plan['pins']
            if p not in new.files
            or new.files[p].sha != next(r['pin'] for r in plan['criteria'] if r.get('path') == p and 'pin' in r)
        ],
    }


class Delivery:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.store = Store(self.root)
        self.approval = None

    def _prepare(self, action, data, bound):
        token = new_id()
        scope = None
        if action in ('confirm', 'run'):
            plan, capture = data['plan'], data.get('capture')
            diff = capture['change'] if capture else plan['diff']
            scope = (
                plan['baseline'], capture['after'] if capture else plan['initial'],
                frozenset(item['path'] for item in diff['tests']),
            )
        self.approval = (token, time.monotonic() + LIFETIME, action, bound, scope)
        return {**data, 'token': token}

    def _excerpt(self, msg, interrupt):
        # Never put source snippets into the persistent record, or use the
        # file name supplied by the UI as a capability to read arbitrary paths.
        ticket = self.approval
        check(
            ticket and ticket[4] and ticket[0] == msg.get('token') and ticket[1] > time.monotonic(),
            '核对已失效，请重新打开核对页。',
        )
        before, after, paths = ticket[4]
        path = msg.get('path')
        check(type(path) is str and path in paths, '只能查看本次核对中的测试变更。')
        repo = Repository(self.root, interrupt)
        old, new = repo.baseline(before['commit']), repo.working()
        check(old.info == before and new.info == after, '文件或读取范围已变化，请重新核对。')
        return {'lines': criteria.excerpt(old, new, path)}

    def _consume(self, action, message):
        record, self.approval = self.approval, None
        check(
            record
            and record[0] == message.get('token')
            and record[1] > time.monotonic()
            and record[2] == action
            and message.get('approved') is True,
            '请重新核对内容并明确确认。本次确认已失效。',
        )
        return record[3]

    def dispatch(self, msg, interrupt=lambda: None, progress=lambda event: None):
        check(type(msg) is dict, '无效的验收请求。')
        action = msg.get('action')
        check(
            type(action) is str
            and action in _READ | _ACTIVATION | {'setup', 'review', 'excerpt', 'confirm', 'prepare', 'run', 'manual'},
            '不支持该验收操作。',
        )
        check(self.store.owner == taskstate.workspace_id(self.root), '工作区已变更，请重新打开项目。')
        if action not in _READ | _ACTIVATION:
            access.require_active()
        interrupt()
        if action == 'excerpt':
            return self._excerpt(msg, interrupt)
        if action == 'inspect_license':
            self.approval = None
            summary, bound = access.inspect(self.root, msg.get('license'))
            return self._prepare('activate', summary, bound)
        if action == 'activate':
            bound = self._consume(action, msg)
            return {'access': access.activate(self.root, *bound)}
        if action == 'list':
            entries = self.store.index()['entries']
            response = {
                'access': access.entitlement(),
                'entries': [_index_entry(e) for e in entries],
                'workspace': self.root.name,
                'commits': [],
            }
            try:
                response['commits'] = Repository(self.root, interrupt).recent()
            except Cancelled:
                raise
            except ReviewError as err:
                response['issue'] = str(err)
            return response
        if action == 'setup':
            from .recommend import graph
            from .repository import changed

            repo = Repository(self.root, interrupt)
            recent = repo.recent()
            new = repo.working()
            try:
                changes = changed(repo.baseline(new.info['commit']), new)
            except Cancelled:
                raise
            except ReviewError:
                changes = []
            return {
                'commits': recent,
                'after': new.info,
                **criteria.suggest(new),
                'relations': graph(new, changes, interrupt),
                'changed': [p for p in changes if p.endswith(criteria.CODE) and len(p) <= 240][:200],
            }
        if action == 'review':
            self.approval = None
            draft = msg.get('draft')
            check(type(draft) is dict, '请填写验收标准。')
            key = msg.get('id')
            previous = None
            if key:
                entry = self.store.entry(key)
                assert_version(entry, msg.get('version'))
                previous = self.store.object(entry['current'])
            repo = Repository(self.root, interrupt)
            old = repo.baseline(draft.get('base', 'HEAD'))
            new = repo.working()
            plan = criteria.inspect_draft(draft, old, new, previous)
            check(not previous or plan['reason'], '修订验收标准时请填写原因。')
            return self._prepare(
                'confirm',
                {'plan': criteria.public_plan(plan), 'excerpts': criteria.excerpts(old, new, plan['diff'])},
                (key, plan, fingerprint(plan)),
            )
        if action == 'confirm':
            key, preview, proof = self._consume(action, msg)
            with self.store.lock():
                repo = Repository(self.root, interrupt)
                old = repo.baseline(preview['baseline']['commit'])
                new = repo.working()
                check(
                    old.info == preview['baseline'] and new.info == preview['initial'],
                    '版本或文件已变化，请重新核对标准。',
                )
                plan = criteria.confirm(preview, proof, msg.get('review'))
                interrupt()
                entry = self.store.add_plan(key, plan)
            return self._view(entry, plan, None, None)
        if action == 'prepare':
            self.approval = None
            entry = self.store.entry(msg.get('id'))
            assert_version(entry, msg.get('version'))
            plan = self.store.object(entry['current'])
            old, new, header, local = self._capture(plan, interrupt, msg.get('local'))
            return self._prepare(
                'run',
                {
                    'plan': criteria.public_plan(plan),
                    'capture': header,
                    'excerpts': criteria.excerpts(old, new, header['change']),
                },
                (entry['id'], entry['current'], fingerprint(header), dict(local.options) if local else None),
            )
        if action == 'run':
            key, version, proof, options = self._consume(action, msg)
            with self.store.lock():
                entry = self.store.entry(key)
                assert_version(entry, version)
                plan = self.store.object(version)
                old, new, header, local = self._capture(plan, interrupt, options)
                check(fingerprint(header) == proof, '文件、运行环境或标准已变更，请重新核对后再运行。')
                interrupt()
                run = dict(
                    header,
                    id=new_id(),
                    number=plan['number'],
                    at=stamp(),
                    invalid='',
                    previous='',
                    rows=[],
                    stopped=False,
                )
                run['rows'] = runner.execute(plan, old, new, progress, interrupt, header['runtime'], local)
                run['ended'] = stamp()
                run['stopped'] = runner.verdict(run['rows']) == 'stopped'
                del old, new, local
                if not run['stopped']:
                    try:
                        run['invalid'] = self._compare(plan, run, interrupt)
                    except Cancelled:
                        run['stopped'] = True
                run['state'] = _decision(run)
                if entry['runs'] and entry['runs'][0]['plan'] == version:
                    prior = self.store.object(entry['runs'][0]['sha'])
                    run['comparison'] = _compare_results(prior, run)
                entry = self.store.save_run(key, run)
            return self._view(entry, plan, run, run['invalid'])
        if action == 'manual':
            return self._manual(msg, interrupt)
        if action == 'standard':
            entry = self.store.entry(msg.get('id'))
            version = find(entry['revisions'], msg.get('version'), 'sha')
            return criteria.shared_standard(self.store.object(version['sha']))

        entry, plan, run, obsolete = self._load(msg, interrupt)
        if action == 'report':
            from .report import make

            check(run and msg.get('evidence') == run['sha'], '验收记录已更新，请重新打开报告。')
            return make(plan, run, obsolete, msg.get('options'))
        return self._view(entry, plan, run, obsolete)

    def _capture(self, plan, interrupt, options=None):
        repo = Repository(self.root, interrupt)
        old = repo.baseline(plan['baseline']['commit'])
        check(plan['baseline'] == old.info, '旧版内容或读取范围已改变，请重新确认标准。')
        new = repo.working()
        for row in plan['criteria']:
            if row['kind'] != 'manual':
                check(repo.allowed(row['path']), '当前权限不允许读取验收项中的文件。')
        local = dependencies.capture(repo, options, plan['criteria'], old, new)
        runtime = runner.environment(plan['criteria'], interrupt, local)
        return old, new, _header(plan, old, new, runtime), local

    def _compare(self, plan, run, interrupt):
        try:
            options = (run['runtime'].get('local') or {}).get('options')
            _old, _new, header, _local = self._capture(plan, interrupt, options)
            if header['after'] != run['after']:
                return '工作区内容或 HEAD 已变化'
            if header['runtime'] != run['runtime']:
                return '运行环境或校验器已变化'
            if any(run[k] != v for k, v in header.items()):
                return '验收范围已变化'
        except Cancelled:
            raise
        except (ReviewError, OSError, ValueError, taskstate.PersistenceError):
            return '当前无法重新核对版本和环境'
        return ''

    def _load(self, msg, interrupt):
        entry = self.store.entry(msg.get('id'))
        history = entry['runs']
        if msg.get('run'):
            ref = find(history, identifier(msg['run']))
            version = ref['plan']
        else:
            version = msg.get('version') or entry['current']
            find(entry['revisions'], version, 'sha')
            ref = next((r for r in history if r['plan'] == version), None)
        plan = self.store.object(version)
        run = self.store.object(ref['sha']) if ref else None
        obsolete = ''
        if run:
            check(
                run['id'] == ref['id']
                and run['plan'] == version
                and _decision(run) == run['state'] == ref['state'],
                '验收索引与证据不符。',
            )
            if entry['current'] != version:
                obsolete = '验收标准已经修订'
            elif ref != history[0]:
                obsolete = '已有更新的验收记录'
            elif run['invalid']:
                obsolete = run['invalid']
            elif not run['stopped']:
                obsolete = self._compare(plan, run, interrupt)
        return entry, plan, run, obsolete

    def _manual(self, msg, interrupt):
        with self.store.lock():
            entry, plan, run, obsolete = self._load(msg, interrupt)
            check(
                run
                and run['sha'] == msg.get('evidence')
                and not obsolete
                and not run['stopped']
                and not run['drift'],
                '验收结果已变化或失效，无法追加人工结论。',
            )
            item = find(plan['criteria'], msg.get('key'), 'key')
            row = find(run['rows'], item['key'], 'key')
            check(
                item['kind'] == 'manual' and row['state'] == 'pending', '只能对尚未核对的人工项给出一次结论。'
            )
            check(
                msg.get('decision') in ('approved', 'rejected') and msg.get('approved') is True,
                '请确认人工核对结果。',
            )
            row.update(state=msg['decision'], note=label(msg.get('note'), 300, '人工核对说明'), at=stamp())
            run['previous'] = run.pop('sha')
            run['state'] = _decision(run)
            interrupt()
            entry = self.store.save_run(entry['id'], run, amendment=True)
        return self._view(entry, plan, run, '')

    @staticmethod
    def _view(entry, plan, run, obsolete):
        return {
            'entry': entry,
            'plan': criteria.public_plan(plan),
            'run': run,
            'obsolete': obsolete or '',
            'verdict': 'stale' if obsolete else run['state'] if run else 'ready',
            'problems': runner.PROBLEMS,
            'states': runner.STATES,
            'access': access.entitlement(),
        }
