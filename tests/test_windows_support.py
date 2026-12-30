"""Windows shell integration: state survives calls in paths containing spaces."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from feiyu import codemap, tools, verification


class ShellPaths(unittest.TestCase):
    def test_windows_paths_use_forward_slashes(self):
        with patch.object(tools.os, 'name', 'nt'):
            self.assertEqual(tools._shell_path(r'C:\Users\Test User\state'),
                             'C:/Users/Test User/state')

    @unittest.skipUnless(os.name == 'nt', 'requires Windows and Git Bash')
    def test_git_bash_preserves_directory_and_environment(self):
        with tempfile.TemporaryDirectory(prefix='feiyu space ') as directory:
            root = Path(directory)
            (root / 'sub dir').mkdir()
            box = tools.Toolbox(root)
            try:
                first = box.run('bash', {'command': "cd 'sub dir'; export FEIYU_PROBE=works"})
                self.assertFalse(first.is_error, first.content)
                second = box.run('bash', {'command': 'printf "%s" "$FEIYU_PROBE"'})
                self.assertFalse(second.is_error, second.content)
                self.assertIn('works', second.content)
                self.assertEqual(Path(box.cwd).resolve(), (root / 'sub dir').resolve())
            finally:
                box.shell_reset()

    @unittest.skipUnless(os.name == 'nt', 'requires Windows and Git')
    def test_codemap_reads_git_inventory_under_windows(self):
        with tempfile.TemporaryDirectory(prefix='feiyu-git-map-') as directory:
            root = Path(directory)
            (root / 'sample.py').write_text('def use_model():\n    return 1\n', encoding='utf-8')
            subprocess.run(['git', 'init', '-q', '-b', 'main'], cwd=root, check=True)
            result = codemap.CodeMap(root).search('use_model', 10)
            self.assertTrue(any(row.get('path') == 'sample.py' for row in result.get('rows', [])), result)

    def test_verification_reads_nested_files_without_git(self):
        with tempfile.TemporaryDirectory(prefix='feiyu-no-git-') as directory:
            root = Path(directory)
            (root / 'src').mkdir()
            source = root / 'src' / 'sample.py'
            source.write_text('value = 1\n', encoding='utf-8')
            first = verification.fingerprint(root, root, {})
            self.assertIsNotNone(first['digest'], first['reason'])
            self.assertEqual(first['files'], 1)
            source.write_text('value = 2\n', encoding='utf-8')
            second = verification.fingerprint(root, root, {})
            self.assertIsNotNone(second['digest'], second['reason'])
            self.assertNotEqual(first['digest'], second['digest'])
