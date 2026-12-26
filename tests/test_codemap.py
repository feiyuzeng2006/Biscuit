"""The map is a local read-only hint, never a substitute for opening code."""
import json
from pathlib import Path
from queue import Queue
import shutil
import subprocess
import tempfile
import unittest
import warnings
from unittest.mock import Mock, patch

from feiyu import codemap, enabled, permissions, navsyntax
from feiyu.serve import Server
from feiyu.tools import Toolbox


class CodeMapTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.root = self.base / "sample"
        self.root.mkdir()
        for module in (permissions, enabled):
            shim = patch.object(module, "STORE", str(self.base / (module.__name__ + ".json")))
            shim.start()
            self.addCleanup(shim.stop)
        self.index = codemap.CodeMap(self.root)
        self.write("pkg/__init__.py", "")
        self.write("pkg/tasks.py", 'from . import util\n\nclass WorkQueue:\n    def readItem(self): pass\n')
        self.write("pkg/util.py", "def compute_price(tax): return 1 + tax\n")
        self.write("tests/test_tasks.py", "from pkg.tasks import WorkQueue\n")
        self.write("tests/test_helper.py", "# compute_price in tests\n" * 50)

    def write(self, path, text):
        dest = self.root / path
        dest.parent.mkdir(exist_ok=True, parents=True)
        dest.write_text(text, encoding="utf8")
        return dest

    def test_find_definition_affected_import_and_two_hop_test(self):
        results = self.index.search("compute_price")
        row = results["rows"][0]
        self.assertEqual((row["path"], row["symbol"], row["line"]), ("pkg/util.py", "compute_price", 1))
        self.assertEqual(row["users"], [{"path": "pkg/tasks.py", "line": 1}])
        self.assertEqual(row["tests"], [{"path": "tests/test_tasks.py", "line": 1, "hops": 2}])
        row = self.index.search("readItem")["rows"][0]
        self.assertEqual(row["line"], 4)
        self.assertEqual(row["imports"], [{"path": "pkg/util.py", "line": 1}])
        self.assertEqual(self.index.search("work queue")["rows"][0]["symbol"], "WorkQueue")
        self.assertEqual(self.index.search("pkg/tasks.py")["rows"][0]["path"], "pkg/tasks.py")
        self.assertEqual(self.index.search("unmatched_fixture")["rows"], [])
        self.assertEqual(self.index.search()["links"], 2)

    def test_js_ts_and_bilingual_project(self):
        self.write("src/preview.ts", "export function previewFile() {}\n")
        self.write("src/app.tsx", "import { previewFile } from './preview.js';\nexport const App = () => previewFile();")
        self.write("src/routes.js", "const page = require('./app');")
        self.write("src/interface.ts", "export interface Data {}")
        row = self.index.search("文件预览")["rows"][0]
        self.assertEqual(row["path"], "src/preview.ts")
        self.assertEqual(row["users"][0]["path"], "src/app.tsx")
        self.assertEqual(self.index.search("src/app.tsx")["rows"][0]["users"][0]["path"], "src/routes.js")

    def test_prefix_exact_jump_and_nested_definitions(self):
        self.write("src/math.py", "def outer():\n    def inner(): pass\n\ndef subtotal(): pass\n")
        self.write("pkg/price.py", "def compute(): pass\n")
        # The helper comment is a genuine reference. The split terms in
        # pkg/price.py alone must not count as one.
        self.assertEqual([r["path"] for r in self.index.search("compute_price")["rows"]],
                         ["pkg/util.py", "tests/test_helper.py"])
        self.assertEqual(self.index.search("subtot")["rows"][0]["symbol"], "subtotal")
        self.assertEqual(self.index.search(r".\src\math.py:3:15")["rows"][0]["line"], 3)
        self.assertEqual(self.index.search("tasks.py")["matches"], 1)
        home = self.index.search("src/math.py")["rows"][0]
        self.assertEqual([s["name"] for s in home["symbols"]], ["outer", "subtotal", "inner"])
        self.assertEqual(self.index.search("inner")["rows"][0]["line"], 2)

    def test_qualified_methods_short_names_chinese_and_same_stem(self):
        self.write("pkg/util.ts", "export const value = 1;")
        self.write("pkg/client.ts", "import { value } from './util';")
        self.write("pkg/generic.py", "class First:\n    def x(self): pass\n\nclass Second:\n    def x(self): pass\n")
        self.write("pkg/other.py", "def x(): return 1\ndef 计算时间(): pass\ndef Where(): pass\n")
        for query, target, line in (("Second.x", "pkg/generic.py", 5), ("First.x()", "pkg/generic.py", 2),
                                    ("计算时间", "pkg/other.py", 2), ("Where", "pkg/other.py", 3)):
            row = self.index.search(query)["rows"][0]
            self.assertEqual((row["path"], row["line"]), (target, line), query)
        self.assertEqual(self.index.search("x")["matches"], 2)
        self.assertEqual(self.index.search("pkg/tasks.py")["rows"][0]["imports"][0]["path"], "pkg/util.py")
        self.assertEqual(self.index.search("pkg/client.ts")["rows"][0]["imports"][0]["path"], "pkg/util.ts")

    def test_grammar_free_install_can_still_navigate_js(self):
        with patch.object(navsyntax, "_grammar", return_value=None):
            self.test_js_ts_and_bilingual_project()

    @unittest.skipUnless(navsyntax._grammar("tsx") and navsyntax._grammar("ts"), "navigation extra")
    def test_static_links_ignore_comments_strings_and_non_import_calls(self):
        self.write("app/render.tsx", "export const render = () => <p>OK</p>;")
        self.write("app/worker.mts", "export function start() {}")
        self.write("app/decoy.ts", "export class Fake {}")
        self.write("app/editor.ts", """import {
  render
} from
  './render.js';
/*
import './decoy';
class NotHere {}
*/
const help = "require('./decoy')";
const m = import('./worker.mjs');
foo('./decoy');
class Editor {
    static async save<T>(v: T) { return render(); }
}
class Profile {
    save = () => 1;
}
""")
        row = self.index.search("Editor.save")["rows"][0]
        self.assertEqual((row["line"], row["symbol"]), (13, "save"))
        self.assertEqual(self.index.search("Profile.save()")["rows"][0]["line"], 16)
        self.assertEqual({item["path"]: item["line"] for item in row["imports"]},
                         {"app/render.tsx": 1, "app/worker.mts": 10})
        self.assertNotIn("NotHere", [name for _, name in self.index.docs["app/editor.ts"].symbols])

    @unittest.skipUnless(all(navsyntax._grammar(k) for k in ("go", "java", "rust", "c", "cpp")), "navigation extra")
    def test_cross_language_definitions_and_static_edges(self):
        self.write("service.go", "package service\ntype Net struct{}\nfunc (d *Net) Send() {}")
        self.write("src/lib.rs", "pub mod child;\npub mod inline { }\n")
        self.write("src/child/mod.rs", "pub struct View;\nimpl View { pub fn show(){} }")
        self.write("src/inline.rs", "struct Ignored;")
        self.write("src/main/java/com/example/UI.java", "package com.example;\nclass UI { void render(){} }")
        self.write("src/test/java/Other.java", "import com.example.UI;")
        self.write("native/dep.h", "class Counter { void add(){} };")
        self.write("native/demo.cpp", '#include "dep.h"\nint Counter::get() { return 0; }')
        self.write("native/run.c", '#include "dep.h"\nunsigned long timer() { return 0; }')
        for query, target, line in (("Net.Send", "service.go", 3), ("View::show", "src/child/mod.rs", 2),
                                    ("UI.render", "src/main/java/com/example/UI.java", 2),
                                    ("Counter.get", "native/demo.cpp", 2), ("timer", "native/run.c", 2)):
            row = self.index.search(query)["rows"][0]
            self.assertEqual((row["path"], row["line"]), (target, line), query)
        self.assertEqual(self.index.imports["src/lib.rs"], {"src/child/mod.rs": 1})
        self.assertEqual(self.index.imports["src/test/java/Other.java"], {"src/main/java/com/example/UI.java": 1})
        self.assertEqual(self.index.users["native/dep.h"], {"native/demo.cpp": 1, "native/run.c": 1})

    def test_desktop_expands_only_focus_not_ordinary_tool_responses(self):
        self.write("pkg/util.py", "\n".join(f"def calculate_{n}(): pass" for n in range(70)))
        for n in range(11):
            self.write(f"tests/test_links_{n}.py", f"from pkg.util import calculate_{n}")
        compact = self.index.search("pkg/util.py")["rows"][0]
        self.assertEqual((len(compact["symbols"]), len(compact["users"]), len(compact["tests"])), (6, 6, 4))
        detailed = self.index.search("pkg/util.py", expand=True, focus="calculate_59")["rows"][0]
        self.assertEqual((len(detailed["symbols"]), len(detailed["users"]), len(detailed["tests"])), (70, 12, 12))
        self.assertEqual(detailed["line"], 60)
        self.assertEqual(detailed["symbols"][0], {"name": "calculate_59", "line": 60})
        self.assertEqual(detailed["tests"][-1]["hops"], 2)

    def test_reuses_unchanged_files_and_drops_stale_edges(self):
        self.index.search()
        with patch.object(codemap, "_document", wraps=codemap._document) as build:
            self.index.search("WorkQueue")
            build.assert_not_called()
            self.write("pkg/tasks.py", "def other(): pass\n")
            self.assertEqual(self.index.search("other")["rows"][0]["symbol"], "other")
            self.assertEqual(build.call_count, 1)
            self.assertFalse(self.index.search("compute_price")["rows"][0]["users"])
            (self.root / "pkg/tasks.py").unlink()
            self.assertFalse(self.index.search("other")["rows"])

    def test_bounded_and_tolerates_broken_edits(self):
        self.write("scratch.py", "def incomplete(:\n")
        self.write("escape.py", 'def noisy():\n    return "\\p"\n')
        self.write("binary.js", "a\0const hidden = 1")
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            self.assertEqual(self.index.search("incomplete")["rows"][0]["path"], "scratch.py")
            self.assertFalse([w for w in caught if w.category in (SyntaxWarning, DeprecationWarning)])
        self.assertNotIn("binary.js", self.index.docs)
        with patch.object(codemap, "MAX_FILES", 2):
            result = self.index.search()
            self.assertTrue(result["partial"])
            self.assertEqual(result["files"], 2)
        with self.assertRaisesRegex(RuntimeError, "stop"):
            self.index.search(check=Mock(side_effect=RuntimeError("stop")))
        self.assertTrue(self.index.search()["rows"])

    def test_pasted_python_trace_uses_the_innermost_project_frame_and_obeys_deny(self):
        report = ('Traceback (most recent call last):\n'
                  '  File "tests/test_tasks.py", line 1, in test_queue\n'
                  f'  File "{self.root}/pkg/tasks.py", line 4, in readItem\n'
                  '  File "/opt/runtime/site-packages/tasks.py", line 333, in library\n'
                  'ValueError: bad work item')
        result = self.index.search(report)
        self.assertEqual([(r["path"], r["line"]) for r in result["rows"] if r["frame"]],
                         [("pkg/tasks.py", 4), ("tests/test_tasks.py", 1)])
        self.assertNotIn("/opt", codemap.describe(result))
        self.assertIn("pkg/tasks.py:4", codemap.describe(result))
        Path(permissions.STORE).write_text(json.dumps({"deny": ["Read(pkg/tasks.py)"]}))
        after = self.index.search(report)
        self.assertEqual(after["rows"][0]["path"], "tests/test_tasks.py")
        self.assertNotIn("pkg/tasks.py", json.dumps(after))

    def test_v8_and_compiler_frames_never_open_arbitrary_or_ambiguous_locations(self):
        self.write("src/app.ts", "let n = 1;\nthrow Error('oops');\n")
        self.write("other/app.ts", "")
        log = ("RangeError: invalid count\n"
               "    at sum (file:///ci/sample/src/app.ts:2:4)\n"
               "    at setup (src/app.ts:1:1)\n"
               "    at require (node_modules/pkg/tasks.py:222:1)\n")
        for text in [log, r"C:\build\sample\src\app.ts(2,4): error TS1005", "at run (src/app.ts:2:4)"]:
            row = self.index.search(text)["rows"][0]
            self.assertEqual((row["path"], row["line"], row["frame"]), ("src/app.ts", 2, True))
        for path in ["../src/app.ts", "/outside/src/app.ts", "app.ts", "node_modules/util.py"]:
            result = self.index.search("TypeError\n  at run (" + path + ":56:2)")
            self.assertFalse(any(row["frame"] for row in result["rows"]))

    def test_long_logs_keep_the_last_exception_and_do_not_cache_the_paste(self):
        log = "notForCache9876\n" + "foo " * 8000 + '\n  File "pkg/tasks.py", line 4, in readItem\n'
        self.index.search()
        before = codemap._split.cache_info().misses
        row = self.index.search(log)["rows"][0]
        self.assertEqual(codemap._split.cache_info().misses, before)
        self.assertEqual((row["path"], row["line"]), ("pkg/tasks.py", 4))
        result = self.index.search("Failed to calculate a price\n" + "log " * 100 + "\ncompute_price() failed")
        self.assertEqual(result["rows"][0]["path"], "pkg/util.py")

    def test_partial_inventory_probes_for_a_missing_symbol_within_budget(self):
        self.write("zzz/late.py", "class Last:\n    def uniqueSymbol(self): pass\n")
        with patch.object(codemap, "MAX_FILES", 3):
            self.assertEqual(self.index.search()["files"], 3)
            self.assertNotIn("zzz/late.py", self.index.docs)
            for query in ("uniqueSymbol", "Last.uniqueSymbol()", "Last"):
                result = self.index.search(query)
                self.assertTrue(result["partial"])
                self.assertLessEqual(result["files"], 3)
                self.assertEqual(result["rows"][0]["path"], "zzz/late.py")
            self.assertNotIn("zzz/late.py", [r["path"] for r in self.index.search()["rows"]])
            with patch.object(codemap, "MAX_BYTES", 120):
                self.assertNotIn("zzz/late.py", [r["path"] for r in self.index.search("uniqueSymbol")["rows"]])
            Path(permissions.STORE).write_text(json.dumps({"deny": ["Read(zzz/late.py)"]}))
            self.assertNotIn("zzz/late.py", [r["path"] for r in self.index.search("uniqueSymbol")["rows"]])

    def test_exact_location_survives_partial_inventory_and_never_opens_a_namesake(self):
        self.write("zzz/tasks.py", "def other():\n    return True\n")
        with patch.object(codemap, "MAX_FILES", 2):
            self.assertTrue(self.index.search()["partial"])
            self.assertNotIn("zzz/tasks.py", self.index.docs)
            for query in ("zzz/tasks.py:2", r".\zzz\tasks.py:2:1"):
                result = self.index.search(query)
                self.assertTrue(result["partial"])
                self.assertEqual(result["files"], 2)
                self.assertEqual([(r["path"], r["line"]) for r in result["rows"]], [("zzz/tasks.py", 2)])
            self.assertEqual(self.index.search("zzz/tasks.py", expand=True)["rows"][0]["path"], "zzz/tasks.py")
            self.assertFalse(self.index.search("missing/tasks.py:2")["rows"])
            self.assertFalse(self.index.search("missing/tasks.py")["rows"])
            self.assertFalse(self.index.search("tasks.py:0")["rows"])
            Path(permissions.STORE).write_text(json.dumps({"deny": ["Read(zzz/tasks.py)"]}))
            self.assertFalse(self.index.search("zzz/tasks.py:2")["rows"])
            self.assertNotIn("zzz/tasks.py", self.index.docs)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_git_ignored_deleted_and_branch(self):
        subprocess.run(["git", "init", "-q", "-b", "demo"], cwd=self.root, check=True)
        self.write(".gitignore", "nested/*.py\n")
        self.write("nested/secret.py", "def ignored(): pass")
        path = self.write("deleted.py", "def gone(): pass")
        subprocess.run(["git", "add", "--", "deleted.py"], cwd=self.root, check=True)
        path.unlink()
        result = self.index.search()
        self.assertFalse(result["partial"])
        self.assertEqual(result["branch"], "demo")
        self.assertNotIn("nested/secret.py", self.index.docs)
        self.assertFalse(self.index.search("nested/secret.py:1")["rows"])
        self.assertNotIn("deleted.py", self.index.docs)

    def test_hides_forbidden_and_external_files_and_invalidates_after_deny(self):
        self.write(".secret.py", "def private(): pass")
        self.write("node_modules/lib.js", "export let ignored = 123;")
        secret = self.base / "external.py"
        secret.write_text("def leak(): pass")
        try:
            (self.root / "alias.py").symlink_to(secret)
        except OSError:
            pass
        self.assertEqual(self.index.search()["files"], 5)
        Path(permissions.STORE).write_text(json.dumps({"deny": ["Read(pkg/util.py)"]}))
        self.assertEqual(self.index.search()["files"], 4)
        self.assertNotIn("pkg/util.py", self.index.docs)
        self.assertEqual(self.index.search("WorkQueue")["rows"][0]["imports"], [])
        Path(permissions.STORE).write_text(json.dumps({"deny": [
            "Search(pkg/util.py)", f"Read({self.root / 'tests' / 'test_tasks.py'})"]}))
        self.assertEqual(self.index.search()["files"], 3)
        self.assertNotIn("pkg/util.py", self.index.docs)
        self.assertNotIn("tests/test_tasks.py", self.index.docs)
        with patch.object(Path, "home", return_value=self.root):
            with self.assertRaises(ValueError):
                self.index.search()

    def test_tool_is_readonly_and_does_not_mark_files_read(self):
        box = Toolbox(self.root)
        box.on_mutation = Mock()
        result = box.run("code_map", dict(query="readItem", limit=1))
        self.assertFalse(result.is_error, result.content)
        self.assertIn("pkg/tasks.py:4", result.content)
        self.assertIn("tests/test_tasks.py:1", result.content)
        self.assertNotIn("def readItem", result.content)
        box.on_mutation.assert_not_called()
        self.assertTrue(box.run("write_file", {"path": "pkg/tasks.py", "content": "oops"}).is_error)
        self.assertTrue(box.execution.problem("code_map", {"limit": "10"}))
        self.assertTrue(box.execution.problem("code_map", {"root": "/"}))
        self.assertEqual(permissions.verdict("code_map", {"query": "readItem"}), "allow")

    def test_desktop_request_and_denials_never_fall_through_to_prompt(self):
        replies = Queue()
        agent = Mock(toolbox=Toolbox(self.root))
        proto = Mock()
        proto.send.side_effect = lambda kind, **data: replies.put((kind, data))
        server = Server(agent, self.root, None, proto)
        def ask(query="readItem"):
            server._dispatch_in(json.dumps(dict(op="code_map", ticket="find-1", query=query, lane="find")))
            kind, data = replies.get(timeout=3)
            self.assertEqual((kind, data["ticket"]), ("code_map", "find-1"))
            self.assertTrue(server.inbox.empty())
            return data
        self.assertIn("error", ask())
        self.assertFalse(agent.toolbox.code_map.docs)
        server.trusted = True
        self.assertEqual(ask()["rows"][0]["line"], 4)
        report = ask("notForNetwork9876\n" + "x" * 9000 + '\n  File "pkg/tasks.py", line 4, in readItem')
        self.assertTrue(report["rows"][0]["frame"])
        self.assertNotIn("notForNetwork9876", json.dumps(report))
        Path(enabled.STORE).write_text('{"tools":["code_map"]}')
        self.assertIn("error", ask())
        Path(enabled.STORE).unlink()
        Path(permissions.STORE).write_text('{"deny": ["Search(*)"]}')
        self.assertIn("error", ask())
        agent.send.assert_not_called()
