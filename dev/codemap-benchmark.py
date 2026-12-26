"""Repeatable, offline navigation checks for this working tree.

Compares file ranking on identical source tokens against plain BM25. Queries
are public development examples, not hidden evaluation or whole agent tasks.
"""
import argparse
import ast
from collections import Counter
import hashlib
import importlib.metadata
import importlib.util
import json
import math
from pathlib import Path
import shutil
import statistics
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from feiyu.codemap import CodeMap, _terms  # noqa: E402


def baseline(documents, query):
    """Same tokenizer, corpus, k1 and b. No glossary, field boosts or graph."""
    words = set(_terms(query))
    sizes = {p: d.counts.total() for p, d in documents.items()}
    n = len(documents)
    mean = max(1, sum(sizes.values()) / max(n, 1))
    freq = Counter(w for d in documents.values() for w in words if w in d.counts)
    weight = {w: math.log(1 + (n - freq[w] + .5) / (freq[w] + .5)) for w in words}
    scores = {}
    for p, doc in documents.items():
        k = 1.2 * (.35 + .65 * sizes[p] / mean)
        score = sum(weight[w] * 2.2 * doc.counts[w] / (doc.counts[w] + k) for w in words)
        if score:
            scores[p] = score
    return sorted(scores, key=lambda p: (-scores[p], p))[:20]


def metrics(cases, label):
    ranks = [row[label] for row in cases]
    return dict(queries=len(ranks), top1=ranks.count(1), top3=sum(0 < r <= 3 for r in ranks),
                top5=sum(0 < r <= 5 for r in ranks),
                mrr_at_20=round(statistics.mean(1 / r if r else 0 for r in ranks), 4))


def evaluate(root, cases, scope):
    start = time.perf_counter()
    index = CodeMap(root)
    home = index.search()
    cold_ms = (time.perf_counter() - start) * 1000
    hits, times = [], []
    for query, expected, *symbols in cases:
        before = time.perf_counter()
        result = index.search(query, 20)
        times.append((time.perf_counter() - before) * 1000)
        rows = result["rows"]
        def position(paths):
            return next((k for k, path in enumerate(paths, 1) if path in expected), 0)
        hit = dict(query=query, expected_files=expected, top=[r["path"] for r in rows[:3]],
                   map_rank=position(r["path"] for r in rows), bm25_rank=position(baseline(index.docs, query)))
        if symbols:
            target = rows[0] if rows else {}
            # Inspect the physical source for the selected line, independently
            # of the label that the parser emitted.
            lines = (root / target["path"]).read_text(encoding="utf-8").splitlines() if target else []
            line = target.get("line", 0)
            hit["correct_location"] = (hit["map_rank"] == 1 and target["symbol"] == symbols[0]
                                       and (len(symbols) == 1 or symbols[1] == line)
                                       and 0 < line <= len(lines) and symbols[0] in lines[line - 1])
            if len(symbols) > 1:
                hit.update(expected_line=symbols[1], selected_line=line)
        hits.append(hit)
    locations = [h["correct_location"] for h in hits if "correct_location" in h]
    report = dict(scope=scope, note="Offline retrieval only. No model calls or competitor runs.",
                  files=home["files"], imports=home["links"], partial=home["partial"],
                  timings_ms=dict(cold=round(cold_ms, 2), warm_median=round(statistics.median(times), 2),
                                  warm_p95=round(sorted(times)[math.ceil(.95 * len(times))-1], 2)),
                  map=metrics(hits, "map_rank"), bm25=metrics(hits, "bm25_rank"),
                  definitions=dict(queries=len(locations), correct=sum(locations)), cases=hits)
    print(json.dumps(report, indent=2, ensure_ascii=False))


def package_cases(name, root, count):
    """Sample unique public definitions independently of the index or search score."""
    spec = importlib.util.find_spec(name) if name.isidentifier() else None
    if not spec or not spec.origin or not spec.submodule_search_locations:
        raise SystemExit("Choose an installed top-level Python package.")
    package = Path(spec.origin).parent
    definitions = []
    for source in sorted(package.rglob("*.py")):
        rel = source.relative_to(package)
        if source.is_symlink() or not source.resolve().is_relative_to(package.resolve()):
            continue
        file = root / name / rel
        file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, file)
        try:
            tree = ast.parse(file.read_bytes())
        except (ValueError, SyntaxError):
            continue
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and not node.name.startswith("_"):
                definitions.append((node.name, [file.relative_to(root).as_posix()], node.name, node.lineno))
    frequencies = Counter(item[0].casefold() for item in definitions)
    unique = [item for item in definitions if frequencies[item[0].casefold()] == 1]
    if not unique:
        raise SystemExit("No public unique definitions in the chosen package.")
    return sorted(unique, key=lambda item: hashlib.sha256(item[0].encode()).digest())[:count]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", help="Sample public symbols from an installed Python package, offline")
    parser.add_argument("--count", type=int, default=80)
    args = parser.parse_args()
    if args.count < 1:
        parser.error("--count must be positive")
    if not args.package:
        cases = json.loads(Path(__file__).with_name("codemap-cases.json").read_text(encoding="utf-8"))
        return evaluate(ROOT, cases, "Biscuit local development queries")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        cases = package_cases(args.package, root, args.count)
        try:
            version = importlib.metadata.version(args.package)
        except importlib.metadata.PackageNotFoundError:
            version = "Python " + sys.version.split()[0]
        evaluate(root, cases, f"{args.package} {version}, unique public definition queries (SHA-256 order)")


if __name__ == "__main__":
    main()
