"""Compare backend paths with python3 dev/backend-benchmark.py /path/to/source."""
import io
import json
import os
import platform
import random
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

GREP_ARGS = {"regex": "search_needle", "glob": "**/file00.txt", "files_only": True}


def fixture(root):
    root.mkdir()
    for name in ("source", "vendor", "node_modules", "names"):
        (root / name).mkdir()
    for parent in ("source", "vendor", "node_modules"):
        for d in range(160):
            folder = root / parent / f"folder{d:03d}"
            folder.mkdir()
            for f in range(12):
                hit = parent == "source" and d % 31 == 0 and f == 0
                (folder / f"file{f:02d}.txt").write_text(
                    "ordinary line\n" * 45 + ("search_needle\n" if hit else ""), encoding="utf-8")
    for f in range(2400):
        (root / "names" / f"entry{f:04d}.txt").touch()


def paired_rg(before, after):
    worker = """
import json, sys, time
from pathlib import Path
from feiyu.tools import Toolbox

box = Toolbox(Path(sys.argv[1]))
args = json.loads(sys.argv[2])
for line in sys.stdin:
    start = time.perf_counter_ns()
    result = box._tool_search(args)
    elapsed = time.perf_counter_ns() - start
    assert result.summary == "6 个文件", result
    print(elapsed / 1e6, flush=True)
"""
    with tempfile.TemporaryDirectory(prefix="biscuit-rg-paired-") as tmp:
        root = Path(tmp) / "work"
        fixture(root)
        processes = {}
        timings = {"before": [], "after": []}
        rng = random.Random(0)
        try:
            for phase, source in zip(timings, (before, after)):
                env = dict(os.environ, PYTHONPATH=source, PYTHONHASHSEED="0")
                processes[phase] = subprocess.Popen([sys.executable, "-u", "-c", worker, str(root),
                    json.dumps(GREP_ARGS)], cwd=source, env=env, stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE, text=True)
            for i in range(56):
                order = list(timings)
                rng.shuffle(order)
                for phase in order:
                    proc = processes[phase]
                    proc.stdin.write("run\n")
                    proc.stdin.flush()
                    ms = float(proc.stdout.readline())
                    if i >= 5:
                        timings[phase].append(ms)
        finally:
            for proc in processes.values():
                proc.stdin.close()
                proc.wait(timeout=3)
                proc.stdout.close()
    return {phase: {"median_ms": round(statistics.median(values), 3), "min_ms": round(min(values), 3),
                    "samples": len(values), "batch": 1} for phase, values in timings.items()}


if len(sys.argv) == 4 and sys.argv[1] == "--paired-rg":
    print(json.dumps(paired_rg(str(Path(sys.argv[2]).resolve()), str(Path(sys.argv[3]).resolve())), indent=2))
    raise SystemExit(0)
if len(sys.argv) > 2 or sys.argv[1:] == ["--help"]:
    print("Usage: python3 dev/backend-benchmark.py [source] | --paired-rg BEFORE AFTER")
    raise SystemExit(0 if len(sys.argv) == 2 else 2)

source = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]).resolve()
sys.path.insert(0, str(source))
env = dict(os.environ, PYTHONPATH=str(source), PYTHONHASHSEED="0")
samples = {}


def measure(name, work, n=15, batch=1):
    work()
    times = []
    for _ in range(n):
        start = time.perf_counter_ns()
        for _ in range(batch):
            work()
        times.append((time.perf_counter_ns() - start) / (1e6 * batch))
    samples[name] = {"median_ms": round(statistics.median(times), 3),
                     "min_ms": round(min(times), 3), "samples": n, "batch": batch}


for name, options in (
    ("cli_version", ["-m", "feiyu", "--version"]),
    ("import_serve", ["-c", "import feiyu.serve"]),
    ("import_agent", ["-c", "import feiyu.agent"]),
):
    measure(name, lambda: subprocess.run([sys.executable, *options], cwd=source, env=env,
                                         stdout=subprocess.DEVNULL, check=True), n=21)

from feiyu import history, mentions, serve, session, tools

with tempfile.TemporaryDirectory(prefix="biscuit-benchmark-") as tmp:
    root = Path(tmp) / "work"
    fixture(root)
    box = tools.Toolbox(root)
    def list_files():
        result = box._tool_list_files({"pattern": "source/folder031/*.txt"})
        assert result.summary == "12 个文件"
    def grep_python():
        hits, _ = box._scan("search_needle", "**/file00.txt", files_only=True)
        assert len(hits) == 6
    def grep_default():
        assert box._tool_search(GREP_ARGS).summary == "6 个文件"
    def complete():
        assert len(mentions.complete(root, "names/entry239")) == 10
    measure("list_files_narrow", list_files)
    measure("grep_glob_python", grep_python)
    measure("grep_glob_default", grep_default, n=31)
    measure("mention_completion", complete, batch=10)

    session.DIR = str(Path(tmp) / "sessions")
    path = Path(session.folder(root))
    path.mkdir(parents=True)
    long = "中英 mixed payload and code print(value)\n" * 1500
    messages = [{"role": "user", "content": "first question"}] + [
        {"role": "tool", "tool_call_id": str(i), "content": long} for i in range(10)
    ]
    for i in range(45):
        data = dict(id=f"test{i:03d}", title="A conversation", saved_at=i+1, messages=messages)
        file = str(path / (data["id"] + ".json"))
        Path(file).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        session._write_card(file, data)
    def list_sessions():
        assert len(session.listing(root)) == 45
    def load_latest():
        assert session.load(root)["id"] == "test044"
    measure("session_listing", list_sessions, batch=10)
    measure("session_load_latest", load_latest, batch=4)
    for i in range(3):
        Path(session._card_path(str(path / f"test{i:03d}.json"))).unlink()
    measure("session_listing_42_cards_3_legacy", list_sessions, batch=3)
    recent = [{"role": "user", "content": [{"type": "tool_result", "tool_use_id": str(i),
              "content": long}]} for i in range(2600)]
    old = [{"role": "tool", "tool_call_id": str(i), "content": "small"} for i in range(1200)]
    def trim():
        assert history.trim(old + recent, keep_last=len(recent), limit=2000, keep=500) == 0
    measure("history_trim_3800_messages", trim, batch=8)
    event = {"text": "文字 code " * 10, "detail": [{"path": f"src/file{i}.py", "line": i} for i in range(40)]}
    def emit():
        pipe = io.StringIO()
        proto = serve.Protocol(pipe)
        for _ in range(400):
            proto.send("tool_result", **event)
        assert len(pipe.getvalue().splitlines()) == 400
    measure("event_json_400", emit)
    if getattr(box, "lsp", None) is not None:
        box.lsp.close()

print(json.dumps({"python": sys.version.split()[0], "platform": platform.platform(),
                  "feiyu_python_lines": sum(len(p.read_bytes().splitlines()) for p in (source / "feiyu").rglob("*.py")),
                  "metrics": samples}, indent=2))
