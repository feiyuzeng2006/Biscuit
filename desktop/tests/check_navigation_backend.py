"""The shipped backend must resolve class members without a system Python."""
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading

cases = {
    "app.mjs": ("class Editor {\n  save() { return 0; }\n}", "Editor.save", "save"),
    "main.ts": ("interface Window {\n  readonlyTitle(): string;\n}", "Window.readonlyTitle", "readonlyTitle"),
    "main.tsx": ("class Work {\n  render() { return <div/>; }\n}", "Work.render", "render"),
    "timer.c": ("#include <stdlib.h>\nunsigned long timer(void) { return 0; }\n", "timer", "timer"),
    "counter.cpp": ("class Counter {\n  int get() { return 0; }\n};", "Counter.get", "get"),
    "helpers.rs": ("struct Helper; impl Helper {\n pub fn run() {} }", "Helper::run", "run"),
    "service.go": ("package service\nfunc (d *Net) Send() {}", "Net.Send", "Send"),
    "Board.java": ("class Board {\n public void open() {} }", "Board.open", "open"),
    "sample.py": ("class Sample:\n    def 计算(self): pass\n", "Sample.计算", "计算"),
}

with tempfile.TemporaryDirectory(prefix="biscuit-languages-") as temp:
    base = Path(temp)
    project = base / "sample"
    project.mkdir()
    for filename, (source, _, _) in cases.items():
        (project / filename).write_text(source, encoding="utf-8")
    env = dict(os.environ, HOME=temp, USERPROFILE=temp, XDG_CONFIG_HOME=str(base / "config"),
               XDG_STATE_HOME=str(base / "state"), XDG_CACHE_HOME=str(base / "cache"),
               XDG_DATA_HOME=str(base / "data"))
    proc = subprocess.Popen([str(Path(sys.argv[1]).resolve()), "--serve", "--own-window", "-w", str(project)],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env=env, text=True, encoding="utf8")
    replies = queue.Queue()

    def receive():
        for line in proc.stdout:
            row = json.loads(line)
            if row.get("kind") == "code_map":
                replies.put(row)
        replies.put({})

    reader = threading.Thread(target=receive, daemon=True)
    reader.start()
    try:
        for filename, (_, query, symbol) in cases.items():
            print(json.dumps(dict(op="code_map", lane="find", ticket=filename, query=query)),
                  file=proc.stdin, flush=True)
            data = replies.get(timeout=15)
            assert data.get("ticket") == filename and data.get("rows"), (filename, data)
            row = data["rows"][0]
            assert (row["path"], row["line"], row["symbol"]) == (filename, 2, symbol), (query, row)
        log = 'TypeError: test-only-marker\n  at save (app.mjs:2:15)\n  at main (main.ts:2:3)'
        print(json.dumps(dict(op="code_map", lane="find", ticket="diagnosis", query=log)),
              file=proc.stdin, flush=True)
        data = replies.get(timeout=15)
        assert data.get("ticket") == "diagnosis" and "test-only-marker" not in json.dumps(data)
        assert [(r["path"], r["line"]) for r in data["rows"] if r["frame"]] == [("app.mjs", 2), ("main.ts", 2)]
        print("PASS: packaged navigation, stack locations, Python and all eight Tree-sitter grammars")
    finally:
        proc.stdin.close()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        reader.join(2)
        proc.stdout.close()
