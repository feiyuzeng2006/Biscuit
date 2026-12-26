"""Issue-to-file retrieval on the repository's fixed SWE-bench Verified IDs.

Read only the *base* archive. Never import repository code, check out a working
tree, evaluate an issue as instructions, send anything to a model or run tests.
Scoring is a separate command; it reads only the paths of the changed files.
This is a localization metric, not a SWE-bench resolution rate.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import math
from pathlib import Path, PurePosixPath
import re
import runpy
import shutil
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from evals import swebench as swe  # noqa: E402
from feiyu.codemap import CodeMap, _LANG, MAX_SOURCE  # noqa: E402

baseline = runpy.run_path(str(ROOT / "dev/codemap-benchmark.py"))["baseline"]


def selection(subset):
    dev, hard = swe.subset(swe.SUBSET_AB), swe.subset(swe.SUBSET_HARD)
    assert len(dev) == 12 and len(hard) == 45 and set(dev) < set(hard)
    return {"ab12": dev, "heldout": [i for i in hard if i not in dev], "hard": hard}[subset]


def inputs(subset, online=False):
    if not online and not swe.CACHE.exists():
        raise SystemExit("Run the fetch command before predicting.")
    rows = {r["instance_id"]: r for r in swe.fetch()}
    for iid in selection(subset):
        row = rows[iid]
        if not (re.fullmatch(r"[-.a-zA-Z0-9_]+/[-.a-zA-Z0-9_]+", row["repo"])
                and re.fullmatch("[0-9a-f]{40}", row["base_commit"])
                and re.fullmatch(r"[-.a-zA-Z0-9_]+", iid)):
            raise ValueError("Invalid archive name")
        yield iid, row["repo"], row["base_commit"], row["problem_statement"]


def fetch(folder, item):
    iid, repo, commit, _ = item
    target = folder / (iid + ".tar.gz")
    if target.exists():
        return
    url = "https://codeload.github.com/" + repo + "/tar.gz/" + commit
    with tempfile.TemporaryDirectory(dir=folder) as stage:
        dest = Path(stage) / "source.tar.gz"
        with urllib.request.urlopen(url, timeout=120) as stream, dest.open("wb") as out:
            while block := stream.read(256 * 1024):
                if out.tell() + len(block) > 64_000_000:
                    raise ValueError("Oversized archive")
                out.write(block)
        with tarfile.open(dest, "r:gz") as archive:
            if not archive.next().name.rstrip("/").endswith("-" + commit):
                raise ValueError("Wrong base archive")
        dest.replace(target)
    print("Fetched", iid, flush=True)


def materialize(archive, commit, root):
    """Only create ordinary source files under a private temporary directory."""
    budget = 96 * 1024 * 1024
    with tarfile.open(archive, "r|gz") as tar:
        for member in tar:
            if not member.isfile() or not 0 < member.size <= MAX_SOURCE:
                continue
            name = PurePosixPath(member.name)
            parts = name.parts
            if (name.suffix.lower() not in _LANG or len(parts) < 2
                    or not parts[0].endswith("-" + commit)
                    or any(p.startswith(".") or ":" in p or "\\" in p for p in parts)
                    or name.is_absolute() or len(member.name) > 600):
                continue
            dest = root.joinpath(*parts[1:])
            budget -= member.size
            if budget < 0:
                raise ValueError("Source budget exceeded")
            dest.parent.mkdir(exist_ok=True, parents=True)
            with tar.extractfile(member) as src, dest.open("xb") as out:
                shutil.copyfileobj(src, out)


def predict(folder, item):
    iid, _, commit, issue = item
    with tempfile.TemporaryDirectory(prefix="biscuit-localize-") as tmp:
        materialize(folder / (iid + ".tar.gz"), commit, Path(tmp))
        index = CodeMap(tmp)
        before = time.perf_counter()
        home = index.search()
        cold = time.perf_counter() - before
        before = time.perf_counter()
        reply = index.search(issue, limit=20)
        query = time.perf_counter() - before
        result = dict(instance_id=iid, base=commit, files=reply["files"], partial=reply["partial"],
                      cold_ms=round(cold * 1000), search_ms=round(query * 1000, 2),
                      map=[row["path"] for row in reply["rows"]], bm25=baseline(index.docs, issue))
        print(iid, home["files"], "files", result["search_ms"], "ms", flush=True)
        return result


def labels(ids):
    # Never cache reference patches. Only old-side paths count as localizable.
    targets = {}
    for n in range(0, swe.TOTAL, swe.PAGE):
        args = dict(dataset=swe.DATASET, config="default", split="test", offset=n, length=swe.PAGE)
        data = swe._get(swe.ROWS_API + "?" + urllib.parse.urlencode(args))
        for item in data["rows"]:
            row = item["row"]
            iid = row["instance_id"]
            if iid in ids:
                targets[iid] = set(re.findall(r"^--- a/([^\r\n\t]+)", row["patch"], re.M))
    if targets.keys() != set(ids):
        raise ValueError("Could not match every reference")
    return targets


def score(predictions, subset):
    ids = selection(subset)
    by_id = {p["instance_id"]: p for p in predictions}
    if set(ids) != by_id.keys() or len(ids) != len(predictions):
        raise ValueError("Predictions do not match the selected set")
    truth = labels(ids)
    counts = {k: Counter() for k in ("map", "bm25")}
    cases = []
    for iid, _, commit, _ in inputs(subset):
        pred = by_id[iid]
        if pred["base"] != commit:
            raise ValueError("Wrong base revision")
        row = dict(instance_id=iid)
        for kind in counts:
            rank = next((i for i, p in enumerate(pred[kind][:20], 1) if p in truth[iid]), 0)
            counts[kind][rank] += 1
            row[kind] = rank
        cases.append(row)
    results = {}
    for kind, freq in counts.items():
        results[kind] = {"top" + str(k): sum(v for r, v in freq.items() if 0 < r <= k)
                         for k in (1, 3, 5, 10, 20)}
        results[kind]["mrr_at_20"] = round(math.fsum(v / r for r, v in freq.items() if r) / len(ids), 4)
    return dict(note="Issue to existing file only. No patch generation or test execution.",
                subset=subset, queries=len(ids), partial=sum(p["partial"] for p in predictions),
                results=results, cases=cases)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("action", choices=("fetch", "predict", "score"))
    ap.add_argument("--subset", choices=("ab12", "heldout", "hard"), default="ab12")
    ap.add_argument("--archives", type=Path)
    ap.add_argument("--predictions", type=Path)
    ap.add_argument("--results", type=Path)
    args = ap.parse_args()
    if args.action != "score" and not args.archives:
        ap.error("fetch and predict require --archives")
    if args.action != "fetch" and not args.predictions:
        ap.error("predict and score require --predictions")
    if args.action == "fetch":
        args.archives.mkdir(parents=True, exist_ok=True)
        with ThreadPoolExecutor(3) as pool:
            list(pool.map(lambda item: fetch(args.archives, item), inputs(args.subset, online=True)))
    elif args.action == "predict":
        items = [predict(args.archives, item) for item in inputs(args.subset)]
        args.predictions.write_text(json.dumps(items, indent=2) + "\n", encoding="utf-8")
    else:
        report = score(json.loads(args.predictions.read_text(encoding="utf-8")), args.subset)
        if args.results:
            args.results.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({k: v for k, v in report.items() if k != "cases"}, indent=2))


if __name__ == "__main__":
    main()
