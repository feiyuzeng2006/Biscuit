"""Small, local source index shared by the coding tool and desktop navigator.

Only symbols, token counts and import edges survive parsing. A map is a lead
for the next read, never evidence that the model has read the file.
"""
import ast
from bisect import bisect_left
from collections import Counter, defaultdict, deque
from dataclasses import dataclass
from functools import lru_cache
import math
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import stat
import subprocess
import threading
import time
import warnings

from . import diagnostics, files, navsyntax, permissions
from .verification import _git, _read_safe

MAX_FILES = 2400
MAX_BYTES = 16 * 1024 * 1024
MAX_SOURCE = 320 * 1024
MAX_TERMS = 400_000
_JS = {".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"}
_PY = {".py", ".pyi"}
_LANG = {**dict.fromkeys(_PY, "Python"), **dict.fromkeys(_JS, "JavaScript"),
         ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
         ".java": "Java", ".go": "Go", ".cxx": "C++", ".hh": "C++",
         ".rs": "Rust", ".swift": "Swift", ".c": "C", ".h": "C", ".cc": "C++",
         ".hpp": "C++", ".cpp": "C++", ".cs": "C#", ".rb": "Ruby", ".kt": "Kotlin",
         ".php": "PHP", ".css": "CSS", ".html": "HTML", ".vue": "Vue", ".svelte": "Svelte",
         ".sh": "Shell", ".lua": "Lua", ".sql": "SQL", ".scala": "Scala", ".dart": "Dart"}
_SKIP = files.IGNORE_DIRS | {"vendor", "target", "coverage", "out", "site-packages", "test-results",
                             "releases", "release", "generated", "third_party", "Pods"}
_WORD = re.compile(r"[A-Za-z0-9_$]+|[\u3400-\u9fff]+")
_CAMEL = re.compile(r"[A-Z]+(?=[A-Z][a-z]|$)|[A-Z]?[a-z]+|[0-9]+|[A-Z]+")
_TEST = re.compile(r"(?:^|/)(?:tests?|specs?|__tests__)/|(?:^|/)test_|[._-](?:spec|test)\.", re.I)
_AUXILIARY = re.compile(r"(?:^|/)(?:dev|evals?|examples?|fixtures?|benchmarks?|demos?)/", re.I)
_DECL = re.compile(r"^\s*(?:(?:export|default|pub|private|public|static|async|final|abstract|inline|open)\s+)*"
                   r"(?:class|interface|enum|struct|type|trait|record|function\s*\*?|fn|def|func(?:\s+\([^)]*\))?|"
                   r"const|let|var|fun|(?:int|void|bool|float|double|string|char)\s*\*?)\s+([\w$]+)")
# Limit import matches to local paths. Package aliases and dynamic values are
# deliberately left unresolved instead of guessing from similar filenames.
_IMPORT = re.compile(r"""(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["'](\.{1,2}/[^'"\r\n]{1,400})["']""")
_STOP = frozenset("the in for to of an from a is or as by this how what which where does on and with".split())
# Bilingual projects often pair a Chinese interface with English identifiers.
# Apply these hints only to symbol and path matches, keeping the literal query.
_GLOSSARY = {
    "模型": "model models provider providers", "配置": "config settings", "密钥": "key keys",
    "权限": "permission permissions access", "用户": "user", "登录": "login signin", "验证": "verify verification",
    "订阅": "subscription subscriptions", "授权": "auth oauth", "账户": "account accounts",
    "文件": "file files", "读取": "read", "写入": "write", "打开": "open", "保存": "save store",
    "定位": "find", "依赖": "dependencies imports", "检索": "search", "搜索": "search",
    "预览": "preview", "取消": "cancel", "中断": "interrupt", "工具": "tool tools",
    "调用": "call", "任务": "task", "进程": "process", "并发": "parallel", "界面": "ui",
    "日志": "log", "缓存": "cache", "会话": "session", "历史": "history", "终端": "terminal",
    "超时": "timeout", "重试": "retry", "上下文": "context", "压缩": "compact compress", "索引": "index",
    "测试": "test", "请求": "request", "工作区": "workspace", "解析": "parse", "编辑": "edit",
    "桌面": "desktop", "更新": "update updates updater", "安装": "install installer", "下载": "download",
    "查找": "find search lookup", "目录": "directory folder", "分支": "branch", "变更": "change diff",
    "退出": "exit logout signout", "设置": "settings preferences",
    "错误": "error", "异常": "exception error", "用量": "usage", "路由": "route router",
    "翻译": "translate translation", "连接": "connection connect", "执行": "run execute",
    "消息": "message messages",
    "数据库": "db database", "查询": "query", "存储": "store storage", "删除": "delete remove",
}


@lru_cache(maxsize=8192)
def _split(word):
    if len(word) > 96:
        return ()
    if ord(word[0]) > 127:
        return tuple(word[n:n+2] for n in range(len(word)-1)) or (word,)
    value = word.lower()
    parts = [part.lower() for part in _CAMEL.findall(word) if len(part) > 1]
    return (value, *[part for part in parts if part != value])


def _terms(text, *, cache=True):
    split = _split if cache else _split.__wrapped__
    for word in _WORD.findall(text):
        if len(word) > 96:
            if ord(word[0]) > 127:
                # Long passages have little reuse. Never retain them or all
                # their bigrams as keys/values of the process-wide LRU cache.
                yield from (word[n:n+2] for n in range(len(word)-1))
            continue
        for token in split(word):
            if len(token) > 1 and token not in _STOP:
                yield token


def _variants(word):
    if word in _GLOSSARY:
        return _GLOSSARY[word].split()
    # A singular search often refers to a plural module or collection.
    if len(word) < 3 or not word.isascii() or not word.isalpha():
        return ()
    forms = {word + "s"}
    if word.endswith("s") and not word.endswith("ss"):
        forms.add(word[:-1])
    if word.endswith("ies"):
        forms.add(word[:-3] + "y")
    if word.endswith("y"):
        forms.add(word[:-1] + "ies")
    return sorted(forms)


def _python(source, path):
    # Indexing is a background read. Do not print syntax warnings from a
    # project's literals into the user's terminal or desktop backend log.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SyntaxWarning)
        warnings.simplefilter("ignore", DeprecationWarning)
        tree = ast.parse(source)
    symbols, edges = [], []
    directory = posixpath.dirname(path)
    # Keep nested declarations searchable but show module declarations and
    # class members first in the project overview.
    outer = set(tree.body)
    members = {method for cls in tree.body if isinstance(cls, ast.ClassDef) for method in cls.body}
    priority = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            symbols.append((node.lineno, node.name))
            priority[node.lineno] = 0 if node in outer else 1 if node in members else 2
        if isinstance(node, ast.Import):
            edges.extend((alias.name.replace(".", "/"), node.lineno) for alias in node.names)
        if isinstance(node, ast.ImportFrom):
            base = (node.module or "").replace(".", "/")
            if node.level:
                base = posixpath.normpath(posixpath.join(directory, "../" * (node.level - 1), base))
            if node.module:
                edges.append((base, node.lineno))
            edges.extend((posixpath.join(base, alias.name), node.lineno) for alias in node.names)
    qualified = {}
    for cls in tree.body:
        if isinstance(cls, ast.ClassDef):
            for method in cls.body:
                if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    qualified.setdefault((cls.name + "." + method.name).casefold(), (method.lineno, method.name))
    return sorted(symbols), edges, priority, qualified


@dataclass
class Document:
    stamp: tuple
    language: str
    symbols: list
    edges: list
    counts: Counter
    lines: dict
    names: dict
    path_tokens: set
    test: bool
    priority: dict
    identifiers: list


def _document(path, stamp, raw):
    if b"\0" in raw:
        return None
    source = raw.decode("utf-8-sig", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    ext = posixpath.splitext(path)[1].lower()
    symbols, edges, priority, qualified, fallback = [], [], {}, {}, True
    if ext in _PY:
        try:
            symbols, edges, priority, qualified = _python(source, path)
            fallback = False
        except (SyntaxError, RecursionError, ValueError, OverflowError):
            pass  # keep unfinished edits navigable
    elif ext in navsyntax.GRAMMARS:
        try:
            result = navsyntax.extract(navsyntax.GRAMMARS[ext], path, source)
            if result is not None:
                symbols, edges, priority, qualified = result
                fallback = False
        except (ValueError, OverflowError, RecursionError):
            pass
    counts, lines, names = Counter(), {}, {}
    for n, line in enumerate(source.split("\n"), 1):
        if fallback:
            declaration = _DECL.match(line[:512])
            if (declaration and len(symbols) < 2000 and not
                    re.match(r"^\s+(?:let|var|const)\s+", line)):
                symbols.append((n, declaration[1]))
                priority[n] = int(line[0].isspace())
            if ext in _JS and not line.lstrip().startswith(("//", "*", "/*")):
                for link in _IMPORT.finditer(line[:2000]):
                    target = posixpath.normpath(posixpath.join(posixpath.dirname(path), link[1]))
                    edges.append((target, n))
        if len(lines) < 4000:
            for token in _terms(line[:1024]):
                counts[token] += 1
                lines.setdefault(token, n)
    for n, symbol in symbols[:2000]:
        for token in _terms(symbol):
            names.setdefault(token, (n, symbol))
    for n, symbol in reversed(symbols[:2000]):
        if len(symbol) <= 96:
            if symbol.startswith("_tool_"):
                names[symbol[6:].lower()] = (n, symbol)
            names[symbol.casefold()] = (n, symbol)
    names.update(qualified)
    return Document(stamp, _LANG[ext], symbols[:2000], edges[:1200], counts, lines, names,
                    set(_terms(path)), bool(_TEST.search(path)), priority, sorted(names))


def _paths(root, deadline):
    # Respect Git's ignore rules, even nested ones. Never follow a workspace
    # link, read a special file, or run project hooks for the index.
    if any((p / ".git").exists() for p in (root, *root.parents)):
        try:
            code, raw = _git(root, ["ls-files", "-coz", "--exclude-standard", "--", "."], deadline)
            if code == 0:
                for name in raw.split(b"\0"):
                    if name:
                        yield os.fsdecode(name)
                return
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        raise ValueError("Git 文件清单不可用，请检查工作区后重试。")
    for directory, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in _SKIP)
        for name in sorted(names):
            yield (Path(directory) / name).relative_to(root).as_posix()
        if time.monotonic() >= deadline:
            break


def _preferred(paths, query, check, deadline):
    """Promote explicit filenames from the inventory, never open a search string.

    Preserve the regular traversal for text queries. Keep the temporary list
    bounded even when a non-Git project contains millions of unrelated paths.
    All entries still pass through the same deny, file and size checks.
    """
    if query:
        wanted = query.casefold()
        matches, others = [], []
        budget = 8 * 1024 * 1024
        for name in paths:
            check()
            if name == query:
                yield name
                break
            if wanted in (name.casefold(), posixpath.basename(name).casefold()):
                matches.append(name)
            else:
                others.append(name)
            budget -= 64 + len(name) * 4
            if budget <= 0 or time.monotonic() >= deadline:
                break
        yield from matches
        yield from others
    yield from paths


def _links(docs):
    # Resolve against indexed local files only. A Python module and an ES
    # module can have the same stem. Ambiguous targets get no guessed edge.
    lookup = {}
    def add(group, alias, path):
        key = (group, alias)
        lookup[key] = path if lookup.get(key, path) == path else None

    for path, doc in docs.items():
        stem, ext = posixpath.splitext(path)
        leaf, directory = posixpath.basename(stem), posixpath.dirname(stem)
        if ext in _PY:
            add("py", stem, path)
            if leaf == "__init__":
                add("py", directory, path)
        elif ext in _JS:
            add("js", stem, path)
            if leaf == "index":
                add("js", directory, path)
            alternate = {".ts": ".js", ".tsx": ".js", ".mts": ".mjs", ".cts": ".cjs"}.get(ext)
            if alternate:
                add("ts", stem + alternate, path)
        elif ext == ".rs":
            add("rs", directory if leaf == "mod" else stem, path)
        elif ext == ".java":
            add("java", path, path)
            for prefix in ("src/main/java/", "src/test/java/", "src/"):
                if path.startswith(prefix):
                    add("java", path[len(prefix):], path)
                    break

    imports, users = {p: {} for p in docs}, {p: {} for p in docs}
    for path, doc in docs.items():
        for spec, line in doc.edges:
            spec = posixpath.normpath(spec)
            if doc.language == "Python":
                target = lookup.get(("py", spec), lookup.get(("py", "src/" + spec)))
            elif doc.language == "Rust":
                target = lookup.get(("rs", spec))
            elif doc.language == "Java":
                target = lookup.get(("java", spec))
            elif doc.language in ("JavaScript", "TypeScript"):
                target = spec if spec in docs else lookup.get(("js", spec))
                if not target and doc.language == "TypeScript":
                    target = lookup.get(("ts", spec))
            else:
                target = spec if spec in docs else None
            if target and target != path:
                imports[path].setdefault(target, line)
                users[target].setdefault(path, line)
    return imports, users


def _declares(doc, key):
    hit = doc.names.get(key)
    return hit and ("." in key or hit[1].casefold() in (key, "_tool_" + key))


def _rank(docs, words, outgoing, incoming, query):
    # BM25 with separate boosts for definitions and paths. Personalize the
    # graph walk with these lexical matches, not global popularity alone.
    lower = query.casefold()
    identifier = lower.replace("$", "_").isidentifier()
    key = lower.removesuffix("()").replace("::", ".")
    definitions = {p: d.names[key] for p, d in docs.items() if _declares(d, key)}
    if definitions and (not words or key != lower or "." in key or not lower.isascii()):
        # Do not split Class.method, single-letter names or non-ASCII
        # identifiers into unrelated full-text search terms.
        words = [key]
    literal = identifier and len(words) > 1 and any(
        lower in doc.counts or lower in doc.names or lower in doc.path_tokens for doc in docs.values())
    if literal:
        words = [lower]
    hints = {w: _variants(w) for w in words}
    exact_paths = {p for p in docs if lower in (p.casefold(), posixpath.basename(p).casefold())}
    testing = bool({"test", "tests", "spec", "测试"}.intersection(words))
    auxiliary = bool({"dev", "eval", "evals", "example", "demo", "benchmark", "fixture"}.intersection(words))
    n = max(1, len(docs))
    lengths = {p: d.counts.total() for p, d in docs.items()}
    avg = max(1, sum(lengths.values()) / n)
    df = Counter(w for d in docs.values() for w in words
                 if w in d.counts or w in d.path_tokens or w in d.names)
    idf = {w: math.log(1 + (n - df[w] + .5) / (df[w] + .5)) for w in words}
    lexical, locations = {}, {}
    for path, doc in docs.items():
        score, strongest, matches = 0., 0., 0
        if exact_paths and path not in exact_paths:
            lexical[path] = 0.
            continue
        k = 1.2 * (.35 + .65 * lengths[path] / avg)
        for w in words:
            tf = doc.counts[w]
            aliases = [a for a in hints.get(w, ()) if a in doc.path_tokens or a in doc.names]
            if not tf and w not in doc.path_tokens and w not in doc.names and not aliases:
                continue
            matches += 1
            symbol = doc.names.get(w)
            exact = symbol and symbol[1].lower() in (lower, "_tool_" + lower)
            bonus, hint = max(((4 * (a in doc.path_tokens) + 2 * (a in doc.names), a)
                               for a in aliases), default=(0, ""))
            if w not in _GLOSSARY and (symbol or w in doc.path_tokens):
                bonus = 0
            value = idf[w] * (2.2 * tf / (tf + k) + (3.4 if symbol else 0) + bonus
                              + (3 if w in doc.path_tokens else 0) + (9 if exact else 0))
            if value > strongest:
                strongest = value
                locations[path] = symbol or doc.names.get(hint) or (doc.lines.get(w, 1), "")
            score += value
        if identifier and not literal and len(lower) >= 3 and not matches:
            # Prefix completion while typing. A sorted symbol table avoids
            # rescanning every identifier for each keystroke.
            pos = bisect_left(doc.identifiers, lower)
            if pos < len(doc.identifiers) and doc.identifiers[pos].startswith(lower):
                score = 2.
                locations[path] = doc.names[doc.identifiers[pos]]
        if not score and len(lower) >= 2 and lower in path.casefold():
            score = 3.
            locations[path] = (1, "")
        if doc.test and not testing:
            score *= .45
        if _AUXILIARY.search(path) and not auxiliary:
            score *= .53
        if path in exact_paths:
            score += 100 + (150 if query == path else 0)
            locations[path] = (1, "")
        elif path in definitions:
            locations[path] = definitions[path]
        lexical[path] = score * (1 + matches / max(1, len(words))) if query else (0.22 if doc.test else 1.)
    total = sum(lexical.values())
    if not total:
        return [], locations
    seeds = {p: v / total for p, v in lexical.items()}
    rank = seeds
    for _ in range(8):
        step = {p: .38 * v for p, v in seeds.items()}
        rest = 0.
        for path, value in rank.items():
            links, refs = outgoing[path], incoming[path]
            weight = len(links) + .55 * len(refs)
            if not weight:
                rest += .62 * value
                continue
            share = .62 * value / weight
            for to in links:
                step[to] += share
            for to in refs:
                step[to] += .55 * share
        rank = {p: v + rest * seeds[p] for p, v in step.items()}
    if query:
        scores = {p: .76 * seeds[p] + .24 * rank[p] for p in docs if lexical[p] > 0}
    else:
        # A good starting point has a useful two-sided neighbourhood.
        scores = {p: v * (1 + min(3, len(outgoing[p]), len(incoming[p])) / 2)
                  * (.35 if docs[p].test or _AUXILIARY.search(p) else 1)
                  * (.35 if p.endswith("__init__.py") else 1) for p, v in rank.items()}
    return sorted(scores, key=lambda p: (p not in definitions, -scores[p], p)), locations


class CodeMap:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.lock = threading.Lock()
        self.docs = {}
        self.imports = self.users = {}
        self.partial = False
        self.branch = ""

    def _refresh(self, check, preferred="", symbol=""):
        if self.root == Path.home().resolve() or self.root.parent == self.root:
            raise ValueError("请打开具体项目文件夹，再查看代码关系。")
        deadline = time.monotonic() + 6
        deny = [rule for rule in permissions.load()["deny"] if isinstance(rule, str)]
        docs, size, terms, partial = {}, 0, 0, False
        probes = None
        for name in _preferred(_paths(self.root, deadline), preferred, check, deadline):
            if time.monotonic() >= deadline:
                partial = True
                break
            full = len(docs) >= MAX_FILES or terms >= MAX_TERMS
            if full:
                # An exact identifier can be just outside the indexed set.
                # Screen a bounded tail, sharing the original byte/time limits.
                # Keep only the first verified definition, never a text mention.
                partial = True
                if probes is None:
                    if not symbol or any(_declares(d, symbol) for d in docs.values()):
                        break
                    probes = 0
                if probes >= MAX_FILES or size >= MAX_BYTES:
                    break
            check()
            if (len(name) > 512 or not name.isprintable() or "\\" in name or ":" in name
                    or posixpath.splitext(name)[1].lower() not in _LANG
                    or name.endswith((".min.js", ".min.css", ".bundle.js"))
                    or any(part.startswith(".") or part in _SKIP for part in PurePosixPath(name).parts)
                    or PurePosixPath(name).is_absolute() or permissions.DENY_PATHS.search(name)
                    or any(permissions.matches(rule, tool, text) for rule in deny
                           for tool in ("read_file", "code_map") for text in (name, str(self.root / name)))):
                continue
            path = self.root / name
            try:
                st = path.lstat()
                if not stat.S_ISREG(st.st_mode):
                    continue
                if st.st_size > MAX_SOURCE or size + st.st_size > MAX_BYTES:
                    partial = True
                    continue
                if full:
                    probes += 1
                size += st.st_size
                stamp = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
                doc = self.docs.get(name)
                if not doc or doc.stamp != stamp:
                    raw, _ = _read_safe(path, MAX_SOURCE, check)
                    if full and symbol.rsplit(".", 1)[-1] not in raw.decode("utf8", "replace").casefold():
                        continue
                    doc = _document(name, stamp, raw)
                if doc:
                    if full:
                        if not _declares(doc, symbol):
                            continue
                        while docs and (len(docs) >= MAX_FILES or terms + len(doc.counts) > MAX_TERMS):
                            terms -= len(docs.popitem()[1].counts)
                        docs[name] = doc
                        break
                    docs[name] = doc
                    terms += len(doc.counts)
            except FileNotFoundError:
                # ls-files includes tracked deletions until the index is updated.
                continue
            except (OSError, ValueError):
                partial = True
        if docs.keys() != self.docs.keys() or any(d is not self.docs[k] for k, d in docs.items()):
            self.imports, self.users = _links(docs)
        self.docs = docs
        self.partial = partial or time.monotonic() >= deadline
        self.branch = ""
        if (self.root / ".git").exists():
            try:
                status, raw = _git(self.root, ["branch", "--show-current"], time.monotonic()+1)
                self.branch = raw.decode("utf-8", "replace").strip()[:140] if not status else ""
            except (OSError, ValueError, subprocess.SubprocessError):
                self.branch = ""

    def _tests(self, start, limit=4):
        # Shortest reverse import paths, bounded to two hops.
        stem = PurePosixPath(start).stem.lower()
        queue = deque([(start, 0)])
        seen, tests = {start}, []
        while queue and len(tests) < limit:
            path, depth = queue.popleft()
            if depth == 2:
                break
            for other in sorted(self.users[path], key=lambda p: (stem not in posixpath.basename(p).lower(), p)):
                if other not in seen:
                    seen.add(other)
                    if self.docs[other].test:
                        tests.append(dict(path=other, line=self.users[path][other], hops=depth+1))
                        if len(tests) == limit:
                            break
                    else:
                        queue.append((other, depth+1))
        return tests

    def search(self, query="", limit=8, check=lambda: None, *, expand=False, focus=""):
        query = (query[:512] if expand else diagnostics.shorten(query)).strip().replace("\\", "/").removeprefix("./")
        frames = diagnostics.frames(query, self.root) if not expand else []
        target = re.fullmatch(r"(.+\.\w+):([1-9]\d{0,7})(?::[1-9]\d*)?", query)
        invalid_location = not target and re.fullmatch(r".+\.\w+:[\d:]*", query)
        requested = target[1] if target else query
        filename = "\n" not in query and posixpath.splitext(requested)[1].lower() in _LANG
        embedded = bool(target and frames and requested != frames[0][0])
        report = not expand and ("\n" in query or (bool(frames) and not target) or
                                 (not filename and (len(query) > 240 or len(query.split()) >= 6)))
        limit = max(1, min(20, limit))
        while not self.lock.acquire(timeout=.1):
            check()
        try:
            check()
            key = query.casefold().removesuffix("()").replace("::", ".")
            symbol = (key if not filename and 3 <= len(key) <= 96 and
                      all(part.replace("$", "_").isidentifier() for part in key.split(".")) else "")
            preferred = requested if filename else ""
            if frames and (report or requested.startswith(("/", "file://")) or requested[1:3] == ":/"):
                preferred = frames[0][0]
            self._refresh(check, preferred, symbol)
            check()
            trace = {}
            if report or (embedded and requested not in self.docs):
                trace = diagnostics.resolve(frames, self.docs)
                # Keep pasted logs out of the process-wide identifier cache.
                scores, loc = diagnostics.rank(self.docs, query, lambda s: _terms(s, cache=False), _AUXILIARY, _GLOSSARY)
                # Broad reports diffuse too much relevance into common dependency
                # hubs. Keep the field evidence and put observed frames first.
                ranked = [*trace, *sorted((p for p in scores if p not in trace and scores[p] > 0),
                                          key=lambda p: (-scores[p], p))]
                loc.update({p: (line, "") for p, line in trace.items()})
            elif target or invalid_location or (filename and "/" in query):
                # A location is a navigation request. A fuzzy match here
                # could open a different file when the requested one is absent.
                wanted = requested.casefold()
                ranked = [] if invalid_location else [
                    p for p in self.docs if wanted in (p.casefold(), posixpath.basename(p).casefold())]
                ranked.sort(key=lambda p: (p != requested, posixpath.basename(p) != requested, p))
                loc = {p: (int(target[2]) if target else 1, "") for p in ranked}
            else:
                phrases = (w for w in _GLOSSARY if len(w) > 2 and w in query)
                words = list(dict.fromkeys([*phrases, *_terms(query, cache=False)]))[:20]
                ranked, loc = _rank(self.docs, words, self.imports, self.users, query)
            rows = []
            for path in ranked[:limit]:
                doc = self.docs[path]
                full = expand and not rows
                def prominence(item):
                    lineno, name = item
                    return (doc.priority.get(lineno, 0), name.startswith("_"), not name[0].isupper(), lineno)
                primary = min(doc.symbols, key=prominence, default=(1, ""))
                line, symbol = loc.get(path, primary)
                if full and focus:
                    line, symbol = next((s for s in doc.symbols if s[1] == focus), (line, symbol))
                used = sorted(self.users[path], key=lambda p: (self.docs[p].test,
                              bool(_AUXILIARY.search(p)) or p.endswith("__init__.py"), -len(self.users[p]), p))
                deps = sorted(self.imports[path], key=lambda p: (p.endswith("__init__.py"),
                              -len(self.users[p]), p))
                shown = sorted(doc.symbols, key=lambda s: (s[0] != line, *prominence(s)))
                count = None if full else 6
                rows.append(dict(path=path, line=line, symbol=symbol[:100], test=doc.test, frame=path in trace,
                                 language=doc.language, count=len(doc.symbols),
                                 symbols=[dict(line=n, name=s[:100]) for n, s in shown[:count]],
                                 imports=[dict(path=p, line=self.imports[path][p]) for p in deps[:count]],
                                 users=[dict(path=p, line=self.users[path][p]) for p in used[:count]],
                                 imported=len(used), dependencies=len(deps),
                                 tests=self._tests(path, MAX_FILES if full else 4)))
            return dict(rows=rows, files=len(self.docs), matches=len(ranked), partial=self.partial,
                        branch=self.branch, links=sum(map(len, self.imports.values())),
                        symbols=sum(len(d.symbols) for d in self.docs.values()),
                        languages=Counter(d.language for d in self.docs.values()).most_common(6))
        finally:
            self.lock.release()


def describe(result):
    rows = result["rows"]
    summary = f"索引 {result['files']} 个源文件，{result['links']} 条静态导入关系"
    if result["partial"]:
        summary += "（仅部分文件）"
    if not rows:
        return summary + "。无匹配，试试 search 或 list_files。"
    lines = [summary + "。候选位置，请用 read_file 核实。"]
    for row in rows:
        hint = "报错位置" if row.get("frame") else row["symbol"]
        lines.append(f"{row['path']}:{row['line']}  {hint}")
        for field, label in (("users", "被引"), ("imports", "依赖"), ("tests", "相关测试")):
            related = [x["path"] + (f":{x['line']}" if field != "imports" else "")
                       for x in row[field][:2]]
            if related:
                lines.append("  " + label + "  " + "、".join(related))
    if result["matches"] > len(rows):
        lines.append(f"共匹配 {result['matches']} 个文件，仅列前 {len(rows)} 个。")
    return "\n".join(lines)[:6000]
