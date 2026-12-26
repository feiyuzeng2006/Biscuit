"""Check the real Git objects and test outcomes, including opt-in isolation boundaries."""

import base64
import os
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

from feiyu import permissions
from feiyu.delivery import history, offline_vm, repository, runner
from feiyu.delivery.common import Cancelled, ReviewError
from tests.test_delivery import SUITE, RepoFixture

PATH = 'tests/test_lookup.py'
ITEM = dict(SUITE, engine='python', path=PATH, goal='keep')


class HistoryTests(RepoFixture):
    def setUp(self):
        super().setUp()
        self.write('approved/nested/source.txt', 'original\n')
        self.write('approved/binary', '').write_bytes(bytes(range(256)))
        self.write('outside/private.txt', 'not part of the reference')
        self.git('add', 'approved', 'outside')
        self.git('commit', '-qm', 'private description not to be exported')
        self.reference = self.git('rev-parse', 'HEAD').decode().strip()
        self.hidden = self.git('rev-parse', 'HEAD:outside/private.txt').decode().strip()
        self.write('approved/nested/source.txt', 'later')
        self.git('add', 'approved')
        self.git('commit', '-qm', 'actual baseline for acceptance')
        self.options = {'commit': self.reference, 'roots': ['approved'], 'tests': [PATH]}

    def capture(self, **edits):
        return history.capture(self.repo_reader, dict(self.options, **edits), [ITEM], True)

    def test_exact_tree_only_including_binary_and_no_host_git_state(self):
        self.git('remote', 'add', 'origin', 'https://example.invalid/private')
        self.git('config', 'credential.helper', 'unrelated')
        self.write('.git/hooks/pre-commit', 'not a fixture')
        index = self.repo / '.git/index'
        original = index.read_bytes()
        self.write('approved/nested/source.txt', 'working tree')
        rev = self.capture()
        self.assertEqual(rev.summary['files'], 2)
        self.assertEqual(rev.summary['objects'], 6)
        job = self.base / 'job'
        job.mkdir()
        rev.materialize(job, lambda: None)

        def git(*args):
            return subprocess.run(['/usr/bin/git', *args], capture_output=True, check=False, cwd=job, env=repository.GIT_ENV)

        self.assertEqual(git('rev-parse', 'HEAD^{commit}').stdout.strip(), self.reference.encode())
        self.assertEqual(git('log', '--format=%H').stdout.splitlines(), [self.reference.encode()])
        expected = self.git('ls-tree', '-r', '--name-only', self.reference, '--', 'approved')
        self.assertEqual(git('ls-files').stdout, expected)
        self.assertEqual(git('ls-tree', '-r', '--name-only', 'HEAD', '--', 'approved').stdout, expected)
        self.assertEqual(git('show', 'HEAD:approved/nested/source.txt').stdout, b'original\n')
        self.assertEqual(git('show', ':approved/binary').stdout, bytes(range(256)))
        self.assertEqual(git('remote').stdout, b'')
        for oid in (self.head, self.hidden, 'HEAD^', 'HEAD:outside/private.txt', 'HEAD:schedule.py'):
            with self.subTest(object=oid):
                self.assertNotEqual(git('cat-file', '-e', oid).returncode, 0)
        self.assertEqual({x.name for x in (job / '.git').iterdir()}, {'HEAD', 'shallow', 'objects', 'refs', 'index'})
        self.assertEqual(index.read_bytes(), original)

    def test_reject_unreviewable_paths_and_non_suite_targets(self):
        for bad in (
            {'commit': 'HEAD'}, {'commit': self.reference[:8]}, {'commit': self.reference + '^'},
            {'commit': self.hidden}, {'commit': None}, {'commit': '0' * 40},
            {'roots': ['.git']}, {'roots': ['.']}, {'roots': ['..']}, {'roots': ['*']},
            {'roots': [':(exclude)outside']}, {'roots': ['/etc']}, {'roots': ['approved', 'approved']},
            {'roots': ['approved/nested']}, {'roots': ['absent']}, {'roots': []},
            {'roots': [None]}, {'roots': 'approved'}, {'tests': []}, {'tests': [PATH, PATH]},
            {'tests': ['some-other-test.py']}, {'guest': ['test_schedule.py']},
            {'extras': True}, {'guest': True},
        ):
            with self.subTest(change=bad), self.assertRaises(ReviewError):
                self.capture(**bad)
        for item in (dict(ITEM, kind='example'), dict(ITEM, engine='node')):
            with self.assertRaises(ReviewError):
                history.capture(self.repo_reader, dict(self.options, guest=[PATH]), [item], True)
        with self.assertRaises(ReviewError):
            history.capture(self.repo_reader, dict(self.options, guest=[PATH]), [ITEM], False)

    def test_stop_before_copying_denied_blobs_or_links(self):
        for rule in ('Read(approved/nested/source.txt)', 'List(approved)', 'Git(cat-file:*)', 'Read(.git)'):
            permissions.save({'allow': [], 'deny': [rule]})
            with self.subTest(rule=rule), self.assertRaises(ReviewError):
                history.capture(repository.Repository(self.repo), self.options, [ITEM], True)
        permissions.save({'allow': [], 'deny': []})
        (self.repo / 'approved/link').symlink_to('nested/source.txt')
        self.git('add', 'approved/link')
        self.git('commit', '-qm', 'symlink')
        with self.assertRaises(ReviewError):
            self.capture(commit=self.git('rev-parse', 'HEAD').decode().strip())
        self.write('other/.env', 'private')
        self.git('add', '-f', 'other/.env')
        self.git('commit', '-qm', 'private')
        with self.assertRaises(ReviewError):
            self.capture(commit=self.git('rev-parse', 'HEAD').decode().strip(), roots=['other'])

    def test_sha256_repository_and_a_literal_top_level_filename(self):
        root = self.base / 'sha256'
        root.mkdir()
        original, self.repo = self.repo, root
        try:
            self.git('init', '-q', '--template=', '--object-format=sha256')
            self.write('two words.txt', 'an exact file')
            self.git('add', '.')
            self.git('commit', '-qm', 'sha256 fixture')
            commit = self.git('rev-parse', 'HEAD').decode().strip()
            request = dict(self.options, commit=commit, roots=['two words.txt'])
            revision = history.capture(repository.Repository(root), request, [ITEM], False)
            isolated = self.base / 'isolated'
            isolated.mkdir()
            revision.materialize(isolated, lambda: None)
            self.repo = isolated
            self.assertEqual(self.git('rev-parse', 'HEAD').decode().strip(), commit)
            self.assertEqual(self.git('show', ':two words.txt'), b'an exact file')
            self.assertEqual(self.git('ls-files'), b'two words.txt\n')
        finally:
            self.repo = original

    def test_bounds_and_corrupt_object_fail_closed(self):
        git = self.repo_reader.git

        def corrupt(*args, **kwargs):
            raw = git(*args, **kwargs)
            return raw.replace(b'original\n', b'tampered\n') if args[0] == 'cat-file' else raw

        with patch.object(self.repo_reader, 'git', corrupt), self.assertRaises(ReviewError):
            self.capture()
        for flag in ('MAX_BYTES', 'MAX_OBJECTS'):
            with patch.object(history, flag, 1), self.assertRaises(ReviewError):
                self.capture()
        with patch.object(self.repo_reader, 'interrupt', side_effect=Cancelled), self.assertRaises(Cancelled):
            self.capture()

    def prepare_fixture(self, nested=False):
        self.require_adapter()
        self.write(PATH, f"""
import os, subprocess, unittest
from pathlib import Path
class Lookup(unittest.TestCase):
    def test_lookup(self):
        ref = subprocess.check_output(['git', 'rev-parse', 'HEAD']).decode().strip()
        self.assertEqual(ref, {self.reference!r})
        self.assertEqual(subprocess.check_output(['git','show',ref+':approved/nested/source.txt']), b'original\\n')
        self.assertNotEqual(subprocess.call(['git','cat-file','-e',{self.hidden!r}]), 0)
        with self.assertRaises(OSError):
            Path('.git/HEAD').write_text('changed')
        self.assertFalse(Path('/dev/kvm').exists())
        self.assertFalse(Path('/tmp/previous-trial').exists())
        Path('/tmp/previous-trial').touch()
        if {nested}:
            import json
            cache = Path(json.__cached__)
            self.assertTrue(cache.is_relative_to('/usr/lib') and cache.is_file())
            with self.assertRaises(OSError):
                cache.write_bytes(b'no changes')
            self.assertNotEqual(os.getuid(), 0)
            self.assertEqual({{s.split(':')[0].strip() for s in Path('/proc/net/dev').read_text().splitlines()[2:]}}, {{'lo'}})
            self.assertEqual(subprocess.call(['bwrap', '--unshare-all', '--die-with-parent',
                '--ro-bind','/usr','/usr','--ro-bind','/lib','/lib','--ro-bind','/lib64','/lib64',
                '--proc','/proc','--dev','/dev','--','/usr/bin/true']), 0)
""")
        self.write('tests/test_default.py', """
import unittest
from pathlib import Path
class Default(unittest.TestCase):
    def test_default(self):
        self.assertFalse(Path('/job/.git').exists())
        self.assertFalse(Path('/dev/kvm').exists())
""")
        self.lock(dict(SUITE, goal='keep', path=PATH),
                  dict(SUITE, title='默认隔离', goal='keep', path='tests/test_default.py'))

    def preview(self, opts):
        return self.api('prepare', id=self.key, version=self.plan['sha'], local=opts)

    def test_scoped_history_is_bound_to_review_and_not_in_exported_standard(self):
        self.prepare_fixture()
        baseline = self.execute()
        self.assertEqual(baseline['run']['rows'][0]['problem'], 'metadata')
        original = self.api('standard', id=self.key, version=self.plan['sha'])
        pre = self.preview({'history': self.options})
        data = pre['capture']['runtime']
        self.assertNotEqual(data['sha'], baseline['run']['runtime']['sha'])
        self.assertEqual(data['seconds'], baseline['run']['runtime']['seconds'])
        result = self.api('run', token=pre['token'], approved=True, local={})
        self.assertEqual(result['verdict'], 'passed', result['run']['rows'])
        self.assertEqual(result['run']['before']['commit'], self.plan['baseline']['commit'])
        self.assertNotEqual(result['run']['before']['commit'], self.reference)
        self.assertEqual(self.api('standard', id=self.key, version=self.plan['sha']), original)
        self.assertNotIn(self.reference, original['json'])
        output = self.api('report', id=self.key, run=result['run']['id'], evidence=result['run']['sha'])['html']
        self.assertIn(data['local']['history']['sha'], output)
        self.assertNotIn(self.reference, output)
        self.assertNotIn('private description', output)
        self.assertNotIn('approved/nested', output)
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'passed')
        permissions.save({'allow': [], 'deny': ['Read(approved/nested/source.txt)']})
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')

    def test_reviewed_scope_cannot_expand_or_follow_another_revision(self):
        self.prepare_fixture()
        pre = self.preview({'history': self.options})
        pre['capture']['runtime']['local']['options']['history']['roots'].append('outside')
        with self.assertRaises(ReviewError), patch.object(runner, 'execute', side_effect=AssertionError):
            self.api('run', approved=True, token=pre['token'])

    def test_lost_permission_for_only_a_historical_path_invalidates_evidence(self):
        self.git('rm', '-q', 'approved/binary')
        self.git('commit', '-qm', 'remove binary before the reviewed baseline')
        self.prepare_fixture()
        control = self.prepare()['capture']
        token = self.preview({'history': self.options})['token']
        self.assertEqual(self.api('run', approved=True, token=token)['verdict'], 'passed')
        permissions.save({'allow': [], 'deny': ['Read(approved/binary)']})
        self.assertEqual(self.prepare()['capture'], control)
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')
        with self.assertRaises(ReviewError):
            self.preview({'history': self.options})

    def test_missing_machine_never_retries_outside_the_sandbox(self):
        self.prepare_fixture(nested=True)
        request = {'history': dict(self.options, guest=[PATH]), 'extended': True}
        with patch.object(offline_vm, 'capture', side_effect=ReviewError('KVM')), \
                patch.object(runner, 'execute', side_effect=AssertionError), self.assertRaises(ReviewError):
            self.preview(request)

    @unittest.skipUnless(os.environ.get('BISCUIT_TEST_KVM') == '1', 'requires an explicit KVM test host')
    def test_nested_sandbox_with_real_unprivileged_guest_and_no_history_next_door(self):
        self.prepare_fixture(nested=True)
        opts = {'history': dict(self.options, guest=[PATH]), 'extended': True}
        pre = self.preview(opts)
        snapshot = pre['capture']['runtime']
        self.assertEqual(snapshot['seconds'], 90)
        self.assertEqual(snapshot['budget'], 540 + 4 * offline_vm.SECONDS)
        item = self.api('run', approved=True, token=pre['token'])
        self.assertEqual(item['verdict'], 'passed', item['run']['rows'])
        self.assertEqual([r['state'] for r in item['run']['rows']], ['kept', 'kept'])
        self.assertEqual(item['run']['rows'][0]['after']['assertions'], 11)
        self.assertEqual(self.api('open', id=self.key)['verdict'], 'passed')
        with patch.object(offline_vm, 'capture', side_effect=ReviewError('KVM')):
            self.assertEqual(self.api('open', id=self.key)['verdict'], 'stale')


class MachineProtocolTests(unittest.TestCase):
    def test_require_one_complete_serial_result(self):
        raw = b'{"problem":"exit"}'
        framed = b'BISCUIT1 ' + base64.b64encode(raw) + b'\r\n'
        self.assertEqual(offline_vm._frame(b'boot\n' + framed + b'stop'), raw)
        for invalid in (b'', raw, framed + framed, b'BISCUIT1 !!!', b'BISCUIT1 '):
            with self.subTest(raw=invalid), self.assertRaises((ValueError, ReviewError)):
                offline_vm._frame(invalid)

    def test_minimal_host_command_excludes_network_disks_and_user_settings(self):
        args = offline_vm._command('boot')
        self.assertIn('--disable-userns', args)
        self.assertEqual(args[args.index('-net') + 1], 'none')
        self.assertIn('-nodefaults', args)
        self.assertIn('-no-user-config', args)
        self.assertTrue({'-fsdev', '-virtfs', '-drive', '-nic', '-hda', '-snapshot'}.isdisjoint(args))
        self.assertNotIn(str(Path.home()), args)

    def test_no_host_fallback_on_guest_timeout_bad_frame_or_cancellation(self):
        from types import SimpleNamespace

        machine = SimpleNamespace(options={}, guest=unittest.mock.Mock())
        for failure, reason in ((TimeoutError(), 'timeout'), (ReviewError('boot'), 'machine')):
            machine.guest.run.side_effect = failure
            with patch.object(runner, 'invoke', side_effect=AssertionError('host retry')):
                trial = runner._once(ITEM, [], 1, lambda: None, machine, machine=(None, None))
            self.assertEqual((trial['state'], trial['problem']), ('blocked', reason))
        machine.guest.run.side_effect = Cancelled
        with self.assertRaises(Cancelled):
            runner._once(ITEM, [], 1, lambda: None, machine, machine=(None, None))
