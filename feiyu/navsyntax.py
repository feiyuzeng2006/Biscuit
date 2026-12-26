"""Optional Tree-sitter extraction for the local navigator.

Only fixed grammars bundled with Biscuit are loaded. There is no project
configuration execution, resolver plugin, language server or network lookup.
"""
from functools import lru_cache
import posixpath
import re

GRAMMARS = {
    ".js": "js", ".jsx": "js", ".cjs": "js", ".mjs": "js",
    ".ts": "ts", ".tsx": "tsx", ".cts": "ts", ".mts": "ts",
    ".go": "go", ".rs": "rust", ".java": "java", ".c": "c", ".h": "cpp",
    ".cc": "cpp", ".cpp": "cpp", ".cxx": "cpp", ".hh": "cpp", ".hpp": "cpp",
}
_JS = {"js", "ts", "tsx"}
_OWNERS = {
    "class_declaration", "abstract_class_declaration", "interface_declaration",
    "class_specifier", "struct_specifier", "record_declaration", "trait_item", "impl_item",
}
_DECLARATIONS = """
    class_declaration abstract_class_declaration interface_declaration enum_declaration
    generator_function_declaration function_declaration method_definition variable_declarator
    type_alias_declaration method_signature abstract_method_signature public_field_definition
    field_definition function_signature method_declaration record_declaration type_spec
    function_item struct_item trait_item union_item enum_item const_item type_item macro_definition
    class_specifier struct_specifier enum_specifier union_specifier function_definition type_definition
""".split()
_IMPORTS = {
    "js": "(import_statement) @link (export_statement source: (string)) @link "
          "(call_expression arguments: (arguments (string))) @link",
    "java": "(import_declaration) @link",
    "rust": "(mod_item) @link",
    "c": "(preproc_include) @link",
}


@lru_cache(maxsize=8)
def _grammar(kind):
    # Keep explicit imports so the frozen backend also contains the bindings.
    try:
        from tree_sitter import Language, Query
        if kind == "js":
            from tree_sitter_javascript import language
        elif kind == "ts":
            from tree_sitter_typescript import language_typescript as language
        elif kind == "tsx":
            from tree_sitter_typescript import language_tsx as language
        elif kind == "go":
            from tree_sitter_go import language
        elif kind == "java":
            from tree_sitter_java import language
        elif kind == "rust":
            from tree_sitter_rust import language
        elif kind == "c":
            from tree_sitter_c import language
        elif kind == "cpp":
            from tree_sitter_cpp import language
        else:
            return None
    except (ImportError, OSError):
        return None
    lang = Language(language())
    kinds = " ".join(f"({n})" for n in _DECLARATIONS if lang.id_for_node_kind(n, True))
    links = _IMPORTS.get("js" if kind in _JS else "c" if kind == "cpp" else kind, "")
    return lang, Query(lang, f"[{kinds}] @decl {links}")


def _text(node, limit=160):
    if node and node.end_byte - node.start_byte <= limit:
        return node.text.decode("utf8", "replace")
    return ""


def _link(node, path):
    directory = posixpath.dirname(path)
    if node.type == "mod_item":
        # 'mod child;' and 'mod child { ... }' mean different things.
        if node.child_by_field_name("body") or node.parent.type != "source_file":
            return ""
        name = _text(node.child_by_field_name("name"))
        if posixpath.basename(path) not in ("main.rs", "lib.rs", "mod.rs"):
            directory = posixpath.splitext(path)[0]
        return posixpath.join(directory, name) if name else ""
    if node.type == "import_declaration":
        spec = _text(node, 512)
        match = re.fullmatch(r"import\s+([\w.]+)\s*;", spec)
        return match[1].replace(".", "/") + ".java" if match else ""
    if node.type == "preproc_include":
        literal = node.child_by_field_name("path")
    elif node.type == "call_expression":
        if _text(node.child_by_field_name("function")) not in ("import", "require"):
            return ""
        literal = node.child_by_field_name("arguments").named_child(0)
    else:
        literal = node.child_by_field_name("source")
    quoted = _text(literal, 404)
    if len(quoted) < 3 or quoted[0] not in "\"'" or quoted[0] != quoted[-1]:
        return ""
    spec = quoted[1:-1]
    if node.type != "preproc_include" and not spec.startswith(("./", "../")):
        return ""
    return posixpath.normpath(posixpath.join(directory, spec))


def _symbol(node):
    name = node.child_by_field_name("name")
    parent = node.parent
    owner = ""
    if node.type == "variable_declarator":
        if parent.type not in ("variable_declaration", "lexical_declaration"):
            return None
        grand = parent.parent
        value = node.child_by_field_name("value")
        if grand.type not in ("program", "export_statement") and (
                not value or value.type not in ("arrow_function", "function_expression")):
            return None
    elif node.type in ("public_field_definition", "field_definition"):
        name = node.child_by_field_name("property") or name
        value = node.child_by_field_name("value")
        if not value or value.type not in ("arrow_function", "function_expression"):
            return None
    elif node.type in ("function_definition", "type_definition"):
        name = node.child_by_field_name("declarator")
        for _ in range(8):
            if not name:
                return None
            if name.type == "qualified_identifier":
                owner = _text(name.child_by_field_name("scope"))
                name = name.child_by_field_name("name")
                break
            inner = name.child_by_field_name("declarator")
            if not inner:
                break
            name = inner
    elif node.type == "method_declaration" and (receiver := node.child_by_field_name("receiver")):
        match = re.search(r"(\w+)(?:\[[^]]*])?\s*\)$", _text(receiver))
        owner = match[1] if match else ""
    text = _text(name)
    if not re.fullmatch(r"#?[\w$]+", text):
        return None
    level = 0
    for _ in range(5):
        if parent is None:
            break
        if parent.type in _OWNERS:
            owner = _text(parent.child_by_field_name("type" if parent.type == "impl_item" else "name"))
            break
        if parent.type in ("statement_block", "block", "compound_statement"):
            level = 2
            break
        parent = parent.parent
    return name.start_point.row + 1, text, owner, (1 if owner else level)


def extract(kind, path, source):
    grammar = _grammar(kind)
    if not grammar:
        return None
    from tree_sitter import Parser, QueryCursor
    lang, query = grammar
    root = Parser(lang).parse(source.encode("utf8")).root_node
    captures = QueryCursor(query).captures(root)
    symbols, edges, priority, qualified = [], [], {}, {}
    for node in sorted(captures.get("decl", ()), key=lambda n: n.start_byte):
        item = _symbol(node)
        if item:
            line, name, owner, level = item
            symbols.append((line, name))
            priority.setdefault(line, level)
            if owner:
                qualified.setdefault((owner + "." + name).casefold(), (line, name))
            if len(symbols) >= 2000:
                break
    for node in sorted(captures.get("link", ()), key=lambda n: n.start_byte):
        spec = _link(node, path)
        if spec:
            edges.append((spec, node.start_point.row + 1))
            if len(edges) >= 1200:
                break
    return symbols, edges, priority, qualified
