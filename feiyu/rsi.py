"""Biscuit RSI — 3-Layer Closed-Loop Recursive Self-Improvement Engine.

Three strictly gated, human-auditable layers:
  Layer 1 · Behavioral & Skill Evolution
    Tracks redacted turn telemetry, computes per-skill fitness scores, distills
    recurring failure/correction patterns into reviewable skill proposals, and
    flags stale or low-fitness skills for retirement.
  Layer 2 · Sandboxed Self-Code Evolution
    Executes self-improvement edits strictly inside isolated git worktrees
    (never mutating the running workspace directly), enforces an immutable
    security core allow-nothing blocklist, runs deterministic verification
    commands, and supports one-click human apply with automatic backup &
    instant rollback.
  Layer 3 · Eval-Driven Offline Benchmark Loop
    Harvests real redacted failure/recovery trajectories into reproducible
    offline eval cases and scores baseline vs. candidate changes with a strict
    zero-regression promotion gate.

All state is stored under ~/.local/state/feiyu/rsi with 0600 permissions, and
every persisted trace/proposal passes secret redaction before touching disk.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from . import enabled as enabled_mod
from . import files, skills as skills_mod

DIR = os.path.join(
    os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"),
    "feiyu",
    "rsi",
)

# Constitutional / Immutable Security Core: RSI may NEVER propose or apply edits
# to these security-critical paths. Any diff touching them is hard-rejected.
IMMUTABLE_CORE_PREFIXES: tuple[str, ...] = (
    "feiyu/permissions.py",
    "feiyu/keys.py",
    "feiyu/subscriptions.py",
    "feiyu/sandbox.py",
    "feiyu/rsi.py",
    "feiyu/autoverify.py",
    "feiyu/windows_storage.py",
    "desktop/electron/main.mjs",
    "desktop/electron/preload.cjs",
    "desktop/electron/install-update.mjs",
    "desktop/electron/files.mjs",
    "gateway/",
)

MAX_TELEMETRY = 300
MAX_PROPOSALS = 40
MAX_EVALS = 80
MAX_HISTORY = 60

_SECRET_PATTERNS = (
    re.compile(r"\bbiscuit_[a-fA-F0-9]{16,}\b"),
    re.compile(r"\bsk-[a-zA-Z0-9_-]{16,}\b"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b", re.I),
    re.compile(r"(?i)(api[_-]?key|token|secret|password)\s*[:=]\s*['\"]?[A-Za-z0-9._~+/=-]{8,}['\"]?"),
    re.compile(r"-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----"),
)

_CORRECTION_RE = re.compile(
    r"(不对|错了|不是这样|不要这样|别这样|改一下|重新来|别用|不要用|错了重来|wrong|not what i asked|revert|undo that)",
    re.I,
)


def redact_secrets(text: str) -> str:
    out = str(text or "")
    for pat in _SECRET_PATTERNS:
        out = pat.sub("[REDACTED]", out)
    return out


def _ws_key(workspace: str) -> str:
    return hashlib.sha1(str(workspace).encode("utf-8")).hexdigest()[:16]


def _ws_dir(workspace: str) -> str:
    path = os.path.join(DIR, _ws_key(workspace))
    files.private_dir(DIR)
    files.private_dir(path)
    return path


def _read_json(path: str, default: Any) -> Any:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _write_json(path: str, data: Any) -> None:
    parent = os.path.dirname(path)
    files.private_dir(parent)
    fd, tmp = tempfile.mkstemp(prefix=".rsi-", dir=parent)
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _append_jsonl(path: str, row: dict, max_rows: int = MAX_TELEMETRY) -> None:
    parent = os.path.dirname(path)
    files.private_dir(parent)
    rows = _read_jsonl(path)
    rows.append(row)
    if len(rows) > max_rows:
        rows = rows[-max_rows:]
    fd, tmp = tempfile.mkstemp(prefix=".rsi-", dir=parent)
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            for item in rows:
                f.write(json.dumps(item, ensure_ascii=False) + "\n")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _read_jsonl(path: str) -> list[dict]:
    out = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    row = json.loads(line)
                    if isinstance(row, dict):
                        out.append(row)
                except ValueError:
                    continue
    except OSError:
        return []
    return out


def normalize_rel_path(p: str) -> str:
    return str(p or "").replace("\\", "/").lstrip("./")


_TRANSIENT_CACHE_PARTS = {
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".cache",
}


def _is_transient_cache_path(path: str) -> bool:
    rel = normalize_rel_path(path)
    if not rel:
        return True
    parts = rel.split("/")
    if any(p in _TRANSIENT_CACHE_PARTS for p in parts):
        return True
    return rel.endswith((".pyc", ".pyo", ".DS_Store"))


def check_immutable_core(changed_paths: list[str]) -> list[str]:
    """Return any changed paths that violate the immutable security core."""
    violations = []
    for raw in changed_paths:
        rel = normalize_rel_path(raw)
        if not rel:
            continue
        for prefix in IMMUTABLE_CORE_PREFIXES:
            if prefix.endswith("/"):
                if rel.startswith(prefix):
                    violations.append(rel)
                    break
            elif rel == prefix:
                violations.append(rel)
                break
    return sorted(set(violations))


def _slugify(name: str) -> str:
    clean = re.sub(r"[^\w-]+", "-", (name or "").strip()).strip("-_")
    if not clean:
        clean = "lesson-" + uuid.uuid4().hex[:6]
    return clean[:38]


# ---------------------------------------------------------------------------
# Layer 1: Behavioral Telemetry, Skill Fitness & Skill Distillation
# ---------------------------------------------------------------------------

def looks_like_correction(user_text: str) -> bool:
    return bool(_CORRECTION_RE.search(user_text or ""))


def record_turn(
    workspace: str,
    *,
    prompt: str,
    tools: list[str] | None = None,
    tool_errors: list[dict] | None = None,
    skills_used: list[str] | None = None,
    verify_passed: bool | None = None,
    duration_s: float = 0.0,
    cost: float = 0.0,
    aborted: bool = False,
) -> dict:
    """Record a single redacted turn outcome and update Layer 1 skill fitness."""
    wdir = _ws_dir(workspace)
    clean_prompt = redact_secrets(prompt)[:280]
    clean_errors = [
        {
            "tool": str(e.get("tool") or "")[:40],
            "error": redact_secrets(str(e.get("error") or ""))[:220],
        }
        for e in (tool_errors or [])[:12]
        if isinstance(e, dict)
    ]
    used_skills = sorted({str(s) for s in (skills_used or []) if s})
    corrected = looks_like_correction(prompt)
    ok = (not aborted) and (verify_passed is not False) and (len(clean_errors) == 0)

    entry = {
        "id": uuid.uuid4().hex[:10],
        "ts": round(time.time(), 2),
        "prompt": clean_prompt,
        "tools": [str(t)[:40] for t in (tools or [])[:24]],
        "tool_errors": clean_errors,
        "skills": used_skills,
        "verify_passed": verify_passed,
        "corrected": corrected,
        "aborted": bool(aborted),
        "ok": ok,
        "duration_s": round(max(0.0, float(duration_s or 0.0)), 2),
        "cost": round(max(0.0, float(cost or 0.0)), 6),
    }
    _append_jsonl(os.path.join(wdir, "telemetry.jsonl"), entry)

    if used_skills:
        stats_path = os.path.join(wdir, "skill_stats.json")
        stats = _read_json(stats_path, {})
        now = round(time.time(), 2)
        for name in used_skills:
            row = stats.get(name) or {"invocations": 0, "successes": 0, "failures": 0, "last_used": 0}
            row["invocations"] = int(row.get("invocations", 0)) + 1
            if ok:
                row["successes"] = int(row.get("successes", 0)) + 1
            else:
                row["failures"] = int(row.get("failures", 0)) + 1
            row["last_used"] = now
            # Laplace-smoothed fitness score in [0, 1]
            row["fitness"] = round((row["successes"] + 1.0) / (row["invocations"] + 2.0), 3)
            stats[name] = row
        _write_json(stats_path, stats)
    return entry


def skill_fitness(workspace: str) -> list[dict]:
    """Return installed skills joined with their observed Layer 1 fitness metrics."""
    wdir = _ws_dir(workspace)
    stats = _read_json(os.path.join(wdir, "skill_stats.json"), {})
    disabled = enabled_mod.disabled("skills")
    installed, _ = skills_mod.load_skills(workspace)
    rows = []
    now = time.time()
    for sk in installed:
        st = stats.get(sk.name) or {}
        inv = int(st.get("invocations", 0))
        succ = int(st.get("successes", 0))
        fail = int(st.get("failures", 0))
        last_used = float(st.get("last_used", 0))
        fit = round((succ + 1.0) / (inv + 2.0), 3) if inv else None
        stale = (inv >= 3 and fit is not None and fit < 0.45) or (last_used > 0 and (now - last_used) > 60 * 86400)
        rows.append({
            "name": sk.name,
            "description": sk.description,
            "source": sk.source,
            "enabled": sk.name not in disabled,
            "invocations": inv,
            "successes": succ,
            "failures": fail,
            "fitness": fit,
            "flag_retire": stale,
        })
    return rows


def reflect_and_propose_skills(workspace: str, *, extra_note: str = "") -> list[dict]:
    """Analyze recent telemetry failures/corrections and synthesize Layer 1 skill proposals."""
    wdir = _ws_dir(workspace)
    telemetry = _read_jsonl(os.path.join(wdir, "telemetry.jsonl"))
    prop_path = os.path.join(wdir, "skill_proposals.json")
    existing: list[dict] = _read_json(prop_path, [])
    existing_keys = {p.get("signature") for p in existing if p.get("status") != "dismissed"}

    created: list[dict] = []

    # 1. Recurring tool failure patterns
    err_buckets: dict[str, list[dict]] = {}
    for t in telemetry[-120:]:
        for err in t.get("tool_errors", []):
            tool = err.get("tool") or "tool"
            msg = err.get("error") or ""
            key = f"{tool}:{msg[:60].lower()}"
            err_buckets.setdefault(key, []).append({"turn": t["id"], "tool": tool, "error": msg, "prompt": t.get("prompt", "")})

    for sig, hits in err_buckets.items():
        if len(hits) < 2 and not extra_note:
            continue
        if sig in existing_keys:
            continue
        tool = hits[0]["tool"]
        sample_err = hits[0]["error"]
        slug = _slugify(f"avoid-{tool}-error-{hashlib.sha1(sig.encode()).hexdigest()[:4]}")
        proposal = {
            "id": "sk-" + uuid.uuid4().hex[:8],
            "signature": sig,
            "name": slug,
            "description": f"避免 {tool} 重复报错：{sample_err[:64]}",
            "body": (
                f"# 避免 {tool} 常见失败\n\n"
                f"## 触发条件\n当准备调用 `{tool}` 处理类似任务时加载本技能。\n\n"
                f"## 历史失败模式（共观察到 {len(hits)} 次）\n- 报错摘要：`{sample_err}`\n\n"
                f"## 改进做法\n"
                f"1. 调用 `{tool}` 前先校验前置条件、路径或参数格式；\n"
                f"2. 若遇到相同错误，立刻改用替代路径或先检查环境，不要盲目重试。"
            ),
            "evidence_count": len(hits),
            "status": "pending",
            "created_at": round(time.time(), 2),
        }
        existing.append(proposal)
        existing_keys.add(sig)
        created.append(proposal)

    # 2. User correction turns
    corrections = [t for t in telemetry[-80:] if t.get("corrected")]
    if corrections:
        sig = "user-corrections-" + corrections[-1]["id"]
        if sig not in existing_keys:
            sample = corrections[-1]["prompt"]
            slug = _slugify(f"preference-{corrections[-1]['id'][:6]}")
            proposal = {
                "id": "sk-" + uuid.uuid4().hex[:8],
                "signature": sig,
                "name": slug,
                "description": f"用户纠错沉淀：{sample[:68]}",
                "body": (
                    "# 用户偏好与纠错沉淀\n\n"
                    "## 来源\n用户在近期对话中明确纠正了默认行为：\n"
                    f"> {sample}\n\n"
                    "## 执行要求\n在类似场景中优先遵循上述偏好，并在动手前核对是否与用户目标一致。"
                ),
                "evidence_count": len(corrections),
                "status": "pending",
                "created_at": round(time.time(), 2),
            }
            existing.append(proposal)
            existing_keys.add(sig)
            created.append(proposal)

    # 3. Explicit reflection note from user (/evolve reflect <lesson>)
    if extra_note.strip():
        clean = redact_secrets(extra_note.strip())
        sig = "note:" + hashlib.sha1(clean.encode("utf-8")).hexdigest()[:12]
        if sig not in existing_keys:
            slug = _slugify("rule-" + hashlib.sha1(clean.encode("utf-8")).hexdigest()[:6])
            proposal = {
                "id": "sk-" + uuid.uuid4().hex[:8],
                "signature": sig,
                "name": slug,
                "description": clean[:90],
                "body": (
                    f"# 自进化规则：{slug}\n\n"
                    f"## 规则内容\n{clean}\n\n"
                    "## 检查清单\n- 动手前确认本规则是否适用；\n- 完成后自检是否严格满足。"
                ),
                "evidence_count": 1,
                "status": "pending",
                "created_at": round(time.time(), 2),
            }
            existing.append(proposal)
            existing_keys.add(sig)
            created.append(proposal)

    existing = existing[-MAX_PROPOSALS:]
    _write_json(prop_path, existing)
    return created


def approve_skill_proposal(workspace: str, proposal_id: str) -> dict:
    """Install a reviewed Layer 1 skill proposal into ~/.config/feiyu/skills/."""
    wdir = _ws_dir(workspace)
    prop_path = os.path.join(wdir, "skill_proposals.json")
    proposals: list[dict] = _read_json(prop_path, [])
    target = next((p for p in proposals if p.get("id") == proposal_id), None)
    if not target:
        return {"ok": False, "error": "找不到这条技能提案。"}
    name = _slugify(target.get("name") or proposal_id)
    if not skills_mod.NAME_OK.match(name):
        return {"ok": False, "error": "技能名称不合法。"}
    desc = redact_secrets(target.get("description") or name)[: skills_mod.MAX_DESC]
    body = redact_secrets(target.get("body") or "")[: skills_mod.MAX_BODY]
    content = f"---\nname: {name}\ndescription: {desc}\n---\n\n{body}\n"

    files.private_dir(skills_mod.GLOBAL_SKILLS)
    dest = os.path.join(skills_mod.GLOBAL_SKILLS, name + ".md")
    fd, tmp = tempfile.mkstemp(prefix=".skill-", dir=skills_mod.GLOBAL_SKILLS)
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
        os.replace(tmp, dest)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

    target["status"] = "approved"
    target["installed_path"] = dest
    target["approved_at"] = round(time.time(), 2)
    _write_json(prop_path, proposals)
    _record_history(workspace, layer=1, kind="skill_approved", title=f"启用自进化技能 {name}", delta=None)
    return {"ok": True, "name": name, "path": dest}


def dismiss_skill_proposal(workspace: str, proposal_id: str) -> dict:
    wdir = _ws_dir(workspace)
    prop_path = os.path.join(wdir, "skill_proposals.json")
    proposals: list[dict] = _read_json(prop_path, [])
    target = next((p for p in proposals if p.get("id") == proposal_id), None)
    if not target:
        return {"ok": False, "error": "找不到这条技能提案。"}
    target["status"] = "dismissed"
    _write_json(prop_path, proposals)
    return {"ok": True}


def retire_skill(workspace: str, skill_name: str) -> dict:
    """Disable an underperforming or stale skill via enabled.json (reversible)."""
    if not skill_name:
        return {"ok": False, "error": "缺少技能名称。"}
    enabled_mod.set_on("skills", skill_name, False)
    _record_history(workspace, layer=1, kind="skill_retired", title=f"停用低效技能 {skill_name}", delta=None)
    return {"ok": True, "name": skill_name}


# ---------------------------------------------------------------------------
# Layer 2: Isolated Git Worktree Self-Code Evolution + Immutable Core Gate
# ---------------------------------------------------------------------------

def _git(cwd: str, *args: str, timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def _git_root(workspace: str) -> str | None:
    try:
        res = _git(workspace, "rev-parse", "--show-toplevel", timeout=8)
        if res.returncode == 0:
            return res.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def create_code_proposal(
    workspace: str,
    *,
    goal: str,
    verify_cmd: str = "",
    patch_text: str = "",
) -> dict:
    """Create an isolated git worktree for a Layer 2 self-code evolution proposal."""
    goal_clean = redact_secrets(goal).strip()
    if not goal_clean:
        return {"ok": False, "error": "请填写自我改进目标。"}
    repo = _git_root(workspace)
    if not repo:
        return {"ok": False, "error": "当前工作区不是 Git 仓库，无法创建隔离 worktree。"}

    head = _git(repo, "rev-parse", "--verify", "HEAD")
    if head.returncode != 0:
        return {"ok": False, "error": "仓库尚无提交记录，无法创建隔离 worktree。"}
    base_sha = head.stdout.strip()

    pid = "evo-" + uuid.uuid4().hex[:8]
    branch = f"rsi/{pid}"
    wdir = _ws_dir(workspace)
    wt_root = os.path.join(wdir, "worktrees")
    files.private_dir(wt_root)
    wt_path = os.path.join(wt_root, pid)

    add = _git(repo, "worktree", "add", "-b", branch, wt_path, base_sha)
    if add.returncode != 0:
        return {"ok": False, "error": f"创建隔离 worktree 失败：{add.stderr.strip()[:200]}"}

    if patch_text.strip():
        ap = subprocess.run(
            ["git", "apply", "--whitespace=nowarn", "-"],
            input=patch_text,
            cwd=wt_path,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        if ap.returncode != 0:
            _cleanup_worktree(repo, wt_path, branch)
            return {"ok": False, "error": f"补丁无法在隔离 worktree 应用：{ap.stderr.strip()[:200]}"}

    proposal = {
        "id": pid,
        "goal": goal_clean[:300],
        "repo": repo,
        "base_sha": base_sha,
        "branch": branch,
        "worktree": wt_path,
        "verify_cmd": verify_cmd.strip()[:300],
        "status": "worktree_ready",
        "files_changed": [],
        "core_violations": [],
        "verify_ok": None,
        "verify_output": "",
        "diff_stat": "",
        "diff_preview": "",
        "backup_ref": "",
        "created_at": round(time.time(), 2),
    }
    prop_path = os.path.join(wdir, "code_proposals.json")
    rows: list[dict] = _read_json(prop_path, [])
    rows.append(proposal)
    _write_json(prop_path, rows[-MAX_PROPOSALS:])

    if patch_text.strip() or verify_cmd.strip():
        return verify_code_proposal(workspace, pid)
    return {"ok": True, "proposal": proposal}


def verify_code_proposal(workspace: str, proposal_id: str, *, verify_cmd: str | None = None) -> dict:
    """Enforce Immutable Core boundary + run deterministic verification inside the isolated worktree."""
    wdir = _ws_dir(workspace)
    prop_path = os.path.join(wdir, "code_proposals.json")
    rows: list[dict] = _read_json(prop_path, [])
    prop = next((r for r in rows if r.get("id") == proposal_id), None)
    if not prop:
        return {"ok": False, "error": "找不到该代码自改提案。"}
    wt = prop.get("worktree") or ""
    if not os.path.isdir(wt):
        return {"ok": False, "error": "隔离 worktree 已不存在。"}

    if verify_cmd is not None:
        prop["verify_cmd"] = verify_cmd.strip()[:300]

    # Collect all modified + untracked non-cache files relative to base_sha
    diff_names = _git(wt, "diff", "--name-only", prop["base_sha"])
    untracked = _git(wt, "ls-files", "--others", "--exclude-standard")
    changed = [
        line.strip()
        for line in diff_names.stdout.splitlines()
        if line.strip()
    ] + [
        line.strip()
        for line in untracked.stdout.splitlines()
        if line.strip() and not _is_transient_cache_path(line.strip())
    ]
    changed = sorted(set(changed))
    violations = check_immutable_core(changed)
    prop["files_changed"] = changed
    prop["core_violations"] = violations
    prop["diff_stat"] = _git(wt, "diff", "--stat", prop["base_sha"]).stdout.strip()[:1500]
    prop["diff_preview"] = redact_secrets(_git(wt, "diff", prop["base_sha"]).stdout)[:4000]

    if violations:
        prop["verify_ok"] = False
        prop["status"] = "blocked_security"
        prop["verify_output"] = "触发不可变安全内核红线，已拦截：" + ", ".join(violations)
        _write_json(prop_path, rows)
        return {"ok": False, "error": prop["verify_output"], "proposal": prop}

    cmd = prop.get("verify_cmd") or ""
    if cmd:
        try:
            run_env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
            run = subprocess.run(
                cmd,
                shell=True,
                cwd=wt,
                env=run_env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=180,
            )
            prop["verify_ok"] = run.returncode == 0
            combined = (run.stdout or "") + ("\n" + run.stderr if run.stderr else "")
            prop["verify_output"] = redact_secrets(combined.strip())[-2000:]
            prop["status"] = "ready_to_apply" if (run.returncode == 0 and changed) else (
                "verified_no_changes" if run.returncode == 0 else "verify_failed"
            )
        except subprocess.TimeoutExpired:
            prop["verify_ok"] = False
            prop["verify_output"] = "验证命令超时（180s）。"
            prop["status"] = "verify_failed"
    else:
        prop["verify_ok"] = None
        prop["verify_output"] = "未配置验证命令，请在应用前配置 /verify 或提供测试命令。"
        prop["status"] = "needs_verification" if changed else "worktree_ready"

    _write_json(prop_path, rows)
    return {"ok": prop["verify_ok"] is not False, "proposal": prop}


def apply_code_proposal(workspace: str, proposal_id: str) -> dict:
    """Apply a verified, security-clean Layer 2 proposal patch to the live repo with backup."""
    wdir = _ws_dir(workspace)
    prop_path = os.path.join(wdir, "code_proposals.json")
    rows: list[dict] = _read_json(prop_path, [])
    prop = next((r for r in rows if r.get("id") == proposal_id), None)
    if not prop:
        return {"ok": False, "error": "找不到该代码自改提案。"}
    if prop.get("core_violations"):
        return {"ok": False, "error": "该提案触碰了不可变安全内核，禁止应用。"}
    if prop.get("verify_ok") is not True:
        return {"ok": False, "error": "必须先通过确定性验证门控，才能应用代码自改。"}

    wt = prop["worktree"]
    repo = prop["repo"]
    if not os.path.isdir(wt):
        return {"ok": False, "error": "隔离 worktree 不存在。"}

    # Re-check immutable core right before apply (TOCTOU defense)
    diff_names = _git(wt, "diff", "--name-only", prop["base_sha"])
    untracked = _git(wt, "ls-files", "--others", "--exclude-standard")
    untracked_files = [
        f.strip()
        for f in untracked.stdout.splitlines()
        if f.strip() and not _is_transient_cache_path(f.strip())
    ]
    changed = [line.strip() for line in diff_names.stdout.splitlines() if line.strip()] + untracked_files
    violations = check_immutable_core(changed)
    if violations:
        prop["core_violations"] = violations
        prop["status"] = "blocked_security"
        _write_json(prop_path, rows)
        return {"ok": False, "error": "应用前复检触发安全红线：" + ", ".join(violations)}

    # Stage untracked files temporarily with intent-to-add so git diff includes them cleanly
    if untracked_files:
        _git(wt, "add", "-N", "--", *untracked_files)
    patch = _git(wt, "diff", prop["base_sha"]).stdout
    if not patch.strip():
        return {"ok": False, "error": "隔离 worktree 没有可应用的改动。"}

    # Save exact pre-apply backup patch for instant 1-click rollback
    backup_path = os.path.join(wdir, f"backup-{proposal_id}.patch")
    fd, tmp = tempfile.mkstemp(prefix=".patch-", dir=wdir)
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(patch)
        os.replace(tmp, backup_path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

    chk = subprocess.run(["git", "apply", "--check", "-"], input=patch, cwd=repo, capture_output=True, text=True, timeout=20)
    if chk.returncode != 0:
        return {"ok": False, "error": f"补丁与当前工作区冲突，已中止应用：{chk.stderr.strip()[:200]}"}
    ap = subprocess.run(["git", "apply", "-"], input=patch, cwd=repo, capture_output=True, text=True, timeout=20)
    if ap.returncode != 0:
        return {"ok": False, "error": f"应用补丁失败：{ap.stderr.strip()[:200]}"}

    prop["status"] = "applied"
    prop["backup_patch"] = backup_path
    prop["applied_at"] = round(time.time(), 2)
    _write_json(prop_path, rows)
    _record_history(workspace, layer=2, kind="code_applied", title=f"应用代码自改：{prop['goal'][:48]}", delta=None)
    return {"ok": True, "proposal": prop}


def rollback_code_proposal(workspace: str, proposal_id: str) -> dict:
    """Reverse-apply an applied Layer 2 code proposal in 1 click."""
    wdir = _ws_dir(workspace)
    prop_path = os.path.join(wdir, "code_proposals.json")
    rows: list[dict] = _read_json(prop_path, [])
    prop = next((r for r in rows if r.get("id") == proposal_id), None)
    if not prop or prop.get("status") != "applied":
        return {"ok": False, "error": "该提案未处于已应用状态，无法回滚。"}
    backup = prop.get("backup_patch") or ""
    if not os.path.isfile(backup):
        return {"ok": False, "error": "备份补丁文件丢失，无法自动回滚。"}
    with open(backup, encoding="utf-8") as f:
        patch = f.read()
    rev = subprocess.run(["git", "apply", "-R", "-"], input=patch, cwd=prop["repo"], capture_output=True, text=True, timeout=20)
    if rev.returncode != 0:
        return {"ok": False, "error": f"回滚冲突：{rev.stderr.strip()[:200]}"}
    prop["status"] = "rolled_back"
    _write_json(prop_path, rows)
    _record_history(workspace, layer=2, kind="code_rolled_back", title=f"回滚代码自改：{prop['goal'][:48]}", delta=None)
    return {"ok": True, "proposal": prop}


def _cleanup_worktree(repo: str, wt_path: str, branch: str) -> None:
    if repo and os.path.isdir(wt_path):
        _git(repo, "worktree", "remove", "--force", wt_path)
    if os.path.isdir(wt_path):
        shutil.rmtree(wt_path, ignore_errors=True)
    if repo and branch:
        _git(repo, "branch", "-D", branch)


def discard_code_proposal(workspace: str, proposal_id: str) -> dict:
    wdir = _ws_dir(workspace)
    prop_path = os.path.join(wdir, "code_proposals.json")
    rows: list[dict] = _read_json(prop_path, [])
    prop = next((r for r in rows if r.get("id") == proposal_id), None)
    if not prop:
        return {"ok": False, "error": "找不到该代码自改提案。"}
    _cleanup_worktree(prop.get("repo") or "", prop.get("worktree") or "", prop.get("branch") or "")
    prop["status"] = "discarded"
    _write_json(prop_path, rows)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Layer 3: Eval-Driven Offline Benchmark Loop & Strict Promotion Gate
# ---------------------------------------------------------------------------

def harvest_eval_cases(workspace: str) -> list[dict]:
    """Turn redacted historical failure/correction trajectories into offline Eval Cases."""
    wdir = _ws_dir(workspace)
    telemetry = _read_jsonl(os.path.join(wdir, "telemetry.jsonl"))
    eval_path = os.path.join(wdir, "evals.json")
    cases: list[dict] = _read_json(eval_path, [])
    known_turns = {c.get("source_turn") for c in cases}

    added: list[dict] = []
    for t in telemetry[-120:]:
        tid = t.get("id")
        if tid in known_turns:
            continue
        if not (t.get("tool_errors") or t.get("verify_passed") is False or t.get("corrected")):
            continue
        category = (
            "verify_failure" if t.get("verify_passed") is False
            else "tool_error" if t.get("tool_errors")
            else "user_correction"
        )
        err_hint = t["tool_errors"][0]["error"][:80] if t.get("tool_errors") else ""
        case = {
            "id": "ev-" + uuid.uuid4().hex[:8],
            "source_turn": tid,
            "category": category,
            "title": (t.get("prompt") or err_hint or category)[:72],
            "prompt": t.get("prompt") or "",
            "check_cmd": "",
            "forbidden_pattern": err_hint,
            "last_baseline": None,
            "last_candidate": None,
            "created_at": round(time.time(), 2),
        }
        cases.append(case)
        known_turns.add(tid)
        added.append(case)

    cases = cases[-MAX_EVALS:]
    _write_json(eval_path, cases)
    return added


def add_eval_case(workspace: str, *, title: str, check_cmd: str, category: str = "custom", prompt: str = "") -> dict:
    clean_title = redact_secrets(title).strip()
    clean_cmd = check_cmd.strip()
    if not clean_title or not clean_cmd:
        return {"ok": False, "error": "评测名称和校验命令都不能为空。"}
    wdir = _ws_dir(workspace)
    eval_path = os.path.join(wdir, "evals.json")
    cases: list[dict] = _read_json(eval_path, [])
    case = {
        "id": "ev-" + uuid.uuid4().hex[:8],
        "source_turn": "",
        "category": category,
        "title": clean_title[:90],
        "prompt": redact_secrets(prompt)[:300],
        "check_cmd": clean_cmd[:300],
        "forbidden_pattern": "",
        "last_baseline": None,
        "last_candidate": None,
        "created_at": round(time.time(), 2),
    }
    cases.append(case)
    _write_json(eval_path, cases[-MAX_EVALS:])
    return {"ok": True, "case": case}


def delete_eval_case(workspace: str, case_id: str) -> dict:
    wdir = _ws_dir(workspace)
    eval_path = os.path.join(wdir, "evals.json")
    cases: list[dict] = _read_json(eval_path, [])
    next_cases = [c for c in cases if c.get("id") != case_id]
    if len(next_cases) == len(cases):
        return {"ok": False, "error": "找不到该评测用例。"}
    _write_json(eval_path, next_cases)
    return {"ok": True}


def _eval_one(case: dict, cwd: str, active_skills: list[skills_mod.Skill]) -> bool:
    """Evaluate a single offline case deterministically."""
    cmd = (case.get("check_cmd") or "").strip()
    if cmd:
        try:
            run_env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
            res = subprocess.run(
                cmd, shell=True, cwd=cwd, env=run_env, capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=60,
            )
            return res.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    # Trajectory-based skill coverage check: passes if an enabled skill covers the failure pattern
    needle = (case.get("forbidden_pattern") or case.get("title") or "").strip().lower()
    if not needle:
        return True
    tokens = [tok for tok in re.split(r"[\s:/._-]+", needle) if len(tok) >= 3][:6]
    if not tokens:
        return False
    corpus = "\n".join((s.name + " " + s.description + " " + s.body).lower() for s in active_skills)
    hits = sum(1 for tok in tokens if tok in corpus)
    return hits >= max(1, (len(tokens) + 1) // 2)


def run_eval_suite(workspace: str, *, proposal_id: str = "") -> dict:
    """Run Layer 3 offline eval suite comparing baseline vs. candidate with strict promotion gate."""
    wdir = _ws_dir(workspace)
    eval_path = os.path.join(wdir, "evals.json")
    cases: list[dict] = _read_json(eval_path, [])
    if not cases:
        return {"ok": False, "error": "暂无评测用例。可先点击「收集失败轨迹」或新增一条确定性校验用例。"}

    disabled = enabled_mod.disabled("skills")
    installed_skills, _ = skills_mod.load_skills(workspace)
    base_skills = [s for s in installed_skills if s.name not in disabled]

    cand_cwd = workspace
    cand_label = "当前基线 + 待审技能提案"
    core_violations: list[str] = []
    if proposal_id:
        cprops = _read_json(os.path.join(wdir, "code_proposals.json"), [])
        cprop = next((p for p in cprops if p.get("id") == proposal_id), None)
        if not cprop or not os.path.isdir(cprop.get("worktree") or ""):
            return {"ok": False, "error": "指定的候选 worktree 不可用。"}
        cand_cwd = cprop["worktree"]
        cand_label = f"worktree {cprop['id']}"
        core_violations = list(cprop.get("core_violations") or [])

    # Include pending skill proposals in candidate evaluation when no specific code proposal is targeted
    pending_skills: list[skills_mod.Skill] = []
    if not proposal_id:
        for p in _read_json(os.path.join(wdir, "skill_proposals.json"), []):
            if p.get("status") == "pending":
                pending_skills.append(skills_mod.Skill(
                    p.get("name") or p["id"], p.get("description") or "", p.get("body") or "",
                    "rsi-proposal", "",
                ))
    cand_skills = base_skills + pending_skills

    base_pass = 0
    cand_pass = 0
    regressions: list[str] = []
    improvements: list[str] = []

    for case in cases:
        b_ok = _eval_one(case, workspace, base_skills)
        c_ok = _eval_one(case, cand_cwd, cand_skills)
        case["last_baseline"] = b_ok
        case["last_candidate"] = c_ok
        if b_ok:
            base_pass += 1
        if c_ok:
            cand_pass += 1
        if b_ok and not c_ok:
            regressions.append(case["title"])
        elif (not b_ok) and c_ok:
            improvements.append(case["title"])

    total = len(cases)
    base_score = round(base_pass / total, 4)
    cand_score = round(cand_pass / total, 4)
    delta = round(cand_score - base_score, 4)
    promoted = (cand_score > base_score) and (len(regressions) == 0) and (len(core_violations) == 0)

    report = {
        "id": "run-" + uuid.uuid4().hex[:8],
        "ts": round(time.time(), 2),
        "candidate": cand_label,
        "total": total,
        "baseline_passed": base_pass,
        "candidate_passed": cand_pass,
        "baseline_score": base_score,
        "candidate_score": cand_score,
        "delta": delta,
        "regressions": regressions,
        "improvements": improvements,
        "core_clean": len(core_violations) == 0,
        "promoted": promoted,
    }
    _write_json(eval_path, cases)
    _record_history(
        workspace,
        layer=3,
        kind="eval_run",
        title=f"评测 {cand_label}：{base_pass}/{total} → {cand_pass}/{total}",
        delta=delta,
        promoted=promoted,
    )
    return {"ok": True, "report": report}


def _record_history(workspace: str, *, layer: int, kind: str, title: str, delta: float | None, promoted: bool | None = None) -> None:
    wdir = _ws_dir(workspace)
    hist_path = os.path.join(wdir, "history.json")
    rows: list[dict] = _read_json(hist_path, [])
    rows.append({
        "ts": round(time.time(), 2),
        "layer": layer,
        "kind": kind,
        "title": title,
        "delta": delta,
        "promoted": promoted,
    })
    _write_json(hist_path, rows[-MAX_HISTORY:])


def summary(workspace: str) -> dict:
    """Return the complete 3-layer RSI snapshot for the /evolve inline terminal UI."""
    wdir = _ws_dir(workspace)
    telemetry = _read_jsonl(os.path.join(wdir, "telemetry.jsonl"))
    recent = telemetry[-50:]
    total_turns = len(telemetry)
    ok_turns = sum(1 for t in recent if t.get("ok"))
    err_turns = sum(1 for t in recent if t.get("tool_errors") or t.get("verify_passed") is False)
    corr_turns = sum(1 for t in recent if t.get("corrected"))

    skill_props = _read_json(os.path.join(wdir, "skill_proposals.json"), [])
    code_props = _read_json(os.path.join(wdir, "code_proposals.json"), [])
    evals = _read_json(os.path.join(wdir, "evals.json"), [])
    history = _read_json(os.path.join(wdir, "history.json"), [])

    return {
        "workspace": str(workspace),
        "git_ready": _git_root(workspace) is not None,
        "immutable_core": list(IMMUTABLE_CORE_PREFIXES),
        "telemetry": {
            "total_turns": total_turns,
            "recent_count": len(recent),
            "recent_pass_rate": round(ok_turns / len(recent), 3) if recent else None,
            "error_turns": err_turns,
            "correction_turns": corr_turns,
        },
        "skills": skill_fitness(workspace),
        "skill_proposals": list(reversed(skill_props[-20:])),
        "code_proposals": list(reversed(code_props[-15:])),
        "evals": list(reversed(evals[-30:])),
        "history": list(reversed(history[-20:])),
    }
