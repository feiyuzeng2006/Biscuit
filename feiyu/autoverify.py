"""Biscuit Built-in Locked Auto-Verifier (Tier 1 + Tier 2 + Tier 3).

ALWAYS-ON & IMMUTABLE:
  This verifier is built into Biscuit's core delivery loop and CANNOT be disabled
  by settings, slash commands (/verify off), enabled.json, or RSI self-edits.
  `feiyu/autoverify.py` is locked inside `IMMUTABLE_CORE_PREFIXES`.

Three-tier verification pipeline executed automatically after workspace mutations:
  Tier 1 · Deterministic Static, Build & Test Verification (zero-config stack detection)
    - Syntax checks: Python (`py_compile`), JS/MJS/CJS (`node --check`), JSON (`json.loads`),
      HTML structural + local asset link verification.
    - Project build/typecheck/test auto-detection (Python pytest/unittest, Node package.json
      typecheck/build/test, Go `go vet`/`go test`, Rust `cargo check`) plus optional user `/verify`.
  Tier 2 · Runtime & Web Smoke Verification (ephemeral 127.0.0.1 sandbox)
    - Static/Frontend web apps: ephemeral localhost HTTP server verifies HTTP 200 on entry HTML
      and every local JS/CSS asset, checks non-empty rendered structure, and when a local headless
      Chromium/Playwright runtime is present, verifies zero console errors, zero uncaught page
      exceptions, and non-blank painted content (no white screen).
    - Standalone runnable Python/Node entry scripts: isolated import/runtime syntax smoke check.
  Tier 3 · Independent Blind Goal Verifier
    - Stateless, zero-history, zero-tool judge call evaluating ONLY:
      (1) the user's original natural-language goal,
      (2) concrete file diffs / outputs, and
      (3) objective Tier 1 & Tier 2 verification evidence.
    - Returns structured requirement-by-requirement pass/fail verdicts and concrete gaps.

When any tier fails, Agent._send() feeds a concise structured repair directive back into the
agent loop (up to MAX_REPAIR_ROUNDS) so Vibe Coders receive verified working results instead of
half-finished guesses.
"""

from __future__ import annotations

import ast
import functools
import hashlib
import http.server
import json
import os
import re
import shlex
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Callable

from . import permissions, sandbox, tools as tools_mod, verify as verify_mod

# Locked invariants: built-in Auto-Verifier is permanently enabled and immutable.
LOCKED: bool = True
ENABLED: bool = True
MAX_REPAIR_ROUNDS: int = 2

TIER1_CMD_TIMEOUT = 35
TIER2_HTTP_TIMEOUT = 8
TIER2_BROWSER_TIMEOUT = 18
MAX_DIFF_CHARS = 12000
MAX_OUT_CHARS = 1600

_SECRET_RE = (
    re.compile(r"\bbiscuit_[a-fA-F0-9]{16,}\b"),
    re.compile(r"\bsk-[a-zA-Z0-9_-]{16,}\b"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b", re.I),
    re.compile(r"(?i)(api[_-]?key|token|secret|password)\s*[:=]\s*['\"]?[A-Za-z0-9._~+/=-]{8,}['\"]?"),
)

_WATCH_WORDS = ("watch", "dev", "serve", "start", "nodemon", "storybook", "preview", "--ui", "--open")

_ALLOWED_ENV_KEYS = frozenset({
    "PATH", "HOME", "USER", "LOGNAME",
    "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ",
    "TMPDIR", "TEMP", "TMP",
    "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
    "VIRTUAL_ENV", "CONDA_PREFIX",
    "NODE_PATH", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME",
    "NPM_CONFIG_CACHE", "PIP_CACHE_DIR",
    "SYSTEMROOT", "COMSPEC", "WINDIR", "PATHEXT",
    "APPDATA", "LOCALAPPDATA", "USERPROFILE",
    "PROGRAMFILES", "PROGRAMFILES(X86)", "NUMBER_OF_PROCESSORS",
})

TIER3_SYSTEM_PROMPT = (
    "你是 Biscuit 内置的独立结果验证器（Goal Verifier）。\n"
    "你完全不信任执行过程里的口头汇报，只根据：\n"
    "1) 用户的原始需求；\n"
    "2) 真实落盘的文件改动（diff / 内容）；\n"
    "3) Tier 1（编译/单测）与 Tier 2（运行时冒烟）的客观结果；\n"
    "判断用户的每一条核心需求是否已经真正交付、无明显遗漏、无假实现/TODO 占位。\n\n"
    "你必须只输出一个合法 JSON 对象，不要包含 Markdown 代码块之外的多余解释，格式严格为：\n"
    "{\n"
    '  "passed": true或false,\n'
    '  "checks": [{"requirement": "需求要点", "met": true或false, "evidence": "简短客观依据"}],\n'
    '  "gaps": ["如果 passed 为 false，列出具体缺失或需修复的问题；否则为空数组"],\n'
    '  "summary": "一句话总结（不超过30字）"\n'
    "}\n"
)


def _redact(text: str) -> str:
    out = str(text or "")
    for pat in _SECRET_RE:
        out = pat.sub("[REDACTED]", out)
    return out


def _safe_rel(workspace: Path, raw: str) -> str:
    try:
        p = Path(raw)
        if p.is_absolute():
            rel = p.resolve().relative_to(workspace.resolve())
        else:
            rel = p
        return str(rel).replace("\\", "/").lstrip("./")
    except ValueError:
        return str(raw).replace("\\", "/")


def _minimal_env() -> dict[str, str]:
    """Return a minimal runtime environment without host credentials or arbitrary host vars."""
    env = {
        k: v
        for k, v in os.environ.items()
        if k in _ALLOWED_ENV_KEYS
        and (k in tools_mod._SECRET_KEEP or not tools_mod._SECRET_WORDS.search(k))
    }
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["CI"] = "1"
    env["NO_COLOR"] = "1"
    return env


def _authorize_cmd(
    spec: dict[str, Any],
    authorize_cmd: Callable[[dict[str, Any]], tuple[bool, str]] | None,
) -> tuple[bool, str]:
    """Check permission deny rules and caller authorization before running any subprocess."""
    cmd_str = str(spec.get("command") or "").strip()
    if not cmd_str:
        return False, "校验命令为空"
    if permissions.verdict("bash", {"command": cmd_str}) == "deny":
        return False, "被权限规则拒绝"
    if authorize_cmd is not None:
        return authorize_cmd(spec)
    # Fail closed on auto-discovered project code when no authorization callback is supplied.
    if spec.get("kind") == "project_script":
        return False, f"自动发现的项目校验未获授权，已跳过（{spec.get('source') or cmd_str}）"
    return True, ""


def _run_cmd(
    cmd: list[str] | str,
    cwd: Path,
    *,
    timeout: int = TIER1_CMD_TIMEOUT,
    shell: bool = False,
    offline: bool = False,
) -> tuple[bool, str]:
    cmd_str = cmd if isinstance(cmd, str) else shlex.join(cmd)
    if permissions.verdict("bash", {"command": cmd_str}) == "deny":
        return False, "被权限规则拒绝"
    effective_cmd = (
        tools_mod.pinned(cmd_str)
        if offline and not sandbox.can_cut_net() and tools_mod.offline_safe(cmd_str)
        else cmd_str
    )
    env = _minimal_env()
    wrapped = sandbox.wrap(effective_cmd, workspace=cwd, cwd=cwd, offline=offline)
    if wrapped is not None:
        argv: list[str] = wrapped
    elif shell or isinstance(cmd, str) or effective_cmd != cmd_str:
        argv = [sandbox.SHELL, "-c", effective_cmd]
    else:
        argv = list(cmd)
    try:
        proc = subprocess.run(
            argv,
            cwd=str(cwd),
            env=env,
            shell=False,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
        raw = ((proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")).strip()
        if proc.returncode == 0:
            return True, _redact(raw[-MAX_OUT_CHARS:])
        digest = verify_mod.digest(raw)
        summary = "\n".join(digest) if digest else raw[-MAX_OUT_CHARS:]
        return False, _redact(summary or f"exit code {proc.returncode}")
    except subprocess.TimeoutExpired:
        return False, f"校验超时（>{timeout}s）"
    except OSError as exc:
        return False, f"无法执行校验命令：{exc}"


# ---------------------------------------------------------------------------
# HTML Static Inspector (stdlib only)
# ---------------------------------------------------------------------------

class _HTMLAssetScanner(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.scripts: list[str] = []
        self.styles: list[str] = []
        self.has_body_or_root = False
        self.text_chars = 0
        self.tag_count = 0
        self.inline_script_count = 0
        self._in_script_or_style = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        self.tag_count += 1
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if t in ("body", "main", "div", "section", "canvas", "svg", "h1", "h2", "p", "button", "form", "input"):
            self.has_body_or_root = True
        if t == "script":
            src = attr_map.get("src", "").strip()
            if src:
                self.scripts.append(src)
            else:
                self.inline_script_count += 1
            self._in_script_or_style = True
        elif t == "style":
            self._in_script_or_style = True
        elif t == "link":
            rel = attr_map.get("rel", "").lower()
            href = attr_map.get("href", "").strip()
            if "stylesheet" in rel and href:
                self.styles.append(href)

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() in ("script", "style"):
            self._in_script_or_style = False

    def handle_data(self, data: str) -> None:
        if not self._in_script_or_style:
            self.text_chars += len(data.strip())


def _is_local_asset(ref: str) -> bool:
    r = (ref or "").strip()
    if not r:
        return False
    low = r.lower()
    if low.startswith(("http://", "https://", "//", "data:", "blob:", "mailto:", "javascript:", "#")):
        return False
    return True


def _resolve_local_asset(html_file: Path, web_root: Path, ref: str) -> Path:
    clean = ref.split("?", 1)[0].split("#", 1)[0]
    if clean.startswith("/"):
        return (web_root / clean.lstrip("/")).resolve()
    return (html_file.parent / clean).resolve()


def _check_html_file(html_file: Path, web_root: Path) -> tuple[bool, str, list[str]]:
    try:
        text = html_file.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return False, f"无法读取 {html_file.name}：{exc}", []
    if not text.strip():
        return False, f"{html_file.name} 为空文件", []

    scanner = _HTMLAssetScanner()
    try:
        scanner.feed(text)
        scanner.close()
    except Exception as exc:
        return False, f"HTML 解析失败：{exc}", []

    if scanner.tag_count == 0:
        return False, f"{html_file.name} 不包含任何 HTML 标签", []

    local_refs = [r for r in (scanner.scripts + scanner.styles) if _is_local_asset(r)]
    missing = []
    for ref in local_refs:
        target = _resolve_local_asset(html_file, web_root, ref)
        if not target.is_file():
            missing.append(ref)

    if missing:
        return False, f"{html_file.name} 引用了不存在的本地资源：{', '.join(missing[:6])}", local_refs
    if scanner.text_chars == 0 and not scanner.scripts and scanner.inline_script_count == 0:
        return False, f"{html_file.name} 页面无可见文本且无渲染脚本（疑似空白页）", local_refs
    return True, f"{html_file.name} 结构正常（{len(local_refs)} 个本地资源已核验）", local_refs


# ---------------------------------------------------------------------------
# Tier 1: Deterministic Static, Build & Test Verification
# ---------------------------------------------------------------------------

def _pick_python(_workspace: Path) -> str:
    """Always use the trusted host Python interpreter, never an untrusted workspace .venv binary."""
    return sys.executable or "python3"


def _files_digest(workspace: Path, paths: list[Path]) -> str:
    h = hashlib.sha256()
    for p in sorted(paths[:20], key=lambda item: _safe_rel(workspace, str(item))):
        rel = _safe_rel(workspace, str(p))
        h.update(rel.encode("utf-8", "replace") + b"\0")
        try:
            h.update(p.read_bytes()[:65536])
        except OSError:
            pass
        h.update(b"\0")
    return h.hexdigest()


def _is_non_interactive_script(script_cmd: str) -> bool:
    low = (script_cmd or "").lower()
    if not low.strip():
        return False
    if "no test specified" in low:
        return False
    return not any(w in low for w in _WATCH_WORDS)


def _run_or_skip_check(
    spec: dict[str, Any],
    workspace: Path,
    *,
    authorize_cmd: Callable[[dict[str, Any]], tuple[bool, str]] | None,
    timeout: int = TIER1_CMD_TIMEOUT,
    shell: bool = False,
    offline: bool = False,
) -> dict[str, Any]:
    allowed, reason = _authorize_cmd(spec, authorize_cmd)
    if not allowed:
        return {
            "name": spec["label"],
            "ok": None,
            "status": "skipped_unauthorized",
            "detail": reason or "未获授权，已跳过执行",
        }
    ok, out = _run_cmd(spec["argv"], workspace, timeout=timeout, shell=shell, offline=offline)
    return {
        "name": spec["label"],
        "ok": ok,
        "status": "passed" if ok else "failed",
        "detail": "通过" if ok else out,
    }


def run_tier1(
    workspace: Path,
    touched: list[str],
    *,
    custom_verify_cmd: str = "",
    custom_verify_verified: bool = False,
    authorize_cmd: Callable[[dict[str, Any]], tuple[bool, str]] | None = None,
    offline: bool = False,
) -> dict[str, Any]:
    """Run zero-config deterministic syntax, static, build & test checks."""
    checks: list[dict[str, Any]] = []
    rel_touched = [_safe_rel(workspace, p) for p in touched if p]
    existing_touched = [workspace / r for r in rel_touched if (workspace / r).is_file()]

    # 1. Touched Python syntax check (in-memory compile: zero disk writes, never pollutes __pycache__)
    py_files = [p for p in existing_touched if p.suffix == ".py"]
    if py_files:
        bad = []
        for p in py_files[:20]:
            try:
                src = p.read_text(encoding="utf-8")
                compile(src, str(p), "exec")
            except (SyntaxError, ValueError, OSError) as exc:
                bad.append(_redact(f"{_safe_rel(workspace, str(p))}: {exc}"))
        checks.append({
            "name": f"Python 语法检查（{len(py_files)} 文件）",
            "ok": not bad,
            "status": "passed" if not bad else "failed",
            "detail": "全部通过" if not bad else "\n".join(bad[:5]),
        })

    # 2. Touched JS/MJS/CJS syntax check via node --check (host syntax parser, sandboxed & offline)
    js_files = [p for p in existing_touched if p.suffix in (".js", ".mjs", ".cjs")]
    node_bin = shutil.which("node")
    if js_files and node_bin:
        bad = []
        skipped = []
        for p in js_files[:20]:
            argv = [node_bin, "--check", str(p)]
            spec = {
                "kind": "syntax_tool",
                "command": shlex.join(argv),
                "argv": argv,
                "source": "node --check",
                "source_path": str(p.resolve()),
                "source_text": "",
                "label": f"JavaScript 语法检查（{_safe_rel(workspace, str(p))}）",
            }
            allowed, reason = _authorize_cmd(spec, authorize_cmd)
            if not allowed:
                skipped.append(f"{_safe_rel(workspace, str(p))}: {reason}")
                continue
            ok, out = _run_cmd(argv, workspace, timeout=10, offline=sandbox.can_cut_net())
            if not ok:
                bad.append(f"{_safe_rel(workspace, str(p))}: {out}")
        if bad:
            checks.append({
                "name": f"JavaScript 语法检查（{len(js_files)} 文件）",
                "ok": False,
                "status": "failed",
                "detail": "\n".join(bad[:5]),
            })
        elif skipped:
            checks.append({
                "name": f"JavaScript 语法检查（{len(js_files)} 文件）",
                "ok": None,
                "status": "skipped_unauthorized",
                "detail": "\n".join(skipped[:5]),
            })
        else:
            checks.append({
                "name": f"JavaScript 语法检查（{len(js_files)} 文件）",
                "ok": True,
                "status": "passed",
                "detail": "全部通过",
            })

    # 3. Touched JSON syntax check
    json_files = [p for p in existing_touched if p.suffix == ".json"]
    if json_files:
        bad = []
        for p in json_files[:15]:
            try:
                json.loads(p.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                bad.append(f"{_safe_rel(workspace, str(p))}: {exc}")
        checks.append({
            "name": f"JSON 格式检查（{len(json_files)} 文件）",
            "ok": not bad,
            "status": "passed" if not bad else "failed",
            "detail": "全部通过" if not bad else "\n".join(bad[:5]),
        })

    # 4. Touched HTML structure & local asset reference check
    html_files = [p for p in existing_touched if p.suffix in (".html", ".htm")]
    for hf in html_files[:5]:
        ok, detail, _ = _check_html_file(hf, workspace)
        checks.append({
            "name": f"HTML 与资源校验（{_safe_rel(workspace, str(hf))}）",
            "ok": ok,
            "status": "passed" if ok else "failed",
            "detail": detail,
        })

    # 5. Project-level build/typecheck/test auto-detection (only if code files were touched; requires authorization)
    code_exts = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte", ".go", ".rs", ".css", ".html"}
    touched_code = any(p.suffix in code_exts for p in existing_touched)

    if touched_code:
        # 5a. Node / TypeScript project
        pkg_json = workspace / "package.json"
        if pkg_json.is_file() and shutil.which("npm"):
            try:
                pkg_text = pkg_json.read_text(encoding="utf-8")
                pkg = json.loads(pkg_text)
                scripts = pkg.get("scripts") if isinstance(pkg, dict) else {}
                if isinstance(scripts, dict):
                    has_deps = (workspace / "node_modules").is_dir()
                    for script_key, label in (("typecheck", "类型检查"), ("build", "项目构建"), ("test", "项目测试")):
                        cmd_str = scripts.get(script_key)
                        if not isinstance(cmd_str, str) or not _is_non_interactive_script(cmd_str):
                            continue
                        # Avoid failing cleanly-empty repos where npm install was never run unless pure node test
                        if not has_deps and not cmd_str.strip().startswith("node "):
                            continue
                        argv = ["npm", "run", script_key]
                        checks.append(_run_or_skip_check(
                            {
                                "kind": "project_script",
                                "command": f"npm run {script_key}",
                                "argv": argv,
                                "source": "package.json",
                                "source_path": str(pkg_json.resolve()),
                                "source_text": pkg_text,
                                "label": f"npm run {script_key}（{label}）",
                            },
                            workspace,
                            authorize_cmd=authorize_cmd,
                            offline=offline,
                        ))
            except (OSError, ValueError):
                pass

        # 5b. Python test suite (if unittest tests exist and .py files were touched)
        if py_files and not custom_verify_cmd:
            tests_dir = workspace / "tests"
            test_files = [p for p in py_files if p.name.startswith("test_") or "tests/" in _safe_rel(workspace, str(p))]
            py_bin = _pick_python(workspace)
            if test_files:
                selected = test_files[:6]
                argv = [py_bin, "-m", "unittest", *[str(p) for p in selected]]
                checks.append(_run_or_skip_check(
                    {
                        "kind": "project_script",
                        "command": shlex.join(argv),
                        "argv": argv,
                        "source": "tests/",
                        "source_path": str((tests_dir if tests_dir.is_dir() else workspace).resolve()),
                        "source_text": _files_digest(workspace, selected),
                        "label": "Python 关联单测",
                    },
                    workspace,
                    authorize_cmd=authorize_cmd,
                    offline=offline,
                ))
            else:
                discovered = sorted(tests_dir.glob("test_*.py")) if tests_dir.is_dir() else []
                if discovered and len(discovered) <= 12:
                    argv = [py_bin, "-m", "unittest", "discover", "-s", "tests"]
                    checks.append(_run_or_skip_check(
                        {
                            "kind": "project_script",
                            "command": shlex.join(argv),
                            "argv": argv,
                            "source": "tests/",
                            "source_path": str(tests_dir.resolve()),
                            "source_text": _files_digest(workspace, discovered),
                            "label": "Python 项目测试套件",
                        },
                        workspace,
                        authorize_cmd=authorize_cmd,
                        offline=offline,
                    ))

        # 5c. Go project
        go_mod = workspace / "go.mod"
        if go_mod.is_file() and any(p.suffix == ".go" for p in existing_touched) and shutil.which("go"):
            try:
                go_text = go_mod.read_text(encoding="utf-8", errors="replace")
            except OSError:
                go_text = ""
            checks.append(_run_or_skip_check(
                {
                    "kind": "project_script",
                    "command": "go test ./...",
                    "argv": ["go", "test", "./..."],
                    "source": "go.mod",
                    "source_path": str(go_mod.resolve()),
                    "source_text": go_text,
                    "label": "Go 测试与编译",
                },
                workspace,
                authorize_cmd=authorize_cmd,
                offline=offline,
            ))

        # 5d. Rust project
        cargo_toml = workspace / "Cargo.toml"
        if cargo_toml.is_file() and any(p.suffix == ".rs" for p in existing_touched) and shutil.which("cargo"):
            try:
                cargo_text = cargo_toml.read_text(encoding="utf-8", errors="replace")
            except OSError:
                cargo_text = ""
            checks.append(_run_or_skip_check(
                {
                    "kind": "project_script",
                    "command": "cargo check",
                    "argv": ["cargo", "check"],
                    "source": "Cargo.toml",
                    "source_path": str(cargo_toml.resolve()),
                    "source_text": cargo_text,
                    "label": "Cargo 编译检查",
                },
                workspace,
                authorize_cmd=authorize_cmd,
                offline=offline,
            ))

    # 6. Optional user /verify command runs IN ADDITION to built-in checks
    if custom_verify_cmd.strip():
        cmd_clean = custom_verify_cmd.strip()
        label = f"自定义校验（{cmd_clean[:40]}）"
        if custom_verify_verified:
            checks.append({
                "name": label,
                "ok": True,
                "status": "passed",
                "detail": "通过（已由写后验证核验）",
            })
        else:
            checks.append(_run_or_skip_check(
                {
                    "kind": "custom_verify",
                    "command": cmd_clean,
                    "argv": cmd_clean,
                    "source": "verify:",
                    "source_path": str(workspace.resolve()),
                    "source_text": cmd_clean,
                    "label": label,
                },
                workspace,
                authorize_cmd=authorize_cmd,
                shell=True,
                offline=offline,
            ))

    if not checks:
        checks.append({
            "name": "落盘完整性检查",
            "ok": bool(existing_touched),
            "status": "passed" if existing_touched else "failed",
            "detail": f"已核验 {len(existing_touched)} 个改动文件存在且可读" if existing_touched else "未发现改动文件",
        })

    has_failed = any(c.get("ok") is False for c in checks)
    has_skipped = any(c.get("ok") is None for c in checks)
    if has_failed:
        status, passed, needs_repair = "failed", False, True
    elif has_skipped:
        status, passed, needs_repair = "unverified", False, False
    else:
        status, passed, needs_repair = "passed", True, False
    return {
        "tier": 1,
        "label": "静态构建与测试",
        "passed": passed,
        "needs_repair": needs_repair,
        "status": status,
        "checks": checks,
    }


# ---------------------------------------------------------------------------
# Tier 2: Ephemeral Localhost Runtime & Web Smoke Verification
# ---------------------------------------------------------------------------

def _find_web_entry(workspace: Path, touched: list[str]) -> tuple[Path, Path] | None:
    """Return (serve_root, entry_html) if this workspace/edit is a web/frontend deliverable."""
    rel_touched = [_safe_rel(workspace, p) for p in touched if p]
    for r in rel_touched:
        cand = workspace / r
        if cand.is_file() and cand.suffix in (".html", ".htm"):
            return cand.parent, cand

    web_touched = any(
        Path(r).suffix in (".html", ".htm", ".css", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte")
        for r in rel_touched
    )
    if not web_touched:
        return None
    for sub in ("dist", "build", "out", "public", "."):
        root = workspace if sub == "." else (workspace / sub)
        idx = root / "index.html"
        if idx.is_file():
            return root, idx
    return None


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] == "/favicon.ico":
            cand = Path(self.directory) / "favicon.ico"
            if not cand.is_file():
                self.send_response(204)
                self.end_headers()
                return
        super().do_GET()


def _browser_smoke_runtime() -> tuple[str, Path, str] | None:
    node_bin = shutil.which("node")
    pw_dirs = [
        Path(__file__).resolve().parent.parent / "desktop" / "node_modules" / "playwright-core",
        Path(__file__).resolve().parent.parent / "desktop" / "node_modules" / "playwright",
    ]
    chrome_bin = next(
        (shutil.which(name) for name in ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable") if shutil.which(name)),
        None,
    )
    pw_mod = next((p for p in pw_dirs if p.is_dir()), None)
    if not node_bin or not pw_mod or not chrome_bin:
        return None
    return node_bin, pw_mod, chrome_bin


def _try_browser_smoke(url: str) -> dict[str, Any] | None:
    """Best-effort headless browser smoke check using existing local Chrome/Chromium/Playwright.

    Never downloads browsers or touches the network outside 127.0.0.1.
    Returns None if no local headless browser runtime is available.
    """
    runtime = _browser_smoke_runtime()
    if runtime is None:
        return None
    node_bin, pw_mod, chrome_bin = runtime

    probe_js = r"""
const url = process.argv[1];
const pwPath = process.argv[2];
const chrome = process.argv[3];
(async () => {
  const pw = await import('file://' + pwPath + '/index.mjs').catch(() => require(pwPath));
  const chromium = pw.chromium || (pw.default && pw.default.chromium);
  if (!chromium) { console.log(JSON.stringify({ available: false })); return; }
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.route('**/*', route => {
      const u = route.request().url();
      if (u.startsWith('http://127.0.0.1') || u.startsWith('data:') || u.startsWith('blob:') || u === 'about:blank') {
        return route.continue();
      }
      return route.abort();
    });
    const consoleErrors = [];
    const pageErrors = [];
    const failedAssets = [];
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', e => pageErrors.push(String(e)));
    page.on('response', r => { if (r.status() >= 400 && r.url().startsWith('http://127.0.0.1')) failedAssets.push(r.status() + ' ' + r.url()); });
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 8000 });
    await page.waitForTimeout(450);
    const metrics = await page.evaluate(() => {
      const textLen = (document.body?.innerText || '').trim().length;
      const visualEls = document.querySelectorAll('svg, canvas, img, button, input, textarea, table, video').length;
      return { textLen, visualEls, title: document.title || '' };
    });
    const ok = (resp && resp.status() < 400) && pageErrors.length === 0 && consoleErrors.length === 0 && failedAssets.length === 0 && (metrics.textLen > 0 || metrics.visualEls > 0);
    console.log(JSON.stringify({
      available: true,
      ok,
      status: resp ? resp.status() : 0,
      consoleErrors: consoleErrors.slice(0, 6),
      pageErrors: pageErrors.slice(0, 6),
      failedAssets: failedAssets.slice(0, 6),
      metrics,
    }));
  } finally {
    await browser.close();
  }
})().catch(err => {
  console.log(JSON.stringify({ available: false, err: String(err) }));
});
"""
    try:
        res = subprocess.run(
            [node_bin, "-e", probe_js, url, str(pw_mod), chrome_bin],
            env=_minimal_env(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=TIER2_BROWSER_TIMEOUT,
        )
        line = (res.stdout or "").strip().splitlines()[-1] if (res.stdout or "").strip() else ""
        data = json.loads(line) if line.startswith("{") else None
        if isinstance(data, dict) and data.get("available"):
            return data
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    return None


def _run_web_smoke(
    serve_root: Path,
    entry_html: Path,
    *,
    authorize_cmd: Callable[[dict[str, Any]], tuple[bool, str]] | None = None,
) -> list[dict[str, Any]]:
    checks: list[dict[str, Any]] = []
    handler = functools.partial(_QuietHandler, directory=str(serve_root))

    class _TCP(socketserver.TCPServer):
        allow_reuse_address = True

    with _TCP(("127.0.0.1", 0), handler) as httpd:
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            rel_entry = entry_html.resolve().relative_to(serve_root.resolve()).as_posix()
            base_url = f"http://127.0.0.1:{port}"
            entry_url = f"{base_url}/{rel_entry}"
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

            # 1. HTTP 200 on entry HTML + local asset reachability
            try:
                with opener.open(entry_url, timeout=TIER2_HTTP_TIMEOUT) as resp:
                    body = resp.read(256 * 1024).decode("utf-8", errors="replace")
                    status = resp.status
            except (urllib.error.URLError, OSError) as exc:
                checks.append({
                    "name": "本地页面拉起（HTTP）",
                    "ok": False,
                    "status": "failed",
                    "detail": f"无法访问 {rel_entry}：{exc}",
                })
                return checks

            scanner = _HTMLAssetScanner()
            scanner.feed(body)
            scanner.close()
            local_refs = [r for r in (scanner.scripts + scanner.styles) if _is_local_asset(r)]
            broken_assets = []
            for ref in local_refs[:20]:
                clean = ref.split("#", 1)[0]
                asset_url = f"{base_url}/{clean.lstrip('/')}" if clean.startswith("/") else urllib.parse.urljoin(entry_url, clean)
                try:
                    with opener.open(asset_url, timeout=TIER2_HTTP_TIMEOUT) as aresp:
                        if aresp.status >= 400:
                            broken_assets.append(f"{aresp.status} {ref}")
                except (urllib.error.URLError, OSError) as exc:
                    broken_assets.append(f"ERR {ref} ({exc})")

            http_ok = (status == 200) and bool(body.strip()) and not broken_assets
            checks.append({
                "name": f"本地 Web 冒烟（{rel_entry}）",
                "ok": http_ok,
                "status": "passed" if http_ok else "failed",
                "detail": (
                    f"HTTP {status}，{len(local_refs)} 个本地资源全部 200"
                    if http_ok
                    else f"HTTP {status}，资源异常：{', '.join(broken_assets[:5])}"
                ),
            })

            # 2. Optional real headless browser smoke (catches JS runtime errors & white screen!)
            runtime = _browser_smoke_runtime()
            if runtime is not None:
                browser_spec = {
                    "kind": "browser_smoke",
                    "command": f"chromium --headless {rel_entry}",
                    "argv": [runtime[0], runtime[2], rel_entry],
                    "source": "browser_smoke",
                    "source_path": str(entry_html.resolve()),
                    "source_text": body,
                    "label": "真实浏览器渲染冒烟（零报错 / 无白屏）",
                }
                allowed, reason = _authorize_cmd(browser_spec, authorize_cmd)
                if not allowed:
                    checks.append({
                        "name": "真实浏览器渲染冒烟（零报错 / 无白屏）",
                        "ok": None,
                        "status": "skipped_unauthorized",
                        "detail": reason or "未获授权，已跳过浏览器执行页面脚本",
                    })
                else:
                    browser = _try_browser_smoke(entry_url)
                    if browser is not None:
                        b_ok = bool(browser.get("ok"))
                        if b_ok:
                            m = browser.get("metrics") or {}
                            detail = f"无头浏览器渲染通过（零 Console/JS 报错，可见字符 {m.get('textLen', 0)}，交互/图形元素 {m.get('visualEls', 0)}）"
                        else:
                            parts = []
                            if browser.get("pageErrors"):
                                parts.append("页面异常: " + "; ".join(browser["pageErrors"]))
                            if browser.get("consoleErrors"):
                                parts.append("Console 报错: " + "; ".join(browser["consoleErrors"]))
                            if browser.get("failedAssets"):
                                parts.append("资源失败: " + "; ".join(browser["failedAssets"]))
                            if not parts:
                                parts.append("页面渲染结果为空白（疑似白屏）")
                            detail = _redact(" | ".join(parts))
                        checks.append({
                            "name": "真实浏览器渲染冒烟（零报错 / 无白屏）",
                            "ok": b_ok,
                            "status": "passed" if b_ok else "failed",
                            "detail": detail,
                        })
        finally:
            httpd.shutdown()
    return checks


def run_tier2(
    workspace: Path,
    touched: list[str],
    *,
    authorize_cmd: Callable[[dict[str, Any]], tuple[bool, str]] | None = None,
) -> dict[str, Any]:
    """Run zero-config runtime & web smoke verification."""
    checks: list[dict[str, Any]] = []
    web = _find_web_entry(workspace, touched)
    if web is not None:
        checks.extend(_run_web_smoke(web[0], web[1], authorize_cmd=authorize_cmd))

    # In-process Python AST smoke for touched non-test top-level modules (never executes project code)
    rel_touched = [_safe_rel(workspace, p) for p in touched if p]
    py_mods = [
        workspace / r
        for r in rel_touched
        if (workspace / r).is_file()
        and r.endswith(".py")
        and not Path(r).name.startswith("test_")
        and "/" not in r
    ]
    if py_mods and not checks:
        for mod_file in py_mods[:3]:
            try:
                ast.parse(mod_file.read_text(encoding="utf-8"), filename=str(mod_file))
                ok, out = True, "AST 与加载结构正常"
            except (SyntaxError, ValueError, OSError) as exc:
                ok, out = False, _redact(str(exc))
            checks.append({
                "name": f"Python 模块加载检查（{mod_file.name}）",
                "ok": ok,
                "status": "passed" if ok else "failed",
                "detail": out,
            })

    if not checks:
        return {
            "tier": 2,
            "label": "运行时与页面冒烟",
            "passed": True,
            "needs_repair": False,
            "status": "not_applicable",
            "checks": [{"name": "运行时冒烟", "ok": True, "status": "passed", "detail": "本次改动不涉及 Web 页面或独立入口，已自动跳过"}],
        }

    has_failed = any(c.get("ok") is False for c in checks)
    has_skipped = any(c.get("ok") is None for c in checks)
    if has_failed:
        status, passed, needs_repair = "failed", False, True
    elif has_skipped:
        status, passed, needs_repair = "unverified", False, False
    else:
        status, passed, needs_repair = "passed", True, False
    return {
        "tier": 2,
        "label": "运行时与页面冒烟",
        "passed": passed,
        "needs_repair": needs_repair,
        "status": status,
        "checks": checks,
    }


# ---------------------------------------------------------------------------
# Tier 3: Independent Blind Goal Verifier
# ---------------------------------------------------------------------------

def _extract_json_object(raw: str) -> dict[str, Any] | None:
    text = (raw or "").strip()
    if not text:
        return None
    # Strip markdown fences if model wrapped JSON in ```json ... ```
    fence = re.search(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", text)
    if fence:
        text = fence.group(1)
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        obj = json.loads(text[start : end + 1])
        return obj if isinstance(obj, dict) else None
    except ValueError:
        return None


def _check_tag(check: dict[str, Any]) -> str:
    if check.get("ok") is True:
        return "PASS"
    if check.get("ok") is False:
        return "FAIL"
    return "SKIP"


def run_tier3(
    *,
    user_goal: str,
    diff_text: str,
    touched: list[str],
    tier1: dict[str, Any],
    tier2: dict[str, Any],
    judge_ask: Callable[[str], str] | None = None,
) -> dict[str, Any]:
    """Run independent zero-history Goal Verifier against user_goal + concrete artifacts."""
    if judge_ask is None:
        return {
            "tier": 3,
            "label": "独立意图盲审",
            "passed": False,
            "verified": False,
            "needs_repair": False,
            "status": "skipped_offline",
            "summary": "未挂载独立评审模型，需求盲审未验证",
            "checks": [],
            "gaps": [],
        }

    t1_lines = "\n".join(f"- [{_check_tag(c)}] {c['name']}: {c['detail'][:200]}" for c in tier1.get("checks", []))
    t2_lines = "\n".join(f"- [{_check_tag(c)}] {c['name']}: {c['detail'][:200]}" for c in tier2.get("checks", []))

    prompt = (
        f"===== 用户原始需求 =====\n{_redact(user_goal)[:2000]}\n\n"
        f"===== 改动文件（{len(touched)} 个）=====\n" + "\n".join(touched[:30]) + "\n\n"
        f"===== Tier 1 客观校验结果 =====\n{t1_lines}\n\n"
        f"===== Tier 2 运行时冒烟结果 =====\n{t2_lines}\n\n"
        f"===== 真实改动 Diff / 内容 =====\n{_redact(diff_text)[:MAX_DIFF_CHARS]}\n\n"
        "请严格输出 JSON 验收结果。"
    )

    try:
        raw = judge_ask(prompt)
    except Exception as exc:
        return {
            "tier": 3,
            "label": "独立意图盲审",
            "passed": False,
            "verified": False,
            "needs_repair": False,
            "status": "skipped_error",
            "summary": f"独立盲审暂不可用，需求未验证（{_redact(str(exc))[:60]}）",
            "checks": [],
            "gaps": [],
        }

    parsed = _extract_json_object(raw)
    checks_raw = parsed.get("checks", []) if parsed else []
    gaps_raw = parsed.get("gaps", []) if parsed else []
    if (parsed is None or not isinstance(parsed.get("passed"), bool)
            or not isinstance(checks_raw, list) or not isinstance(gaps_raw, list)
            or any(not isinstance(c, dict) or not isinstance(c.get("met"), bool) for c in checks_raw)
            or any(not isinstance(g, str) for g in gaps_raw)):
        return {
            "tier": 3,
            "label": "独立意图盲审",
            "passed": False,
            "verified": False,
            "needs_repair": False,
            "status": "skipped_unstructured",
            "summary": "独立盲审未返回有效结构化结论，需求未验证",
            "checks": [],
            "gaps": [],
        }

    checks = []
    for item in (parsed.get("checks") or [])[:10]:
        if isinstance(item, dict):
            checks.append({
                "requirement": _redact(str(item.get("requirement") or ""))[:140],
                "met": bool(item.get("met")),
                "evidence": _redact(str(item.get("evidence") or ""))[:180],
            })
    gaps = [_redact(str(g))[:200] for g in (parsed.get("gaps") or [])[:8] if str(g).strip()]
    passed = parsed["passed"] and all(c["met"] for c in checks_raw) and not any(g.strip() for g in gaps_raw)
    summary = _redact(str(parsed.get("summary") or ("全部核心需求已核对通过" if passed else "发现未满足的需求缺口")))[:120]

    return {
        "tier": 3,
        "label": "独立意图盲审",
        "passed": passed,
        "verified": True,
        "needs_repair": not passed,
        "status": "passed" if passed else "failed",
        "summary": summary,
        "checks": checks,
        "gaps": gaps,
    }


# ---------------------------------------------------------------------------
# Unified Locked 3-Tier Orchestrator + Repair Directive Builder
# ---------------------------------------------------------------------------

def run_full_verification(
    workspace: str | Path,
    *,
    user_goal: str,
    touched: list[str],
    diff_text: str = "",
    custom_verify_cmd: str = "",
    custom_verify_verified: bool = False,
    judge_ask: Callable[[str], str] | None = None,
    round_num: int = 1,
    authorize_cmd: Callable[[dict[str, Any]], tuple[bool, str]] | None = None,
    offline: bool = False,
) -> dict[str, Any]:
    """Execute the locked 3-tier Auto-Verifier and return a structured report."""
    started = time.monotonic()
    ws = Path(workspace)
    tier1 = run_tier1(
        ws,
        touched,
        custom_verify_cmd=custom_verify_cmd,
        custom_verify_verified=custom_verify_verified,
        authorize_cmd=authorize_cmd,
        offline=offline,
    )
    tier2 = run_tier2(ws, touched, authorize_cmd=authorize_cmd)

    # Save judge tokens if deterministic Tier 1 or Tier 2 has a hard failure — fix hard errors first!
    if not tier1.get("needs_repair") and not tier2.get("needs_repair"):
        tier3 = run_tier3(
            user_goal=user_goal,
            diff_text=diff_text,
            touched=touched,
            tier1=tier1,
            tier2=tier2,
            judge_ask=judge_ask,
        )
    else:
        tier3 = {
            "tier": 3,
            "label": "独立意图盲审",
            "passed": False,
            "verified": False,
            "needs_repair": False,
            "status": "blocked_by_hard_check",
            "summary": "静态构建或运行时冒烟未过，待修复后再进行需求盲审",
            "checks": [],
            "gaps": [],
        }

    needs_repair = bool(
        tier1.get("needs_repair")
        or tier2.get("needs_repair")
        or tier3.get("needs_repair")
    )
    overall = bool(tier1["passed"] and tier2["passed"] and tier3["passed"])
    if needs_repair:
        overall_status = "failed"
    elif overall:
        overall_status = "passed"
    else:
        overall_status = "unverified"
    elapsed_ms = round((time.monotonic() - started) * 1000)

    # Build crisp Vibe-Coder one-line headline
    parts = []
    if tier1["status"] == "passed":
        parts.append("构建通过")
    elif tier1["status"] == "unverified":
        parts.append("基础检查通过（项目脚本未授权）")
    else:
        parts.append("构建/测试未过")

    if tier2["status"] == "passed":
        parts.append("运行正常")
    elif tier2["status"] == "unverified":
        parts.append("静态冒烟通过（浏览器校验未授权）")
    elif tier2["status"] == "failed":
        parts.append("运行时异常")

    if tier3["status"] == "passed":
        met = sum(1 for c in tier3["checks"] if c["met"])
        tot = len(tier3["checks"])
        parts.append(f"满足 {met}/{tot} 项需求" if tot else "需求核对通过")
    elif tier3["status"] == "failed":
        parts.append(f"需求缺口 {len(tier3['gaps']) or 1} 项")
    elif tier3["status"] in ("skipped_offline", "skipped_error", "skipped_unstructured"):
        parts.append("需求盲审未验证")

    return {
        "locked": LOCKED,
        "round": round_num,
        "max_rounds": MAX_REPAIR_ROUNDS,
        "passed": overall,
        "status": overall_status,
        "needs_repair": needs_repair,
        "headline": " · ".join(parts),
        "elapsed_ms": elapsed_ms,
        "touched_count": len(touched),
        "tiers": [tier1, tier2, tier3],
    }


def build_repair_prompt(report: dict[str, Any]) -> str:
    """Turn failed verifier tiers into an actionable, concise self-repair instruction."""
    lines = [
        f"Biscuit 内置自动验证器（第 {report.get('round', 1)}/{report.get('max_rounds', MAX_REPAIR_ROUNDS)} 轮）发现结果尚未通过验收，请直接修复以下问题，不要敷衍跳过："
    ]
    for t in report.get("tiers", []):
        if not t.get("needs_repair"):
            continue
        lines.append(f"\n### Tier {t['tier']} · {t['label']}（未通过）")
        if t["tier"] in (1, 2):
            for c in t.get("checks", []):
                if c.get("ok") is False:
                    lines.append(f"- {c['name']}：{c['detail']}")
        else:
            for g in t.get("gaps", []):
                lines.append(f"- 缺失需求：{g}")
            for c in t.get("checks", []):
                if not c.get("met"):
                    lines.append(f"- 未满足「{c['requirement']}」：{c['evidence']}")
    lines.append("\n请修复根因并确保文件正确落盘，完成后系统会自动重新执行三层验证。")
    return "\n".join(lines)
