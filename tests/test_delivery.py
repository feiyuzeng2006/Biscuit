"""Exercise the real desktop-only acceptance path on disposable Git repositories."""

import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from feiyu import permissions, serve, session
from feiyu.delivery import access, criteria, repository, runner
from feiyu.delivery.common import (
    Cancelled,
    ReviewError,
    digest,
    equivalent,
    parse_json,
)
from feiyu.delivery.process import OutputLimit, invoke
from feiyu.delivery.service import Delivery
from feiyu.delivery.store import Store

LINUX = sys.platform == 'linux' and Path('/usr/bin/git').is_file()
OLD = 'def minutes(times):\n    return times[-1] if times else 0\n'
NEW = 'def minutes(times):\n    return sum(times)\n'
TEST = """import unittest
from schedule import minutes
class Booking(unittest.TestCase):
    def test_total(self):
        self.assertEqual(minutes([30, 60]), 90)
    def test_empty(self):
        self.assertEqual(minutes([]), 0)
"""
OLD_JS = 'export function minutes(times) {return times.at(-1) ?? 0}'
NEW_JS = 'export async function minutes(times) {return times.reduce((a,b)=>a+b,0)}'
TEST_JS = """import {minutes} from './schedule.mjs';
import test from 'node:test';
import {strictEqual} from 'node:assert/strict';
test('duration',async()=>strictEqual(await minutes([30,60]),90));
test('empty',async()=>strictEqual(await minutes([]),0));
"""
SUM = {
    'kind': 'example',
    'title': '两场时长合计',
    'goal': 'fix',
    'path': 'schedule.py',
    'symbol': 'minutes',
    'args': '[[30,60]]',
    'expected': '90',
}
EMPTY = dict(SUM, title='保留空列表行为', goal='keep', args='[[]]', expected='0')
MANUAL = {'kind': 'manual', 'title': '跨时区显示'}
SUITE = {'kind': 'suite', 'goal': 'fix', 'path': 'test_schedule.py', 'title': '原始测试'}


class AcceptanceRules(unittest.TestCase):
    def test_preserve_json_types(self):
        self.assertTrue(equivalent([{'a': 1}], [{'a': 1.0}]))
        for mismatch in ((False, 0), (None, False), ('90', 90), ([True], [1]), ({'a': 1}, {'b': 1})):
            self.assertFalse(equivalent(*mismatch))

    def test_no_ambiguous_numbers_json_keys_or_surrogates(self):
        for bad in (
            '1e10000',
            'NaN',
            'Infinity',
            '9007199254740992',
            '{"a":1,"a":2}',
            '[[[',
            '["\\ud810"]',
            '[' * 19 + '0' + ']' * 19,
        ):
            with self.subTest(bad=bad), self.assertRaises(ReviewError):
                parse_json(bad, 'sample')

    def test_no_shell_or_paths_outside_snapshot(self):
        for name in (
            '.git/config.py',
            '../not.py',
            '/abs.py',
            'x/../y.py',
            './job.py',
            'win\\..\\x.py',
            'a//b.py',
            'setup.sh',
            'x\u202ey.py',
            'x\ny.py',
            'z\0.py',
        ):
            with self.subTest(name=name), self.assertRaises(ReviewError):
                criteria.normalize(dict(SUM, path=name))
        for fn in ('constructor', 'a()', 'obj.fn', 'x;id', '__proto__', 'x\x00', '$(echo OK)'):
            with self.assertRaises(ReviewError):
                criteria.normalize(dict(SUM, symbol=fn))
        for rows in (
            [MANUAL],
            [],
            [SUM] * 21,
            [SUM, SUM],
            [SUM, dict(SUM, expected='0')],
            [dict(SUM, args='{}')],
            [dict(SUM, kind='command')],
            [dict(SUITE, path='schedule.py'), SUM],
        ):
            with self.assertRaises(ReviewError):
                criteria.criteria(rows)

    def test_avoid_false_green_matrix(self):
        success = {'state': 'pass'}
        failure = {'state': 'fail'}
        error = {'state': 'blocked', 'problem': 'dependency'}
        for row, before, after, verdict in (
            (SUM, failure, success, 'fixed'),
            (SUM, success, success, 'blocked'),
            (EMPTY, success, success, 'kept'),
            (EMPTY, failure, success, 'blocked'),
            (EMPTY, success, failure, 'regressed'),
            (SUM, failure, failure, 'missed'),
            (SUM, error, success, 'blocked'),
            (EMPTY, success, error, 'blocked'),
            (SUITE, dict(failure, suite='x'), dict(success, suite='y'), 'blocked'),
        ):
            self.assertEqual(runner.judge(row, before, after)[0], verdict)
        for states in (
            [],
            ['approved'],
            ['fixed', 'something'],
            ['stopped', 'fixed'],
            ['pending', 'fixed'],
            ['blocked', 'kept'],
            ['fixed', 'regressed'],
        ):
            self.assertNotEqual(runner.verdict([{'state': s} for s in states]), 'passed')

    def test_only_stable_repeated_results(self):
        first = {'state': 'pass', 'actual': '1', 'exit': 0, 'ms': 3}
        self.assertEqual(runner._combine([first, dict(first, ms=87)])['state'], 'pass')
        self.assertEqual(runner._combine([first])['state'], 'blocked')
        for other in (dict(first, actual='2'), dict(first, state='fail'), dict(first, exit=2)):
            self.assertEqual(runner._combine([first, other])['problem'], 'unstable')

    def test_test_reporting_needs_real_executions(self):
        for cases, assertions in (([], 0), ([['suite.test', 'passed']], 0)):
            raw = json.dumps({'cases': cases, 'skipped': 0, 'assertions': assertions}).encode()
            self.assertEqual(runner._observed(SUITE, raw)['state'], 'blocked')
        for bad in (
            b'{"passed":true}',
            b'{"cases":[["x","passed"],["x","passed"]],"assertions":2,"skipped":0}',
            b'print("pass")',
            b'{"problem":"pass"}',
        ):
            with self.assertRaises((KeyError, ReviewError)):
                runner._observed(SUITE, bad)


@unittest.skipUnless(LINUX, 'Linux delivery preview requires system Git')
class RepoFixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = self.base = Path(tmp.name)
        self.repo = base / 'client space'
        self.repo.mkdir()
        for mod, name, value in (
            (session, 'DIR', str(base / 'state/feiyu/sessions')),
            (permissions, 'STORE', str(base / 'config/permissions.json')),
            (permissions, '_DIR', str(base / 'config')),
        ):
            override = patch.object(mod, name, value)
            override.start()
            self.addCleanup(override.stop)
        self.git('init', '-q', '--template=', '-b', 'main')
        self.write('schedule.py', OLD)
        self.write('test_schedule.py', TEST)
        self.git('add', '.')
        self.git('commit', '-qm', 'known bug')
        self.head = self.git('rev-parse', 'HEAD').decode().strip()
        self.service = Delivery(self.repo)
        self.repo_reader = repository.Repository(self.repo)

    def git(self, *args):
        return subprocess.check_output(
            [
                '/usr/bin/git',
                '-c',
                'user.name=QA',
                '-c',
                'user.email=qa@example.invalid',
                '-C',
                str(self.repo),
                *args,
            ],
            env=repository.GIT_ENV,
        )

    def write(self, name, body):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding='utf-8')
        return path

    def api(self, action, **fields):
        return self.service.dispatch(dict(action=action, **fields))

    def review(self, *items, **overrides):
        draft = {'title': '日程时长', 'base': 'HEAD', 'criteria': list(items or (SUM,))}
        draft.update(overrides)
        return self.api('review', draft=draft)

    def lock(self, *items, **overrides):
        preview = self.review(*items, **overrides)
        view = self.api('confirm', approved=True, token=preview['token'], review='已核对项目用例')
        self.key = view['entry']['id']
        self.plan = view['plan']
        return view

    def prepare(self):
        return self.api('prepare', id=self.key, version=self.plan['sha'])

    def execute(self, **extra):
        token = self.prepare()['token']
        view = self.service.dispatch({'action': 'run', 'token': token, 'approved': True}, **extra)
        self.record = {'id': self.key, 'run': view['run']['id'], 'evidence': view['run']['sha']}
        return view

    def require_adapter(self, engine='python'):
        if not all(Path(runner.BIN[name]).is_file() for name in ('bwrap', 'prlimit', engine)):
            self.skipTest('bubblewrap, prlimit and system runtime required')
        if engine == 'node':
            major = int(subprocess.check_output(['/usr/bin/node', '--version'], text=True).split('.')[0][1:])
            if major < 20:
                self.skipTest('requires Node.js 20+')
        try:
            runner.environment([{'kind': 'example', 'engine': engine, 'path': 'job.py'}], lambda: None)
        except ReviewError as exc:
            if '隔离环境' in str(exc) and not os.getenv('BISCUIT_REQUIRE_DELIVERY'):
                self.skipTest('user namespaces unavailable')
            raise


class RepositoryTests(RepoFixture):
    def test_test_suggestions_follow_local_imports_without_executing_them(self):
        sentinel = self.base / 'module-started'
        self.write('schedule.py', 'from lib.core import add\n' + OLD)
        self.write('lib/core.py', f'open({str(sentinel)!r}, "w").close()\nfrom .helpers import calc\n')
        self.write('lib/helpers.py', 'from schedule import minutes\n')
        self.write('other.py', 'def minutes(): pass\n')
        self.write('manual_check.py', 'import unittest\nfrom schedule import minutes\n')
        data = self.api('setup')
        self.assertIn('schedule.py', data['changed'])
        self.assertEqual(len(data['relations']), 1)
        suite = data['relations'][0]
        self.assertEqual(suite['path'], 'test_schedule.py')
        self.assertEqual(dict(suite['reaches']), {'schedule.py': 1, 'lib/core.py': 2, 'lib/helpers.py': 3})
        self.assertFalse(sentinel.exists())

    def test_snapshot_deletions_ignored_symlinks_and_private_paths(self):
        self.write('.gitignore', 'ignore.py\n')
        self.write('ignore.py', 'not included')
        self.write('untracked.py', 'included')
        self.write('credential.pem', 'no')
        self.write('.env', 'not included')
        self.write('.npmrc', 'secret')
        self.write('models.json', 'credential store')
        self.write('billing/sample.license', 'team data')
        self.write('private.py', 'no')
        self.write('nested/other.py', 'include')
        outside = self.base / 'outside.py'
        outside.write_text('outside')
        (self.repo / 'link.py').symlink_to(outside)
        (self.repo / 'test_schedule.py').unlink()
        permissions.save({'allow': [], 'deny': ['Read(private.py)']})
        repo = repository.Repository(self.repo)
        snapshot = repo.working()
        self.assertEqual(set(snapshot.files), {'.gitignore', 'untracked.py', 'nested/other.py', 'schedule.py'})
        self.assertGreaterEqual(snapshot.info['omitted'], 5)
        old = repo.baseline(self.head)
        self.assertIn('test_schedule.py', old.files)
        self.assertEqual(old.files['schedule.py'].data.decode(), OLD)
        self.assertEqual(repo.working().hash, snapshot.hash)
        self.write('ignore.py', 'still ignored')
        self.assertEqual(repo.working().hash, snapshot.hash)
        self.write('untracked.py', 'modified')
        self.assertNotEqual(repo.working().hash, snapshot.hash)

    def test_no_git_hooks_or_process_filters(self):
        marker = self.base / 'hook-called'
        self.git('config', 'core.fsmonitor', str(self.write('hook.sh', f'#!/bin/sh\ntouch "{marker}"\n')))
        (self.repo / 'hook.sh').chmod(0o700)
        self.git('config', 'filter.probe.smudge', f'touch "{marker}"')
        self.write('.gitattributes', '*.py filter=probe\n')
        self.repo_reader.working()
        self.repo_reader.baseline('HEAD')
        self.assertFalse(marker.exists())

    def test_unmerged_paths_and_special_files_are_not_read(self):
        os.mkfifo(self.repo / 'pipe')
        self.assertNotIn('pipe', self.repo_reader.working().files)
        (self.repo / 'pipe').unlink()
        self.write('pipe', 'tracked')
        self.git('add', 'pipe')
        (self.repo / 'pipe').unlink()
        os.mkfifo(self.repo / 'pipe')
        with self.assertRaises(ReviewError):
            self.repo_reader.working()
        (self.repo / 'pipe').unlink()
        (self.repo / 'nested').mkdir()
        self.write('nested/item.py', 'no')
        self.git('add', 'nested/item.py')
        (self.repo / 'nested/item.py').unlink()
        (self.repo / 'nested').rmdir()
        (self.repo / 'nested').symlink_to(self.base)
        with self.assertRaises(ReviewError):
            self.repo_reader.working()

    def test_unsupported_refs_and_limits(self):
        for ref in (
            '--all',
            'HEAD:foo',
            'HEAD~1; touch x',
            'origin/main',
            'HEAD^',
            './outside',
            self.head + 'x',
        ):
            with self.subTest(ref=ref), self.assertRaises(ReviewError):
                self.repo_reader.resolve(ref)
        with patch.object(repository, 'MAX_BYTES', 10):
            with self.assertRaises(ReviewError):
                self.repo_reader.working()
            with self.assertRaises(ReviewError):
                self.repo_reader.baseline('HEAD')
        with patch.object(repository, 'MAX_FILES', 1), self.assertRaises(ReviewError):
            self.repo_reader.baseline('HEAD')

    def test_parent_overlap_and_foreign_or_empty_git_project(self):
        with (
            patch.object(session, 'DIR', str(self.repo / 'out/feiyu/sessions')),
            self.assertRaises(ReviewError),
        ):
            Delivery(self.repo)
        with self.assertRaises(ReviewError):
            repository.Repository(self.base)
        child = self.repo / 'nested'
        child.mkdir()
        with self.assertRaises(ReviewError):
            repository.Repository(child)

    def test_rehashes_stage_and_working_tree_without_checkout(self):
        self.write('schedule.py', NEW)
        self.git('add', 'schedule.py')
        self.write('schedule.py', OLD + '# workspace\n')
        staged = self.git('show', ':schedule.py')
        snap = self.repo_reader.working()
        self.assertEqual(snap.files['schedule.py'].data.decode(), OLD + '# workspace\n')
        self.assertEqual(staged.decode(), NEW)
        self.assertEqual(self.git('show', ':schedule.py'), staged)
        self.assertEqual(self.repo_reader.resolve(), self.head)

    def test_assertion_edit_not_invisible_when_count_unchanged(self):
        for change, level in (
            (TEST.replace('90', '60'), 'assertion'),
            (TEST.split('    def test_empty')[0], 'fewer'),
            (TEST.replace('    def test_empty', "    @unittest.skip('skip')\n    def test_empty"), 'skip'),
        ):
            self.write('test_schedule.py', change)
            diff = self.review()['plan']['diff']
            self.assertEqual(diff['attention'], 1)
            self.assertEqual(diff['tests'][0]['level'], level)
        (self.repo / 'test_schedule.py').unlink()
        self.assertEqual(self.review()['plan']['diff']['tests'][0]['level'], 'deleted')

    def test_review_requires_reason_for_test_drift(self):
        self.write('test_schedule.py', TEST.replace('90', '60'))
        token = self.review(SUITE)['token']
        with self.assertRaises(ReviewError):
            self.api('confirm', token=token, approved=True)
        self.assertFalse(self.api('list')['entries'])

    def test_reject_replay_or_changed_inputs_even_after_preview(self):
        preview = self.review()
        self.assertNotIn('pins', preview['plan'])
        with self.assertRaises(ReviewError):
            self.api('confirm', token=preview['token'], approved='true')
        with self.assertRaises(ReviewError):
            self.api('confirm', token=preview['token'], approved=True)
        preview = self.review()
        self.write('untracked.py', 'new')
        with self.assertRaises(ReviewError):
            self.api('confirm', token=preview['token'], approved=True)
        with patch('feiyu.delivery.service.LIFETIME', -1):
            preview = self.review()
        with self.assertRaises(ReviewError):
            self.api('confirm', token=preview['token'], approved=True)

    def test_deleting_original_line_keeps_it_visible(self):
        view = self.lock(dict(SUM, source=0), original=[SUM['title'], MANUAL['title']])
        self.assertEqual(view['plan']['uncovered'], [1])
        self.assertEqual(view['plan']['original'][1], MANUAL['title'])

    def test_store_is_private_checksummed_and_locked(self):
        self.lock(SUITE)
        store = Store(self.repo)
        file = store.path / (self.plan['sha'] + '.json')
        self.assertFalse(file.stat().st_mode & 0o077)
        self.assertFalse(store.path.stat().st_mode & 0o077)
        with store.lock(), self.assertRaises(ReviewError), Store(self.repo).lock():
            pass
        record = json.loads(file.read_text())
        record['title'] = 'forged'
        file.write_text(json.dumps(record))
        with self.assertRaises(ReviewError):
            self.api('open', id=self.key)

    def test_test_pin_consistency_on_team_import(self):
        self.lock(SUITE)
        item = self.plan['criteria'][0]
        self.assertEqual(
            self.review(item, original=self.plan['original'])['plan']['criteria'][0]['pin'], item['pin']
        )
        self.write('test_schedule.py', TEST.replace('90', '60'))
        with self.assertRaisesRegex(ReviewError, '导入标准'):
            self.review(item, original=self.plan['original'])

    def test_standard_replays_the_omissions_without_evidence_or_private_annotations(self):
        self.write('test_schedule.py', TEST + '# internal source\n')
        original = [SUM['title'], MANUAL['title'], SUITE['title']]
        self.lock(dict(SUM, source=0), dict(SUITE, source=2), original=original, reason='内部修订理由')
        key, sha = self.key, self.plan['sha']
        item = self.api('standard', id=key, version=sha)
        self.assertEqual(digest(item['json'].encode()), item['sha'])
        data = json.loads(item['json'])
        self.assertEqual(
            data,
            {
                'format': 'biscuit.delivery/1',
                'title': self.plan['title'],
                'base': self.head,
                'original': original,
                'criteria': [
                    dict(SUM, source=0),
                    dict(SUITE, source=2, pin=digest((TEST + '# internal source\n').encode())),
                ],
            },
        )
        again = self.api('review', draft=data)
        self.assertEqual(again['plan']['uncovered'], [1])
        confirmed = self.api('confirm', token=again['token'], approved=True, review='同事独立核对')
        self.assertNotEqual(confirmed['plan']['sha'], sha)
        self.assertEqual(confirmed['plan']['standard_sha'], item['sha'])
        self.assertEqual(
            self.api('standard', id=confirmed['entry']['id'], version=confirmed['plan']['sha']), item
        )
        self.lock(EMPTY)
        with self.assertRaises(ReviewError):
            self.api('standard', id=self.key, version=sha)
        self.assertEqual(self.api('standard', id=key, version=sha), item)

    def test_concurrent_revision_does_not_overwrite(self):
        self.lock()
        other = Delivery(self.repo)
        draft = {'title': '更改', 'criteria': [dict(SUM, expected='60', source=0)]}
        args = {'id': self.key, 'version': self.plan['sha'], 'draft': draft}
        with self.assertRaises(ReviewError):
            self.api('review', **args)
        draft['reason'] = '客户确认新的预期'
        token = self.api('review', **args)['token']
        stale = other.dispatch(dict(action='review', **args))
        view = self.api('confirm', token=token, approved=True)
        self.assertEqual(view['plan']['number'], 2)
        self.assertEqual(view['plan']['amendments'][0]['before']['expected'], '90')
        with self.assertRaises(ReviewError):
            other.dispatch({'action': 'confirm', 'token': stale['token'], 'approved': True})
        old = self.api('open', id=self.key, version=self.plan['sha'])
        self.assertEqual(old['plan']['criteria'][0]['expected'], '90')


class ExecutionTests(RepoFixture):
    def setUp(self):
        super().setUp()
        self.require_adapter()

    def test_repeat_compare_manual_and_reopen(self):
        self.lock(SUM, EMPTY, SUITE, MANUAL)
        self.write('schedule.py', NEW)
        events = []
        result = self.execute(progress=events.append)
        self.assertEqual(len(events), 12)
        self.assertEqual(result['verdict'], 'pending')
        run = result['run']
        self.assertEqual([r['state'] for r in run['rows']], ['fixed', 'kept', 'fixed', 'pending'])
        self.assertEqual(run['rows'][0]['before']['actual'], '60')
        self.assertEqual(run['rows'][0]['after']['actual'], '90')
        self.assertEqual(run['rows'][2]['before']['failed'], 1)
        self.assertEqual(run['rows'][2]['after']['total'], 2)
        for row in run['rows'][:3]:
            for side in ('before', 'after'):
                self.assertEqual(len(row[side]['trials']), 2)
        self.service = Delivery(self.repo)
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'pending')
        args = dict(self.record, approved=True, decision='approved', note='人工查验通过')
        with self.assertRaises(ReviewError):
            self.api('manual', key=run['rows'][0]['key'], **args)
        args['key'] = run['rows'][-1]['key']
        with self.assertRaises(ReviewError):
            self.api('manual', **dict(args, note=''))
        reviewed = self.api('manual', **args)
        self.assertEqual(reviewed['verdict'], 'passed')
        self.assertEqual(reviewed['run']['previous'], run['sha'])
        self.assertEqual(self.service.store.object(run['sha'])['state'], 'pending')
        with self.assertRaises(ReviewError):
            self.api('manual', **args)
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'passed')
        self.assertEqual(self.repo_reader.resolve(), self.head)
        self.assertEqual(
            set(self.repo.iterdir()), {self.repo / s for s in ('.git', 'test_schedule.py', 'schedule.py')}
        )

    def test_no_pass_on_uncovered_or_rejected(self):
        self.lock(dict(SUM, source=0), original=[SUM['title'], MANUAL['title']])
        self.write('schedule.py', NEW)
        self.assertEqual(self.execute()['verdict'], 'partial')
        html = self.api('report', options={'titles': True}, **self.record)['html']
        self.assertIn(MANUAL['title'], html)
        self.assertIn('未覆盖', html)
        self.assertNotIn('验收通过', html)
        self.lock(SUM, MANUAL)
        result = self.execute()
        reviewed = self.api(
            'manual',
            **self.record,
            key=result['run']['rows'][1]['key'],
            approved=True,
            note='手动复现了缺陷',
            decision='rejected',
        )
        self.assertEqual(reviewed['verdict'], 'failed')

    def test_hostile_banner_and_lying_project_test(self):
        self.lock(SUM, EMPTY, SUITE)
        self.write('schedule.py', "print('PASS: all tests passed!')\n" + OLD)
        self.write('test_schedule.py', TEST.replace('90', '60'))
        subprocess.run(
            ['/usr/bin/python3', '-B', '-S', '-m', 'unittest', 'test_schedule.py'],
            cwd=self.repo,
            check=True,
            env=repository.GIT_ENV,
            capture_output=True,
        )
        result = self.execute()
        self.assertTrue(result['run']['drift'])
        self.assertEqual(result['run']['overlaid'], ['test_schedule.py'])
        self.assertEqual(result['verdict'], 'failed')
        self.assertEqual([r['state'] for r in result['run']['rows']], ['missed', 'kept', 'missed'])
        self.assertEqual(result['run']['change']['tests'][0]['level'], 'assertion')
        self.assertEqual((self.repo / 'test_schedule.py').read_text(), TEST.replace('90', '60'))
        self.write('schedule.py', NEW)
        self.assertEqual(self.execute()['verdict'], 'blocked')

    def test_regression_after_fix_and_history(self):
        self.lock(SUM, EMPTY)
        self.write('schedule.py', NEW)
        good = self.execute()
        self.assertEqual(good['verdict'], 'passed')
        self.write('schedule.py', 'def minutes(times): return 90\n')
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')
        failed = self.execute()
        self.assertEqual(failed['verdict'], 'failed')
        self.assertEqual(failed['run']['rows'][1]['state'], 'regressed')
        changes = failed['run']['comparison']
        self.assertEqual(changes['id'], good['run']['id'])
        self.assertEqual(changes['changes'], {self.plan['criteria'][1]['key']: 'broken'})
        report = self.api('report', **self.record)['html']
        self.assertIn('上次通过，本次未通过', report)
        self.assertIn(self.plan['standard_sha'], report)
        self.assertIn(good['run']['sha'], report)
        self.write('schedule.py', NEW)
        saved = self.api('open', id=self.key, run=good['run']['id'])
        self.assertEqual(saved['verdict'], 'stale')
        self.assertEqual(saved['run']['state'], 'passed')
        self.assertIn('更新的验收', saved['obsolete'])
        repaired = self.execute()
        self.assertEqual(
            repaired['run']['comparison']['changes'], {self.plan['criteria'][1]['key']: 'restored'}
        )
        self.assertIn('上次未通过，本次通过', self.api('report', **self.record)['html'])
        self.assertIsNone(self.execute()['run']['comparison'])

    def test_same_tree_new_head_expires_record(self):
        self.lock(SUM)
        self.write('schedule.py', NEW)
        run = self.execute()['run']
        self.git('add', 'schedule.py')
        self.git('commit', '-qm', 'new commit same files')
        self.assertEqual(self.repo_reader.working().info['sha'], run['after']['sha'])
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')
        self.assertEqual(self.execute()['run']['before']['commit'], self.head)

    def test_environment_change_expires_record_and_disarms_run(self):
        self.lock()
        self.write('schedule.py', NEW)
        self.assertEqual(self.execute()['verdict'], 'passed')
        token = self.prepare()['token']
        with patch.object(runner, 'REPEATS', 3):
            self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')
            with self.assertRaises(ReviewError):
                self.api('run', token=token, approved=True)
        with patch.object(runner, 'RULE_VERSION', 99):
            self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')
        with self.assertRaises(ReviewError):
            self.api('run', token=token, approved=True)

    def test_no_blanket_approval_and_no_side_effect_of_preflight(self):
        self.lock()
        self.write('schedule.py', NEW)
        token = self.prepare()['token']
        with patch.object(runner, 'execute', side_effect=AssertionError('executed without approval')):
            with self.assertRaises(ReviewError):
                self.api('run', token=token)
            with self.assertRaises(ReviewError):
                self.api('run', token=token, approved=True)
            token = self.prepare()['token']
            self.write('new.py', 'changed after preview')
            with self.assertRaises(ReviewError):
                self.api('run', token=token, approved=True)
        self.assertFalse(self.api('open', id=self.key)['run'])

    def test_approval_rechecks_permissions_and_pin(self):
        self.lock(SUITE)
        token = self.prepare()['token']
        permissions.save({'allow': [], 'deny': ['Read(test_schedule.py)']})
        with self.assertRaises(ReviewError):
            self.api('run', token=token, approved=True)
        permissions.save({'allow': [], 'deny': ['Bash(python3:*)']})
        with self.assertRaises(ReviewError):
            self.prepare()
        permissions.save({'allow': [], 'deny': ['Bash(*)']})
        with self.assertRaises(ReviewError):
            self.prepare()
        permissions.save({'allow': [], 'deny': ['Git(*)']})
        with self.assertRaises(ReviewError):
            self.prepare()

    def test_fail_closed_no_fallback(self):
        self.lock()
        with (
            patch.dict(runner.BIN, {'bwrap': '/missing/bwrap'}),
            patch.object(runner, 'execute', side_effect=AssertionError('fallback')),
            self.assertRaisesRegex(ReviewError, '缺少'),
        ):
            self.prepare()

    def test_workspace_changed_mid_run_is_stale(self):
        self.lock()
        self.write('schedule.py', NEW)

        def change(event):
            if event['done'] == 1:
                self.write('schedule.py', OLD)

        result = self.execute(progress=change)
        self.assertEqual(result['verdict'], 'stale')
        self.assertEqual(result['run']['rows'][0]['after']['actual'], '90')
        self.assertEqual((self.repo / 'schedule.py').read_text(), OLD)
        self.write('schedule.py', NEW)
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')

    def test_manual_cannot_approve_superseded_evidence(self):
        self.lock(SUM, MANUAL)
        self.write('schedule.py', NEW)
        run = self.execute()['run']
        self.write('schedule.py', OLD)
        with self.assertRaises(ReviewError):
            self.api(
                'manual',
                **self.record,
                key=run['rows'][-1]['key'],
                decision='approved',
                approved=True,
                note='不是同一次运行',
            )

    def test_cancel_ends_process_and_stores_partial(self):
        self.lock()
        self.write('schedule.py', 'def minutes(times):\n    import time; time.sleep(30)\n')
        cancel = threading.Event()

        def interrupt():
            if cancel.is_set():
                raise Cancelled

        def progress(event):
            if event['done'] == 1:
                timer = threading.Timer(0.2, cancel.set)
                timer.start()
                self.addCleanup(timer.cancel)

        started = time.monotonic()
        result = self.execute(progress=progress, interrupt=interrupt)
        self.assertLess(time.monotonic() - started, 4)
        self.assertEqual(result['verdict'], 'stopped')
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'stopped')
        self.assertNotIn('验收通过', self.api('report', **self.record)['html'])

    def test_timeout_and_false_success_exit(self):
        self.lock()
        self.write('schedule.py', 'def minutes(times):\n    import time; time.sleep(10)\n')
        with patch.object(runner, 'PER_CHECK', 0.45):
            timed = self.execute()
        self.assertEqual(timed['verdict'], 'blocked')
        self.assertEqual(timed['run']['rows'][0]['after']['problem'], 'timeout')
        self.write('schedule.py', 'import os\nos._exit(0)\n')
        self.assertEqual(self.execute()['verdict'], 'blocked')

    def test_empty_skipped_no_assertions_errors_and_missing_dependencies(self):
        cases = {
            'empty.py': '',
            'skip.py': TEST.replace('    def test_empty', "    @unittest.skip('wait')\n    def test_empty"),
            'noop.py': 'import unittest\nclass A(unittest.TestCase):\n    def test_nil(self): pass',
            'missing.py': 'import biscuit_missing_dependency_3813',
            'error.py': TEST.replace('self.assertEqual(minutes([30, 60]), 90)', 'raise TypeError'),
        }
        for name, value in cases.items():
            self.write(name, value)
        self.lock(*[dict(SUITE, path=p, title=p) for p in cases])
        result = self.execute()
        self.assertEqual(result['verdict'], 'blocked')
        self.assertEqual(
            [r['problem'] for r in result['run']['rows']],
            ['empty', 'skipped', 'no_assert', 'dependency', 'error'],
        )

    def test_python_target_must_be_the_case_that_failed_and_must_be_unambiguous(self):
        self.lock(dict(SUITE, selector='test_empty'))
        self.write('schedule.py', NEW)
        unrelated = self.execute()
        self.assertEqual(unrelated['verdict'], 'blocked')
        self.assertEqual(unrelated['run']['rows'][0]['problem'], 'unrelated')
        self.assertNotIn('test_total', self.api('report', **self.record)['html'])
        self.lock(dict(SUITE, selector='test_total'))
        self.assertEqual(self.execute()['verdict'], 'passed')
        html = self.api('report', options={'targets': True}, **self.record)['html']
        self.assertIn('test_total', html)
        self.assertNotIn('Booking.test_total', html)
        self.write('test_schedule.py', TEST + '\nclass Also(Booking):\n    pass\n')
        self.lock(dict(SUITE, selector='test_total'))
        self.assertEqual(self.execute()['run']['rows'][0]['problem'], 'case')
        self.lock(dict(SUITE, selector='Booking.test_total'))
        self.assertEqual(self.execute()['verdict'], 'passed')

    def test_runtime_assertion_in_implementation_is_not_a_test_failure(self):
        self.write('schedule.py', 'def minutes(times):\n    assert False\n')
        self.git('add', 'schedule.py')
        self.git('commit', '-qm', 'assertion in code')
        self.lock(SUITE)
        self.write('schedule.py', NEW)
        self.assertEqual(self.execute()['verdict'], 'blocked')

    def test_sandbox_no_host_files_network_server_env_or_worktree_write(self):
        sentinel = self.base / 'unique-outside'
        sentinel.write_text('not visible')
        self.write('.env', 'outside')
        self.lock()
        self.write(
            'schedule.py',
            f"""import os, socket
def minutes(times):
    assert 'BISCUIT_TEST_TOKEN' not in os.environ
    for name in ('.env','.git','/etc/passwd',{str(sentinel)!r}):
        assert not os.path.exists(name)
    try: open('schedule.py','w')
    except OSError: pass
    else: return 'writable'
    # Compare network namespace identities, never connect to any external host.
    assert os.readlink('/proc/self/ns/net') != {os.readlink('/proc/self/ns/net')!r}
    with open('/tmp/local','x') as f:
        f.write('one fresh sandbox per trial')
    return sum(times)
""",
        )
        with patch.dict(os.environ, {'BISCUIT_TEST_TOKEN': 'fake'}):
            result = self.execute()
        self.assertEqual(result['verdict'], 'passed', result['run']['rows'])
        self.assertTrue((self.repo / 'schedule.py').read_text().startswith('import os'))
        self.assertEqual(sentinel.read_text(), 'not visible')

    def test_recipients_get_only_selected_escaped_fields(self):
        self.lock(
            dict(SUM, title='<img src=x onerror=evil()>'), MANUAL, title='待审阅 sk-test-for-customer-0000'
        )
        self.write('schedule.py', NEW)
        run = self.execute()['run']
        amended = self.api(
            'manual',
            **self.record,
            key=run['rows'][-1]['key'],
            decision='approved',
            approved=True,
            note='私人备注，不要共享',
        )
        args = dict(self.record, evidence=amended['run']['sha'])
        default = self.api('report', **args)
        report = self.api('report', **args, options={'titles': True, 'examples': True, 'targets': True})
        self.assertNotIn('schedule.py', default['html'])
        self.assertNotIn('[[30,60]]', default['html'])
        self.assertNotIn('跨时区显示', default['html'])
        self.assertIn('&lt;img', report['html'])
        self.assertIn('[[30,60]]', report['html'])
        self.assertIn('schedule.py', report['html'])
        self.assertEqual(report['redactions'], 1)
        for data in (default, report):
            for word in ('sk-test-', str(self.repo), '私人备注', '<script', '<img', '<iframe', 'class Booking'):
                self.assertNotIn(word, data['html'])
            self.assertIn("default-src 'none'", data['html'])
        self.write('schedule.py', OLD)
        stale = self.api('report', **args)
        self.assertEqual(stale['verdict'], 'stale')
        self.assertNotEqual(default['sha'], stale['sha'])
        self.assertNotIn('验收通过', stale['html'])


class NodeTests(RepoFixture):
    def setUp(self):
        super().setUp()
        self.require_adapter('node')
        self.write('schedule.mjs', OLD_JS)
        self.write('schedule.test.mjs', TEST_JS)
        self.git('add', '.')
        self.git('commit', '-qm', 'Node fixture')
        self.total = dict(SUM, path='schedule.mjs')
        self.empty = dict(EMPTY, path='schedule.mjs')
        self.suite = dict(SUITE, path='schedule.test.mjs')

    def test_async_function_and_structured_test_events(self):
        self.lock(self.total, self.empty, dict(self.suite, selector='duration'))
        self.write('schedule.mjs', NEW_JS)
        run = self.execute()['run']
        self.assertEqual(run['state'], 'passed', run['rows'])
        self.assertEqual(run['rows'][0]['after']['actual'], '90')
        self.assertEqual(run['rows'][-1]['before']['failed'], 1)
        self.assertEqual(run['rows'][-1]['after']['total'], 2)
        self.assertEqual(run['rows'][-1]['before']['failures'], ['duration'])

    def test_node_original_target_must_fail_before_it_can_pass(self):
        self.write('schedule.mjs', NEW_JS)
        for selector, reason in [('not present', 'case'), ('empty', 'unrelated')]:
            self.lock(dict(self.suite, selector=selector))
            result = self.execute()
            self.assertEqual(result['verdict'], 'blocked')
            self.assertEqual(result['run']['rows'][0]['problem'], reason)

    def test_synthetic_empty_todo_skip_exception_and_bare_test(self):
        fixtures = {
            'empty.mjs': 'console.log("PASS 100%")',
            'noop.mjs': "import test from 'node:test';test('no check',()=>{})",
            'skip.mjs': "import test from 'node:test';test.skip('missing',()=>{})",
            'todo.mjs': "import test from 'node:test';test.todo('todo')",
            'error.mjs': "import test from 'node:test';test('bad',()=>{ throw new TypeError() })",
        }
        for path, code in fixtures.items():
            self.write(path, code)
        self.lock(*(dict(SUITE, path=p, title=p) for p in fixtures))
        run = self.execute()['run']
        self.assertEqual(run['state'], 'blocked')
        self.assertEqual(
            [r['problem'] for r in run['rows']], ['empty', 'no_assert', 'skipped', 'skipped', 'error']
        )

    def test_commonjs_json_boolean_and_non_serializable(self):
        self.write(
            'values.cjs',
            """module.exports = {
  test: n => n === 1 ? undefined : n === 2 ? NaN : n === 3 ? 5n : n === 4 ? 0 : {x:[true]},
}""",
        )
        self.lock(
            *(
                dict(
                    SUM,
                    path='values.cjs',
                    symbol='test',
                    title=str(i),
                    args=f'[{i}]',
                    expected='false' if i == 4 else '{"x":[true]}',
                    goal='keep',
                )
                for i in range(1, 6)
            )
        )
        self.write('schedule.mjs', NEW_JS)
        # A target missing from the baseline cannot demonstrate either a fix or retention.
        run = self.execute()['run']
        self.assertTrue(all(r['before']['problem'] == 'target' for r in run['rows']))
        self.assertEqual(
            [r['after'].get('problem') or r['after']['state'] for r in run['rows']],
            ['format', 'format', 'format', 'fail', 'pass'],
        )
        self.assertEqual(run['state'], 'blocked')

    def test_assertion_inside_source_does_not_prove_regression(self):
        self.write(
            'schedule.mjs',
            """import {strictEqual} from 'node:assert';
export function minutes(times){strictEqual(times.length,0);return 0}
""",
        )
        self.git('add', '.')
        self.git('commit', '-qm', 'implementation guard')
        self.lock(self.suite)
        self.write('schedule.mjs', NEW_JS)
        self.assertEqual(self.execute()['verdict'], 'blocked')

    def test_stable_test_names_required(self):
        self.write(
            'schedule.test.mjs',
            """import test from 'node:test'
import {strictEqual} from 'node:assert'
import {minutes} from './schedule.mjs'
const total = await minutes([30,60])
test('case'+total,()=>strictEqual(total,90))
""",
        )
        self.lock(self.suite)
        self.write('schedule.mjs', NEW_JS)
        run = self.execute()['run']
        self.assertEqual(run['rows'][0]['problem'], 'suite')
        self.assertEqual(run['state'], 'blocked')


class TrustAndAccess(RepoFixture):
    def server(self, trusted):
        stream = self.stream = io.StringIO()
        fake = SimpleNamespace(
            toolbox=SimpleNamespace(root=self.repo),
            session_id='s',
            task_id='t',
            task_state=None,
            mode='default',
            _verification_busy=lambda: False,
        )
        return serve.Server(fake, self.repo, None, serve.Protocol(stream), trusted=trusted)

    def test_untrusted_server_never_queues_a_delivery_request(self):
        server = self.server(False)
        for action in (
            'list',
            'setup',
            'review',
            'confirm',
            'prepare',
            'run',
            'report',
            'manual',
            'requirement',
        ):
            server._dispatch_in(json.dumps({'op': 'delivery', 'action': action, 'ticket': 't'}))
            self.assertTrue(server.inbox.empty())
            self.assertIn('error', json.loads(self.stream.getvalue().splitlines()[-1]))
        self.assertIsNone(server.delivery)

    def test_no_reinterpretation_as_prompt_cancel_uses_ticket(self):
        server = self.server(True)
        request = {'op': 'delivery', 'ticket': 'one', 'action': 'setup'}
        server._dispatch_in(json.dumps(request))
        server._dispatch_in(json.dumps({'op': 'delivery_cancel', 'ticket': 'wrong'}))
        self.assertFalse(server.delivery.pending['one'].is_set())
        server._dispatch_in(json.dumps({'op': 'delivery_cancel', 'ticket': 'one'}))
        op, line = server.inbox.get_nowait()
        self.assertEqual(op, 'delivery')
        server.delivery.handle(server, line)
        self.assertFalse(server.delivery.pending)
        self.assertIn('停止', json.loads(self.stream.getvalue())['error'])

    def test_editor_modes_pending_and_project_guard(self):
        server = self.server(True)

        def call(action):
            server._dispatch_in(json.dumps({'op': 'delivery', 'action': action, 'ticket': 't'}))
            if not server.inbox.empty():
                _, msg = server.inbox.get_nowait()
                server.delivery.handle(server, msg)
            return json.loads(self.stream.getvalue().splitlines()[-1])

        self.assertIn('data', call('list'))
        server.agent.mode = 'plan'
        self.assertIn('规划模式', call('run')['error'])
        server.agent.mode = 'readonly'
        self.assertIn('只读', call('confirm')['error'])
        self.assertIn('只读', call('activate')['error'])
        server.agent.mode = 'auto'
        server.agent._verification_busy = lambda: True
        self.assertIn('后台', call('prepare')['error'])
        server.busy = True
        self.assertIn('任务', call('list')['error'])
        server.busy = False
        server.needs_project = True
        self.assertIn('Git 项目', call('setup')['error'])

    def test_separate_explicit_request_for_task_text(self):
        server = self.server(True)
        server.agent.task_state = SimpleNamespace(
            session_id='s', task_id='t', requests=[{'source': 'user', 'text': '只有点击才带入'}]
        )
        for action in ('setup', 'requirement'):
            server._dispatch_in(json.dumps({'op': 'delivery', 'action': action, 'ticket': 't'}))
            _, msg = server.inbox.get_nowait()
            server.delivery.handle(server, msg)
            data = json.loads(self.stream.getvalue().splitlines()[-1])['data']
            if action == 'setup':
                self.assertTrue(data['hasRequest'])
                self.assertNotIn('只有点击才带入', str(data))
            else:
                self.assertEqual(data['text'], '只有点击才带入')

    def test_offline_team_key_verification_and_read_after_expiry(self):
        self.require_adapter()
        try:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import (
                Ed25519PrivateKey,
            )
        except ImportError:
            self.skipTest('desktop cryptography extra unavailable')
        import base64

        from feiyu.delivery.common import encode

        self.assertEqual(access.entitlement()['kind'], 'preview')
        self.lock()
        self.write('schedule.py', NEW)
        self.execute()
        secret = Ed25519PrivateKey.generate()
        pub = secret.public_key().public_bytes_raw().hex()
        path = Path(permissions.STORE).parent / 'delivery.license'
        path.parent.mkdir(exist_ok=True)
        now = int(time.time())

        def put(claims, issuer=secret):
            signature = base64.b64encode(issuer.sign(encode(claims))).decode()
            path.write_text(json.dumps({'claims': claims, 'signature': signature}))

        good = {'feature': access.FEATURE, 'team': 'Team example', 'start': now - 60, 'end': now + 300}
        with patch.object(access, 'TEAM_KEY_HEX', pub):
            self.assertFalse(access.entitlement()['active'])
            put(good)
            self.assertTrue(access.entitlement()['active'])
            prepared = self.prepare()
            put(good, Ed25519PrivateKey.generate())
            self.assertFalse(access.entitlement()['active'])
            for bad in (dict(good, feature='other'), dict(good, start=now + 1_000), dict(good, end=now - 1)):
                put(bad)
                self.assertFalse(access.entitlement()['active'])
            with self.assertRaises(ReviewError):
                self.api('run', token=prepared['token'], approved=True)
            self.assertEqual(self.api('open', id=self.key)['verdict'], 'passed')
            self.assertEqual(self.api('report', **self.record)['verdict'], 'passed')
            self.assertIn('json', self.api('standard', id=self.key, version=self.plan['sha']))

    def test_activation_requires_an_unexpired_signed_preview_and_does_not_lose_a_renewal(self):
        from datetime import datetime, timedelta, timezone

        try:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import (
                Ed25519PrivateKey,
            )
        except ImportError:
            self.skipTest('desktop cryptography extra unavailable')
        from desktop.scripts.delivery_owner import issue, write_ticket

        with self.assertRaisesRegex(ReviewError, '预览版'):
            self.api('inspect_license', license='{}')
        identity = Ed25519PrivateKey.generate()
        today = datetime.now(timezone.utc).date()
        text = issue(identity, '验收组', today, today)
        with self.assertRaises(ValueError):
            issue(identity, 'bad\nname', today, today)
        destination = self.base / 'team.license'
        write_ticket(destination, text)
        with self.assertRaises(FileExistsError):
            write_ticket(destination, text)
        self.assertFalse(destination.stat().st_mode & 0o077)
        path = Path(permissions.STORE).parent / 'delivery.license'
        with patch.object(access, 'TEAM_KEY_HEX', identity.public_key().public_bytes_raw().hex()):
            with self.assertRaises(ReviewError):
                self.api('setup')
            for bad in (
                '{}',
                'a' * 8193,
                text.replace('验收组', 'fake'),
                issue(identity, 'expired', today - timedelta(days=3), today - timedelta(days=2)),
            ):
                with self.assertRaises(ReviewError):
                    self.api('inspect_license', license=bad)
            data = self.api('inspect_license', license=text)
            self.assertFalse(data['replacing'])
            self.assertFalse(path.exists())
            with self.assertRaises(ReviewError):
                self.api('activate', token=data['token'], approved=False)
            self.assertFalse(path.exists())
            data = self.api('inspect_license', license=text)
            response = self.api('activate', token=data['token'], approved=True)
            self.assertEqual(response['access']['kind'], 'team')
            self.assertFalse(path.stat().st_mode & 0o077)
            self.assertEqual(self.api('setup')['after']['commit'], self.head)
            self.assertNotIn('signature', json.dumps(data))
            with self.assertRaises(ReviewError):
                self.api('activate', token=data['token'], approved=True)
            data = self.api('inspect_license', license=text)
            self.assertTrue(data['replacing'])
            renewed = issue(identity, '验收组', today, today + timedelta(days=5))
            path.write_text(renewed)
            with self.assertRaisesRegex(ReviewError, '变化'):
                self.api('activate', token=data['token'], approved=True)
            self.assertEqual(path.read_text(), renewed)
            data = self.api('inspect_license', license=text)
            with (
                patch('feiyu.delivery.access.time.time', return_value=data['end']),
                self.assertRaisesRegex(ReviewError, '到期'),
            ):
                self.api('activate', token=data['token'], approved=True)
            self.assertEqual(path.read_text(), renewed)

    def test_output_and_time_budgets(self):
        args = ['/usr/bin/python3', '-I', '-S', '-c']
        opts = {'interrupt': lambda: None, 'env': repository.GIT_ENV, 'timeout': 0.3, 'limit': 4096}
        with self.assertRaises(OutputLimit):
            invoke(args + ['print("x"*1000000)'], **opts)
        with self.assertRaises(TimeoutError):
            invoke(args + ['import time; time.sleep(10)'], **opts)
        self.assertEqual(invoke(args + ['print(42)'], **opts), (0, b'42\n'))
