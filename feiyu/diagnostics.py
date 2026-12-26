"""Read stack locations and rank long bug reports against the local source map.

A pasted path can only select a file already admitted by CodeMap. No path here
is opened or resolved against the filesystem, even for URLs and absolute paths.
"""
from collections import Counter, defaultdict
import math
import posixpath
import re

MAX_QUERY = 8192
# Python traces end with the frame that raised. V8, JVM, compiler and test
# diagnostics usually put the offending location first.
_PYTHON = re.compile(r"""File\s+["']([^"'\r\n]{1,512})["'],\s*line\s+([1-9]\d{0,7})\b""")
_LOCATION = re.compile(
    r"""(?:^|[\s("'\x60>\[])((?:file://)?(?:[A-Za-z]:)?[\w$\-./@+~]{1,512}\.[a-zA-Z]\w{0,7})"""
    r"""(?::|\()([1-9]\d{0,7})(?:[:,]\d{1,8})?(?=$|[\s:,.)"'\x60\]])""")
_VENDOR = {"node_modules", "site-packages", "dist-packages", "vendor", "third_party"}
_MARKUP = re.compile(r"\x1b\[[0-9;]*m")
_IDENT = re.compile(r"[a-zA-Z_$][\w$]{1,95}")
_TRIVIAL = frozenset(
    "can could would should must may using i am you we me it this that there their "
    "seen have has had will if do did not no yes just any now found problem issue "
    "expected actual example code result error description report current behavior "
    "but when why my so also steps reproduce new get see into after then following "
    "however during possible does from what was were about being running".split()
)


def shorten(query):
    if len(query) <= MAX_QUERY:
        return query
    # Keep both the report title and the exception at the bottom of a long log.
    return query[:MAX_QUERY // 2] + "\n" + query[-MAX_QUERY // 2 + 1:]


def frames(text, root):
    """Return project-relative hints, most relevant first, with no I/O."""
    python, other = [], []
    root_path = root.as_posix().rstrip("/") + "/"
    clean = _MARKUP.sub("", text.replace("\\", "/"))
    for pattern, output in ((_PYTHON, python), (_LOCATION, other)):
        for match in pattern.finditer(clean):
            path, number = match.groups()
            path = path.removeprefix("file://").removeprefix("./")
            if re.match(r"^/[A-Za-z]:/", path):
                path = path[1:]
            if path.startswith(root_path):
                path = path[len(root_path):]
            elif path.startswith("/") or path[1:3] == ":/":
                # A copied trace may refer to a CI machine. Require the same
                # project directory. Never guess an external frame by basename.
                marker = "/" + root.name + "/"
                if marker not in path:
                    continue
                path = path.rsplit(marker, 1)[1]
            if not path or any(not p or p.startswith(".") or p in _VENDOR for p in path.split("/")):
                continue
            output.append((path, int(number)))
    return [*reversed(python), *other][:48]


def resolve(frames, docs):
    matches = {}
    names = defaultdict(list)
    for path in docs:
        names[posixpath.basename(path)].append(path)
    for name, line in frames:
        if name in docs:
            matches.setdefault(name, line)
        elif len(names[name]) == 1:
            matches.setdefault(names[name][0], line)
    return matches


def rank(docs, query, tokenizer, auxiliary, glossary):
    """Field-weighted BM25. Favor uncommon identifiers in the title and body.

    Bound postings work by selecting at most 96 terms. Only project vocabulary
    contributes. Pasted prose and machine-specific strings have no special trust.
    """
    title = query.splitlines()[0][:400]
    counts = Counter(t for t in tokenizer(query) if t not in _TRIVIAL)
    lead = set(tokenizer(title))
    for word, hints in glossary.items():
        if word in query:
            counts.update(hints.split())
            if word in title:
                lead.update(hints.split())
    code = {s.lower() for s in _IDENT.findall(query) if "_" in s or any(c.isupper() for c in s[1:])}
    terms = set(sorted(counts, key=lambda t: (t not in code, t not in lead, -counts[t], t))[:384])
    freq = Counter()
    lengths = {}
    for path, doc in docs.items():
        lengths[path] = doc.counts.total()
        freq.update((terms & doc.counts.keys()) | (terms & doc.path_tokens) | (terms & doc.names.keys()))
    n = max(1, len(docs))
    avg = max(1, sum(lengths.values()) / n)
    weights = {}
    for term, hits in freq.items():
        idf = math.log1p((n - hits + .5) / (hits + .5))
        salience = 1 + .8 * (term in lead) + .5 * (term in code) + .3 * math.log(min(counts[term], 8))
        weights[term] = idf * salience
    words = set(sorted(weights, key=lambda t: (-weights[t], t))[:96])
    lexical, locations = {}, {}
    for path, doc in docs.items():
        k = 1.2 * (.35 + .65 * lengths[path] / avg)
        score = best = 0.
        hits = (words & doc.counts.keys()) | (words & doc.names.keys()) | (words & doc.path_tokens)
        for word in sorted(hits):
            tf = doc.counts[word]
            symbol = doc.names.get(word)
            exact = symbol and symbol[1].casefold() == word
            value = weights[word] * (2.2 * tf / (tf + k) + (1.65 if exact else .3 if symbol else 0.)
                                     + (1.5 if word in doc.path_tokens else 0.))
            score += value
            if value > best:
                best = value
                locations[path] = symbol or (doc.lines.get(word, 1), "")
        if doc.test:
            score *= .55
        if auxiliary.search(path) or "/extern/" in path:
            score *= .5
        lexical[path] = score
    return lexical, locations
