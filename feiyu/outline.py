"""Lightweight symbol ranges for read_file."""
import ast
from bisect import bisect_left
from pathlib import Path
import re
import tokenize


_BRACED = {".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".css",
           ".go", ".rs", ".java", ".c", ".cpp", ".h"}
_LITERALS = re.compile(r"""/\*[\s\S]*?\*/|//[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`""")
_SYMBOL = re.compile(r"""
    \b(?:
        (?:class|interface|enum|struct|union|namespace|trait|mod|record|type)\s+(?P<type>[\w$]+) |
        (?:function\s*\*?|fn|func(?:\s*\([^()]*\))?)\s+(?P<func>[\w$]+) |
        (?:const|let|var)\s+(?P<binding>[\w$]+)(?=\s*(?:[:=]|$)) |
        (?:impl(?:\s*<[^>]*>)?)\s+(?P<impl>[\w$]+)
    )""", re.VERBOSE)
_EXPORT = re.compile(r"^\s*export\s*\{([^{}]+)\}", re.MULTILINE)
_METHOD = re.compile(r"([\w$~]+)\s*(?:<[^{};]*>)?\s*\(")
_CONTROL = {"if", "else", "for", "while", "switch", "catch", "with", "match",
            "synchronized", "return", "new", "throw", "sizeof", "await", "yield"}


def outline(path: Path) -> list[str]:
    suffix = path.suffix.lower()
    if suffix in (".py", ".pyi"):
        with tokenize.open(path) as source:
            tree = ast.parse(source.read(), filename=path.name)
        rows = []

        def visit(node, parents):
            if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                parents = (*parents, node.name)
                first = min([node.lineno, *(d.lineno for d in node.decorator_list)])
                rows.append((first, node.end_lineno, ".".join(parents)))
            for child in ast.iter_child_nodes(node):
                visit(child, parents)

        visit(tree, ())
    elif suffix in _BRACED:
        rows = _brace_symbols(path.read_text(encoding="utf-8", errors="replace"), suffix)
    else:
        raise ValueError(f"{suffix or '此文件类型'} 暂不支持代码大纲")
    return [f"{start}–{end}\t{name}" for start, end, name in sorted(rows)]


def _brace_symbols(source, suffix):
    # Keep offsets intact while ignoring braces and declarations inside literals.
    code = _LITERALS.sub(lambda m: re.sub(r"[^\n]", " ", m[0]), source)
    newlines = [m.start() for m in re.finditer("\n", code)]
    def line(pos):
        return bisect_left(newlines, pos) + 1

    rows, braces, names = [], [], []
    if suffix in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"):
        for exported in _EXPORT.finditer(code):
            for item in exported[1].split(","):
                if words := item.split():
                    rows.append((line(exported.start() + len(exported[0]) - len(exported[0].lstrip())),
                                 line(exported.end()), "export " + words[-1]))
    start = parens = 0
    for match in re.finditer(r"[{};()\n]", code):
        pos, token = match.start(), match[0]
        if token in "()":
            parens += 1 if token == "(" else -1
            continue
        header = code[start:pos]
        decl = _SYMBOL.search(header)
        if token == "{":
            name = ""
            if suffix == ".css":
                name = " ".join(header.split())
            elif decl:
                name = decl[decl.lastgroup]
            elif head := _METHOD.search(header):
                if head[1] not in _CONTROL and not re.search(r"[=.,]", header[:head.start()]):
                    name = head[1]
            first = line(start + len(header) - len(header.lstrip()))
            braces.append((first, name, parens))
            if name:
                names.append(name)
            parens = 0
        elif token == "}":
            if braces:
                first, name, parens = braces.pop()
                if name:
                    rows.append((first, line(pos), ".".join(names) if suffix != ".css" else name))
                    names.pop()
        elif parens:
            continue
        elif suffix == ".css":
            if token == "\n":
                continue
        elif decl and (not names or decl.lastgroup != "binding") and (token == ";" or re.search(r"\b(?:const|var|let|type)\b.*[\w$\])'\"0-9]$", header)):
            name = decl[decl.lastgroup]
            first = line(start + len(header) - len(header.lstrip()))
            rows.append((first, line(pos), ".".join([*names, name])))
        elif token == "\n":
            # Preserve split signatures until their opening brace.
            if decl or "(" in header or header.lstrip().startswith(("export ", "@")):
                continue
        start = pos + 1
    return rows
