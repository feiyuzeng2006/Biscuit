"""Local import hints for the editor. No project imports or dynamic execution."""

import posixpath
import re
from collections import deque
from types import SimpleNamespace

from .. import codemap
from .criteria import CODE, JS
from .repository import is_test

_PY = re.compile(r'^\s*(?:from\s+([.\w]+)\s+import\s+([\w*]+)|import\s+([\w.]+))', re.ASCII)
_PY_TEST = re.compile(rb'\bunittest\b')
_JS_TEST = re.compile(rb"""(?:from\s*|require\s*\(\s*|import\s*)["']node:test["']""")
MAX_SOURCE = 6 * 1024 * 1024


def _references(path, raw):
    doc = SimpleNamespace(language='JavaScript' if path.endswith(JS) else 'Python', edges=[])
    home = posixpath.dirname(path)
    for number, line in enumerate(raw.decode('utf8', 'replace').splitlines(), 1):
        if len(doc.edges) >= 150:
            break
        line = line[:2000]
        if doc.language == 'Python':
            match = _PY.match(line)
            if not match:
                continue
            module, name, imported = match.groups()
            module = module or imported
            rest = module.lstrip('.')
            level = len(module) - len(rest)
            source = rest.replace('.', '/')
            if level:
                source = posixpath.join(home, '../' * (level - 1), source)
            if source:
                doc.edges.append((source, number))
            if name and name != '*':
                doc.edges.append((posixpath.join(source, name), number))
        elif not line.lstrip().startswith(('//', '*', '/*')):
            for match in codemap._IMPORT.finditer(line):
                doc.edges.append((posixpath.join(home, match[1]), number))
    return doc


def graph(snapshot, changes, interrupt):
    """Up to 3 local import hops. The UI labels these as associations, never coverage."""
    docs, suites = {}, []
    priority = set(changes)
    budget = MAX_SOURCE
    for path in sorted(snapshot.files, key=lambda p: (p not in priority, not is_test(p), p)):
        if len(docs) >= 1200 or budget <= 0:
            break
        if not path.endswith(CODE) or len(path) > 240:
            continue
        interrupt()
        data = snapshot.files[path].data[:65536]
        if b'\0' in data:
            continue
        docs[path] = _references(path, data)
        budget -= len(data)
        if (
            is_test(path)
            and len(suites) < 150
            and (_PY_TEST if path.endswith('.py') else _JS_TEST).search(data)
        ):
            suites.append(path)
    edges, _ = codemap._links(docs)
    candidates = []
    remaining = 1400
    for path in suites:
        interrupt()
        seen = {path}
        reaches = []
        queue = deque([(path, 0)])
        while queue and len(seen) < 80:
            here, depth = queue.popleft()
            for dest in sorted(edges[here]):
                if dest in seen:
                    continue
                seen.add(dest)
                if not is_test(dest):
                    reaches.append([dest, depth + 1])
                if depth < 2:
                    queue.append((dest, depth + 1))
                if len(seen) >= 80:
                    break
        if reaches:
            reaches.sort(key=lambda row: (row[0] not in priority, row[1], row[0]))
            candidates.append(
                {'path': path, 'bytes': len(snapshot.files[path].data), 'reaches': reaches[:remaining]}
            )
            remaining -= len(reaches)
            if remaining <= 0:
                break
    return candidates
