"""End-to-end positive and negative controls for strict delivery evidence."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feiyu import permissions
from feiyu.delivery import dependencies, public_modules, repository, runner
from feiyu.delivery.common import ReviewError, digest
from tests.test_delivery import SUITE, RepoFixture


class AssertionSourceTests(RepoFixture):
    def check_files(self, files):
        self.require_adapter()
        for name, code in files.items():
            self.write('test_' + name + '.py', code)
        self.lock(*(dict(SUITE, path='test_' + n + '.py', goal='keep', title=n) for n in files))
        return self.execute()['run']['rows']

    def test_real_mock_checks_count_once_and_failure_remains_a_failure(self):
        script = """from unittest import TestCase
from unittest.mock import Mock, AsyncMock
import asyncio

class Events(TestCase):
    def test_payload(self):
        mock = Mock()
        mock('sent')
        mock.assert_called_once_with('sent')
    def test_async(self):
        save = AsyncMock()
        asyncio.run(save(42))
        save.assert_awaited_once_with(42)
    def test_idle(self):
        Mock().assert_not_called()
"""
        ok, bad = self.check_files({'ok': script, 'bad': script.replace("mock('sent')", "mock('wrong')")})
        self.assertEqual(ok['state'], 'kept')
        self.assertEqual(bad['state'], 'missed')
        self.assertIn('Mock 断言 3 次', self.api('report', **self.record)['html'])
        for side in ('before', 'after'):
            self.assertEqual(ok[side]['mock_checks'], 3)
            self.assertEqual(ok[side]['assertions'], 3)
            self.assertEqual(bad[side]['failed'], 1)
            self.assertIn('test_payload', bad[side]['failures'][0])

    def test_similar_names_and_production_mock_checks_are_not_assertions(self):
        self.write('logic.py', 'from unittest.mock import Mock\ndef action(): Mock().assert_not_called()\n')
        self.git('add', 'logic.py')
        self.git('commit', '-qm', 'business code')
        rows = self.check_files(
            {
                'wrong': """import unittest, logic
class Cases(unittest.TestCase):
    def test_business(self):
        logic.action()
    def test_fake(self):
        class Actor:
            def assert_called_once_with(self, value): pass
        Actor().assert_called_once_with(8)
    def test_valid(self):
        self.assertTrue(True)
"""
            }
        )
        self.assertEqual(rows[0]['problem'], 'no_assert')
        cell = rows[0]['after']
        self.assertEqual((cell['registered'], cell['without_assertion']), (3, 2))
        self.assertNotIn('total', cell)
        html = self.api('report', **self.record)['html']
        self.assertIn('3 个用例中有 2 个未观察到标准断言', html)
        self.assertNotIn('test_business', html)

    def shared_source(self):
        self.write(
            'test_reuse.py',
            """import unittest
class Shared(unittest.TestCase):
    def check_data(self, value):
        self.assertEqual(value, 9)
    def test_stable(self):
        self.assertEqual(9, 9)
""",
        )
        self.write(
            'logic.py',
            """from test_reuse import Shared
def via_business(s):
    s.check_data(9)
def other_case():
    Shared('test_stable').test_stable()
""",
        )
        self.git('add', 'test_reuse.py', 'logic.py')
        self.git('commit', '-qm', 'unchanged helper and implementation')

    def test_only_unchanged_and_direct_testcase_methods_count(self):
        self.shared_source()
        source = """import unittest, test_reuse, logic
class Trial(unittest.TestCase):
    check_data = test_reuse.Shared.check_data
    def test_reuse(self):
        self.check_data(9)
"""
        delegated = source.replace('self.check_data(9)', "test_reuse.Shared('test_stable').test_stable()")
        rows = self.check_files(
            {
                'bound': source,
                'direct': delegated,
                'indirect': source.replace('self.check_data(9)', 'logic.via_business(self)'),
                'other': source.replace('self.check_data(9)', 'logic.other_case()'),
                'wrongcase': delegated.replace("Shared('test_stable')", "Shared('check_data')"),
            }
        )
        for row in rows[:2]:
            self.assertEqual(row['state'], 'kept')
            self.assertEqual(row['after']['shared_checks'], 1)
        for row in rows[2:]:
            self.assertEqual(row['problem'], 'no_assert')
        self.assertIn('复用测试方法中的断言 1 次', self.api('report', **self.record)['html'])

    def test_changing_a_helper_does_not_give_the_selected_file_credit(self):
        self.shared_source()
        helper = self.repo / 'test_reuse.py'
        helper.write_text(helper.read_text().replace('self.assertEqual(value, 9)', 'self.assertTrue(True)'))
        (row,) = self.check_files(
            {
                'changed': """import unittest, test_reuse
class Trial(unittest.TestCase):
    check_data = test_reuse.Shared.check_data
    def test_uses_helper(self):
        self.check_data(9)
"""
            }
        )
        self.assertEqual(row['state'], 'blocked')
        self.assertEqual(row['before']['problem'], 'no_assert')
        self.assertEqual(row['after']['problem'], 'no_assert')

    def test_node_success_without_a_positive_check_is_still_blocked(self):
        self.require_adapter('node')
        self.write(
            'check.test.mjs',
            """import test from 'node:test';
import assert from 'node:assert/strict';
test('valid', () => assert.ok(true));
test('only failure has an assertion', () => {if (1 === 1) return; assert.fail()});
""",
        )
        self.lock(dict(SUITE, path='check.test.mjs', goal='keep'))
        case = self.execute()['run']['rows'][0]
        self.assertEqual(case['problem'], 'no_assert')
        self.assertEqual(case['after']['registered'], 2)
        self.assertEqual(case['after']['without_assertion'], 1)


class PublicDistributionTests(RepoFixture):
    root = '.venv/lib/site-packages'
    source = 'sdk/types/service_account.py'
    second = 'sdk/credentials/model.py'
    signed_bytes = b'class Account: pass\n'

    def setUp(self):
        super().setUp()
        self.anchor = self.write(self.root + '/sdk/__init__.py', 'version = 1\n')
        self.module = self.write(self.root + '/' + self.source, self.signed_bytes.decode())
        self.sibling = self.write(self.root + '/' + self.second, 'count = 4\n')
        self.write(self.root + '/sdk/credentials/live.py', 'TOKEN = "private-marker"\n')
        self.write(self.root + '/sdk/credentials/test.json', '{}')
        self.write(self.root + '/service_account.py', self.signed_bytes.decode())
        self.write(self.root + '/sdk/types/service_account.json', '{}')
        self.write(self.root + '/sdk/credentials/.env', 'private-marker')
        pins = {
            p: (len(f.read_bytes()), digest(f.read_bytes()))
            for p, f in ((self.source, self.module), (self.second, self.sibling))
        }
        anchor = {'sdk/__init__.py': digest(self.anchor.read_bytes())}
        override = patch.multiple(public_modules, ANCHORS=anchor, MODULES=pins)
        override.start()
        self.addCleanup(override.stop)

    def capture(self):
        repo = repository.Repository(self.repo)
        return dependencies.capture(
            repo, {'python': self.root}, [{'engine': 'python'}], repo.baseline('HEAD'), repo.working()
        )

    def test_only_approved_code_bytes_are_visible(self):
        observed = self.capture()
        self.assertEqual(observed.verified_modules, 2)
        self.assertEqual(
            set(observed.packages.files),
            {
                'python/sdk/__init__.py',
                'python/' + self.source,
                'python/' + self.second,
            },
        )
        self.assertFalse(self.repo_reader.permitted(self.root + '/' + self.source))
        self.assertNotIn('private-marker', str(observed.packages.files))
        self.anchor.write_text('version = 2\n')
        self.assertEqual(self.capture().verified_modules, 0)

    def test_untrusted_local_record_and_same_length_tampering_cannot_authorize_a_file(self):
        changed = self.signed_bytes.replace(b'Account', b'Payload')
        self.assertEqual(len(changed), len(self.signed_bytes))
        self.module.write_bytes(changed)
        self.write(self.root + '/sdk-1.dist-info/RECORD', self.source + ',sha256=' + digest(changed) + ',20')
        observed = self.capture()
        self.assertEqual(observed.verified_modules, 0)
        self.assertNotIn('python/' + self.second, observed.packages.files)
        self.assertNotIn('python/' + self.source, observed.packages.files)

    def test_symlink_and_explicit_denials_win_over_a_pin(self):
        self.module.unlink()
        self.module.symlink_to(self.repo / self.root / 'service_account.py')
        self.assertEqual(self.capture().verified_modules, 0)
        self.module.unlink()
        self.module.write_bytes(self.signed_bytes)
        for rule in (
            'Read(' + self.root + '/' + self.source + ')',
            'Read(' + self.root + '/sdk/credentials)',
            'List(' + self.root + '/sdk/credentials)',
        ):
            with self.subTest(rule=rule):
                permissions.save({'allow': [], 'deny': [rule]})
                self.assertEqual(self.capture().verified_modules, 0)
        permissions.save({'allow': [], 'deny': []})
        self.assertEqual(self.capture().verified_modules, 2)

    def test_modified_verified_bytes_invalidate_run_approval(self):
        self.require_adapter()
        self.lock(SUITE)
        approved = self.api('prepare', id=self.key, version=self.plan['sha'], local={'python': self.root})
        self.assertEqual(approved['capture']['runtime']['local']['verified_modules'], 2)
        self.sibling.write_text('count = 0\n')
        with self.assertRaisesRegex(ReviewError, '变更'):
            self.api('run', token=approved['token'], approved=True)


class IsolatedPreparationTests(RepoFixture):
    def setup_cache(self):
        self.require_adapter()
        self.root = '.venv/lib/site-packages'
        self.write(self.root + '/tiny/__init__.py', 'from .value import CONTENT')
        self.write(self.root + '/tiny/value.py', 'CONTENT = 123\n')
        self.write(self.root + '/tiny/__pycache__/value.cpython-314.pyc', 'untrusted')
        self.write(self.root + '/tiny/unused.py', 'raise RuntimeError("must not execute during compilation")')
        self.write(self.root + '/tiny/optional.py', 'this would not compile !')
        self.write(
            'test_tiny.py',
            """import unittest, pathlib, subprocess, sys, tiny.value
class Tiny(unittest.TestCase):
    def test_cache(self):
        self.assertEqual(tiny.value.CONTENT, 123)
        cache = pathlib.Path(tiny.value.__cached__)
        self.assertTrue(cache.is_file())
        self.assertEqual(cache.read_bytes()[4:8], bytes([3,0,0,0]))
        with self.assertRaises(OSError):
            cache.write_bytes(b'unauthorized')
        self.assertFalse(pathlib.Path('/job/.git').exists())
        self.assertEqual(subprocess.check_output([sys.executable, '-I', '-c',
                         'import tiny; print(tiny.CONTENT)'], env={}).strip(), b'123')
""",
        )
        self.lock(dict(SUITE, path='test_tiny.py', goal='keep'))

    def preview(self, **extra):
        return self.api(
            'prepare', id=self.key, version=self.plan['sha'], local={'python': self.root, **extra}
        )

    def test_compilation_is_optional_ephemeral_and_does_not_use_user_caches(self):
        self.setup_cache()
        self.assertEqual(self.preview()['capture']['runtime']['package_sources'], 0)
        pre = self.preview(extended=True)
        runtime = pre['capture']['runtime']
        self.assertEqual(runtime['package_sources'], 4)
        self.assertIn('/adapter/bytecode.py', runtime['commands'][0])
        result = self.api('run', token=pre['token'], approved=True)
        self.assertEqual(result['verdict'], 'passed', result['run']['rows'])
        caches = list((self.repo / self.root).rglob('*.pyc'))
        self.assertEqual(len(caches), 1)
        self.assertEqual(caches[0].read_bytes(), b'untrusted')
        self.assertNotIn(self.root, self.api('standard', id=self.key, version=self.plan['sha'])['json'])

    def test_bad_compiler_stream_cannot_supply_paths_or_be_used_as_results(self):
        self.setup_cache()
        repo = self.repo_reader
        data = dependencies.capture(
            repo,
            {'python': self.root, 'extended': True},
            [{'engine': 'python'}],
            repo.baseline('HEAD'),
            repo.working(),
        )
        env = self.preview(extended=True)['capture']['runtime']
        bad = (
            b'',
            b'../../escape\n',
            b'cpython-314\n\0\0\0\x14bogus',
            b'cpython-314\n' + b'\0' * 16 + b'trailing',
        )
        for raw in bad:
            with (
                self.subTest(raw=raw),
                tempfile.TemporaryDirectory() as temp,
                patch.object(runner, 'invoke', return_value=(0, raw)),
                self.assertRaises(ReviewError),
            ):
                runner._compile_packages(Path(temp), data, env, lambda: None)

    def test_no_invalid_counter_or_skip_can_be_reported_as_passed(self):
        receipt = {'cases': [['sample', 'passed']], 'assertions': 1, 'skipped': 0}
        for key, value in (
            ('mock_checks', 2),
            ('shared_checks', -1),
            ('mock_checks', True),
            ('skipped', False),
            ('without_assertion', True),
            ('without_assertion', 2),
        ):
            with self.subTest(key=key), self.assertRaises(ReviewError):
                runner._observed(SUITE, json.dumps({**receipt, key: value}).encode())
        blocked = runner._observed(
            SUITE, json.dumps({**receipt, 'problem': 'skipped', 'skipped': 1}).encode()
        )
        self.assertEqual(blocked['state'], 'blocked')
        self.assertNotIn('total', blocked)

    def test_many_checks_in_one_case_cannot_cover_another_empty_case(self):
        receipt = {
            'cases': [['busy', 'passed'], ['empty', 'passed']],
            'assertions': 120,
            'skipped': 0,
            'without_assertion': 1,
        }
        observed = runner._observed(SUITE, json.dumps(receipt).encode())
        self.assertEqual(
            observed, {'state': 'blocked', 'problem': 'no_assert', 'registered': 2, 'without_assertion': 1}
        )


if __name__ == '__main__':
    unittest.main()
