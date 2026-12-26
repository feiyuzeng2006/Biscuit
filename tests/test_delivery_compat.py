"""Regression coverage for the delivery inspector, isolated runners and evidence browser."""

import os
from unittest.mock import patch

from feiyu import permissions
from feiyu.delivery import dependencies
from feiyu.delivery.common import ReviewError
from tests.test_delivery import SUITE, RepoFixture


class NodeProcessTests(RepoFixture):
    def test_only_the_node_test_process_counts_assertions(self):
        self.require_adapter('node')
        self.write('value.cjs', 'module.exports = 41;')
        self.write(
            'worker.cjs',
            """
if (process.env.BISCUIT_COUNTER || process.env.NODE_OPTIONS) process.exitCode = 8;
else process.stdout.write(String(require('./value.cjs')));
""",
        )
        self.git('add', 'value.cjs', 'worker.cjs')
        self.git('commit', '-qm', 'initial result')
        self.write('value.cjs', 'module.exports = 42;')
        self.write(
            'child.test.mjs',
            """
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, fork} from 'node:child_process';
import {once} from 'node:events';
test('child output', () => {
  const result = execFileSync(process.execPath, ['worker.cjs'], {encoding:'utf8'});
  assert.equal(result, '42');
});
test('fork has a clean environment', async () => {
  const worker = fork('./worker.cjs', [], {silent:true});
  const [code] = await once(worker, 'exit');
  assert.equal(code, 0);
  assert.equal(process.env.BISCUIT_COUNTER, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
});
""",
        )
        self.lock(dict(SUITE, path='child.test.mjs', selector='child output'))
        result = self.execute()
        row = result['run']['rows'][0]
        self.assertEqual(row['state'], 'fixed', row)
        for side in ('before', 'after'):
            self.assertEqual(row[side]['assertions'], 4)
            self.assertEqual(row[side]['total'], 2)
        self.assertEqual(row['before']['failures'], ['child output'])

    def test_child_assertions_do_not_greenlight_an_empty_case(self):
        self.require_adapter('node')
        self.write(
            'no_assert.test.mjs',
            """
import test from 'node:test';
import {execFileSync} from 'node:child_process';
test('only child asserts', () => execFileSync(process.execPath, ['-e', "require('node:assert').ok(true)"]));
""",
        )
        self.lock(dict(SUITE, path='no_assert.test.mjs', goal='keep'))
        result = self.execute()
        self.assertEqual(result['verdict'], 'blocked')
        self.assertEqual(result['run']['rows'][0]['problem'], 'no_assert')


class LocalEnvironmentTests(RepoFixture):
    python = '.venv/lib/site-packages'
    node = 'ui/node_modules/@sample'

    def setup_python(self):
        self.require_adapter()
        self.dep = self.write(self.python + '/tinydep.py', 'VALUE = 37')
        self.write(
            self.python + '/schedule.py',
            'raise RuntimeError("must never shadow the project")',
        )
        self.write(self.python + '/sitecustomize.py', 'raise SystemExit(42)')
        self.write(self.python + '/unwanted.pth', 'import sys; sys.exit(43)')
        self.write(self.python + '/.env', 'not shared')
        self.write(self.python + '/secrets/hidden.py', 'not shared')
        self.write(self.python + '/direct_url.json', 'not shared')
        self.write(self.python + '/dotenv-link.py', '').unlink()
        (self.repo / self.python / 'dotenv-link.py').symlink_to(self.repo / 'schedule.py')
        os.mkfifo(self.repo / self.python / 'pipe.py')
        self.write(
            'test_dep.py',
            """
import tinydep, os, sys, subprocess, unittest
from pathlib import Path
class Local(unittest.TestCase):
    def test_package(self):
        self.assertEqual(tinydep.VALUE, 37)
        root = Path(tinydep.__file__).parent
        self.assertEqual({p.name for p in root.iterdir()}, {'tinydep.py'})
        self.assertFalse(Path('/job/.venv').exists())
        self.assertFalse(Path('/job/.git').exists())
        with self.assertRaises(OSError):
            Path(tinydep.__file__).write_text('changed')
        self.assertEqual(subprocess.check_output(
            [sys.executable, '-I', '-c', 'import tinydep;print(tinydep.VALUE)'], env={}).strip(), b'37')
        with Path('/var/tmp/isolated').open('x') as f:
            f.write('fresh')
""",
        )
        self.lock(dict(SUITE, path='test_dep.py', goal='keep'))

    def preview(self, **options):
        return self.api('prepare', id=self.key, version=self.plan['sha'], local=options)

    def test_dependencies_are_opt_in_not_project_code_or_shared_requirements(self):
        self.setup_python()
        self.assertEqual(self.execute()['run']['rows'][0]['problem'], 'dependency')
        initial = self.api('standard', id=self.key, version=self.plan['sha'])
        pre = self.preview(python=self.python, extended=True)
        env = pre['capture']['runtime']
        self.assertEqual(env['local']['files'], 1)
        self.assertEqual(env['seconds'], 90)
        result = self.api('run', approved=True, token=pre['token'])
        self.assertEqual(result['verdict'], 'passed', result['run']['rows'])
        self.assertEqual(self.api('standard', id=self.key, version=self.plan['sha']), initial)
        report = self.api(
            'report',
            id=self.key,
            run=result['run']['id'],
            evidence=result['run']['sha'],
        )
        self.assertNotIn(self.python, report['html'])
        self.assertNotIn('tinydep', report['html'])
        self.assertNotIn(self.python, initial['json'])
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'passed')
        self.dep.write_text('VALUE = 38')
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')

    def test_approval_bound_to_exact_inputs_even_if_run_requests_another_directory(
        self,
    ):
        self.setup_python()
        pre = self.preview(python=self.python)
        self.dep.write_text('VALUE = 38')
        with self.assertRaisesRegex(ReviewError, '变更'):
            self.api('run', approved=True, token=pre['token'])
        token = self.prepare()['token']
        v = self.api(
            'run',
            approved=True,
            token=token,
            local={'python': self.python, 'extended': True},
        )
        self.assertEqual(v['verdict'], 'blocked')
        self.assertIsNone(v['run']['runtime']['local'])

    def test_mid_run_dependency_changes_cannot_switch_the_tested_version(self):
        self.setup_python()
        pre = self.preview(python=self.python)
        result = self.service.dispatch(
            {'action': 'run', 'approved': True, 'token': pre['token']},
            progress=lambda event: self.dep.write_text('VALUE = 999') if event['done'] == 1 else None,
        )
        self.assertEqual(result['verdict'], 'stale')
        self.assertEqual(result['run']['rows'][0]['state'], 'kept')

    def test_reject_untrusted_roots_denied_files_and_over_budget_inputs(self):
        self.setup_python()
        (self.repo / 'alias').symlink_to(self.repo / '.venv', target_is_directory=True)
        for value in (
            '../site-packages',
            '/usr/lib/site-packages',
            '.git/site-packages',
            'alias/lib/site-packages',
            'not-a-package',
            [],
            None,
        ):
            with self.subTest(value=value), self.assertRaises(ReviewError):
                self.preview(python=value)
        with patch.object(dependencies, 'MAX_BYTES', 4), self.assertRaises(ReviewError):
            self.preview(python=self.python)
        with self.assertRaises(ReviewError):
            self.preview(node=self.node)
        with self.assertRaises(ReviewError):
            self.preview(extended='true')
        permissions.save({'allow': [], 'deny': ['Read(' + self.python + '/tinydep.py)']})
        with self.assertRaises(ReviewError):
            self.preview(python=self.python)

    def test_node_scope_resolves_esm_and_commonjs_without_other_modules(self):
        self.require_adapter('node')
        self.write(
            self.node + '/time/package.json',
            '{"name":"@sample/time","main":"index.cjs"}',
        )
        self.write(self.node + '/time/index.cjs', 'module.exports = 42')
        self.write('ui/node_modules/unrequested/index.js', 'throw new Error()')
        self.write(
            'test_dep.mjs',
            """
import test from 'node:test';
import {createRequire} from 'node:module';
import value from '@sample/time';
import assert from 'node:assert/strict';
test('package', () => {
  const req = createRequire(import.meta.url);
  assert.equal(value, 42);
  assert.equal(req('@sample/time'), 42);
  assert.throws(() => req.resolve('unrequested'));
});
""",
        )
        self.lock(dict(SUITE, path='test_dep.mjs', goal='keep'))
        self.assertEqual(self.execute()['verdict'], 'blocked')
        pre = self.preview(node=self.node)
        self.assertEqual(pre['capture']['runtime']['local']['files'], 2)
        v = self.api('run', approved=True, token=pre['token'])
        self.assertEqual(v['verdict'], 'passed', v['run']['rows'])


class ChangeInventoryTests(RepoFixture):
    def test_full_review_with_lazy_diff_and_no_unselected_content_in_records(self):
        paths = [f'tests/test_{i:03}.py' for i in range(96)]
        for path in paths:
            self.write(path, 'assert total == 30\n')
        self.git('add', 'tests')
        self.git('commit', '-qm', 'baseline tests')
        for path in paths:
            self.write(path, 'assert total == 90   # private-marker\n')
        preview = self.review()
        diff = preview['plan']['diff']
        self.assertEqual(diff['count'], 96)
        self.assertEqual(diff['attention'], 96)
        self.assertEqual([x['path'] for x in diff['tests']], paths)
        self.assertEqual(len(preview['excerpts']), 6)
        self.assertNotIn(paths[-1], preview['excerpts'])
        token = preview['token']
        for target in ['schedule.py', 'test_schedule.py', '../.git/config', None, []]:
            with self.subTest(target=target), self.assertRaises(ReviewError):
                self.api('excerpt', token=token, path=target)
        with self.assertRaises(ReviewError):
            self.api('excerpt', token='another approval', path=paths[-1])
        details = self.api('excerpt', token=token, path=paths[-1])
        self.assertIn('private-marker', str(details['lines']))
        v = self.api('confirm', token=token, approved=True, review='逐项看过预期')
        with self.assertRaises(ReviewError):
            self.api('excerpt', token=token, path=paths[-1])
        reopened = self.api('open', id=v['entry']['id'])
        self.assertEqual(reopened['plan']['diff'], diff)
        self.assertNotIn('private-marker', str(reopened))
        for stored in (self.base / 'state').rglob('*.json'):
            self.assertNotIn('private-marker', stored.read_text())
        self.require_adapter()
        p = self.api('prepare', id=v['entry']['id'], version=v['plan']['sha'])
        self.assertEqual(p['capture']['change']['tests'], diff['tests'])
        self.assertEqual(self.api('excerpt', token=p['token'], path=paths[-1]), details)
        self.write(paths[-1], 'assert False')
        with self.assertRaises(ReviewError):
            self.api('excerpt', token=p['token'], path=paths[-1])

    def test_changed_read_permissions_and_expiry_invalidate_preview_access(self):
        path = 'tests/test_last.py'
        self.write(path, 'assert total == 90')
        t = self.review()['token']
        with (
            patch('feiyu.delivery.service.time.monotonic', return_value=10**12),
            self.assertRaises(ReviewError),
        ):
            self.api('excerpt', token=t, path=path)
        permissions.save({'allow': [], 'deny': [f'Read({path})']})
        with self.assertRaises(ReviewError):
            self.api('excerpt', token=t, path=path)

    def test_only_in_prose_is_not_a_skip_but_skip_apis_are_flagged(self):
        for path, code in {
            'test_title.py': '# test-only fixture with @unittest.skip("x")\nname = "only local"\n',
            'test_fixture.py': 'case = """@unittest.skipIf(True, "fixture")\nself.skipTest("x")"""\n',
            'title.test.mjs': "test('only important text test.skip()', {skip: false}, () => {});",
            'docs.test.mjs': "/* it.skip('x', fn) */ const code = 'test.only()'; // foo.todo\n",
            'focus.test.mjs': "test.only('selected', () => {});",
            'skip.test.mjs': "test('other', {skip: true}, () => {});",
            'test_windows.py': '@unittest.skipUnless(sys.platform == "win32", "Windows")\n',
            'test_unready.py': '@unittest.expectedFailure\n',
        }.items():
            self.write(path, code)
        diff = self.review()['plan']['diff']
        self.assertEqual(diff['attention'], 4)
        self.assertEqual(
            {r['path'] for r in diff['tests'] if r['level'] == 'added'},
            {'test_title.py', 'test_fixture.py', 'title.test.mjs', 'docs.test.mjs'},
        )


class BlockerDiagnosticsTests(RepoFixture):
    def test_successful_sandbox_version_check_does_not_hide_assertion_failure(self):
        self.require_adapter()
        self.write(
            'test_version.py',
            """import subprocess, unittest
class Version(unittest.TestCase):
    def test_version(self):
        subprocess.check_output(['/usr/bin/bwrap', '--version'])
        self.assertEqual(1, 2)
""",
        )
        self.lock(dict(SUITE, path='test_version.py'))
        row = self.execute()['run']['rows'][0]
        self.assertEqual(row['state'], 'missed')
        self.assertEqual(row['after']['failures'], ['test_version.Version.test_version'])

    def test_no_raw_output_and_no_confusing_nested_execution_with_a_regression(self):
        self.require_adapter()
        cases = {
            'sandbox': """proc = subprocess.run(['/usr/bin/bwrap', '--unshare-user', '--', '/usr/bin/true'],
                              capture_output=True)
        self.assertEqual(proc.returncode, 0)""",
            'metadata': "subprocess.check_output(['git', 'ls-files'])",
            'no_assert': "print('never-store-output')",
            'skipped': "self.skipTest('never-store-skip-reason')",
            'dependency': 'import unknown_package_0043',
            'interface': 'from schedule import unknown_function',
        }
        for problem, body in cases.items():
            self.write(
                f'test_{problem}.py',
                f"""import subprocess, unittest
class Check(unittest.TestCase):
    def test_example(self):
        {body}
""",
            )
        self.lock(*(dict(SUITE, path=f'test_{k}.py', title=k) for k in cases))
        v = self.execute()
        self.assertEqual(v['verdict'], 'blocked')
        for row, problem in zip(v['run']['rows'], cases):
            with self.subTest(problem=problem):
                self.assertEqual(row['state'], 'blocked')
                self.assertEqual(row['problem'], problem)
                for side in ('before', 'after'):
                    self.assertEqual(row[side]['affected'], [f'test_{problem}.Check.test_example'])
        self.assertNotIn('never-store-', str(v))
        html = self.api('report', **self.record)['html']
        self.assertNotIn('Check.test_example', html)

    def test_node_missing_export_local_module_and_package_are_distinct(self):
        self.require_adapter('node')
        self.write('existing.mjs', 'export const present = true;')
        self.git('add', 'existing.mjs')
        self.git('commit', '-qm', 'shared interface')
        for name, source in {
            'interface': './existing.mjs',
            'module': './missing.mjs',
            'dependency': 'missing_package_0043',
        }.items():
            self.write(f'{name}.test.mjs', f"import {{missing}} from '{source}';")
        self.lock(
            *(dict(SUITE, path=f'{k}.test.mjs', title=k) for k in ('interface', 'module', 'dependency'))
        )
        v = self.execute()
        self.assertEqual(v['verdict'], 'blocked')
        self.assertEqual(
            [r['problem'] for r in v['run']['rows']],
            ['interface', 'module', 'dependency'],
        )
