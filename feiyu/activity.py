"""Local desktop view of the current task journal and verification ledger.

Only successful file tools contribute to the write list. A shell's exit code is
not proof of a test pass. Snapshots never contain command arguments or log
contents. Only the separate rerun action may request one-time consent.
"""
from collections import deque
from difflib import SequenceMatcher
import math
import os

from . import permissions
from .taskstate import local_relative_path

MAX_ROWS = 200
_FILE_TOOLS = {"write_file", "edit_file"}


def _readable(path, root):
    return (not permissions.DENY_PATHS.search(path) and
            not any(permissions.matches(rule, "read_file", value)
                    for rule in permissions.load()["deny"] if isinstance(rule, str)
                    for value in (path, str(root / path))))


def _excerpt(before, after):
    """A bounded, historical diff using the file tool's exact inputs."""
    if len(before) + len(after) > 256_000:
        return None
    old, new = before.splitlines(keepends=True), after.splitlines(keepends=True)
    if len(old) + len(new) > 4000:
        return None
    added = removed = 0
    rows = []
    remaining = 8000
    clipped = False

    def append(kind, left, right, line):
        nonlocal remaining, clipped
        if len(rows) >= 60 or not remaining:
            clipped = True
            return
        text = line.rstrip("\r\n")
        if kind in ("+", "-") and not line.endswith(("\n", "\r")):
            text += "  ⟨末尾无换行⟩"
        keep = min(remaining, 800)
        if len(text) > keep:
            clipped = True
            text = text[:keep] + "…"
        rows.append((kind, left, right, text))
        remaining = max(0, remaining - len(text))

    for group in SequenceMatcher(None, old, new).get_grouped_opcodes(2):
        if rows:
            append("gap", None, None, "⋯")
        for tag, a, b, c, d in group:
            if tag == "equal":
                for i in range(a, b):
                    append(" ", i + 1, c + i - a + 1, old[i])
                continue
            added += d - c
            removed += b - a
            for i in range(a, b):
                append("-", i + 1, None, old[i])
            for j in range(c, d):
                append("+", None, j + 1, new[j])
    return dict(added=added, removed=removed, clipped=clipped, rows=rows)


class EditReview:
    """Bounded, in-memory excerpts. Never query Git or reopen changed paths."""
    def __init__(self, agent):
        self.agent = agent
        self.owner = None
        self.changes = deque(maxlen=40)

    def capture(self, target, before, after):
        try:
            state = self.agent.task_state
            if not state or not state.operations:
                return
            owner = (state.session_id, state.task_id)
            if self.owner != owner:
                self.changes.clear()
                self.owner = owner
            op = state.operations[-1]
            if op.get("name") not in _FILE_TOOLS or op.get("state") not in ("prepared", "running"):
                return
            root = self.agent.toolbox.root
            path = target.relative_to(root).as_posix()
            if path != op.get("local_path", "").replace(os.sep, "/") or not _readable(path, root):
                return
            change = _excerpt(before, after)
            if change is not None:
                self.changes.append((op["id"], path, dict(sequence=op["sequence"], **change)))
        except Exception:
            # A failure in optional presentation must not alter a write outcome.
            return

    def attach(self, data):
        if not data or self.owner != (data["session_id"], data["task_id"]):
            return
        completed = {op.get("id") for op in self.agent.task_state.operations
                     if op.get("state") == "completed" and op.get("name") in _FILE_TOOLS}
        files = {f["path"]: f for f in data["files"]}
        for ident, path, change in reversed(self.changes):
            if ident in completed and path in files and _readable(path, self.agent.toolbox.root):
                files[path].setdefault("changes", []).append(change)


def _written(operations):
    paths = {}
    for op in reversed(operations):
        if op.get("name") not in _FILE_TOOLS or op.get("state") != "completed":
            continue
        relative = op.get("local_path")
        if not isinstance(relative, str) or len(relative) > 2048 or not relative.isprintable():
            continue
        try:
            path = local_relative_path(relative.replace(os.sep, "/")).as_posix()
        except ValueError:
            continue
        if permissions.DENY_PATHS.search(path):
            continue
        row = paths.setdefault(path, dict(path=path, edits=0))
        row["edits"] += 1
    return list(paths.values())


def _check(record):
    if record.get("category") == "baseline":
        return "baseline"
    if record.get("execution") == "not_run":
        return "not_run"
    if record.get("validity") != "current":
        return "stale" if record.get("validity") == "stale" else "unknown"
    result = record.get("execution")
    return result if result in ("passed", "failed", "not_run", "environment_blocked") else "unknown"


def _number(record, key):
    value = record.get(key)
    return value if type(value) in (int, float) and abs(value) < 1e15 and math.isfinite(value) else None


def _result(record):
    execution = record.get("execution")
    category = record.get("category")
    return dict(status=_check(record), exit_code=_number(record, "exit_code"),
                execution=execution if execution in ("passed", "failed", "not_run", "environment_blocked") else "unknown",
                category=category if category in ("baseline", "manual", "post_change") else "unknown",
                ended_at=_number(record, "ended_at"), duration=_number(record, "duration"))


def snapshot(agent, *, details=False):
    state = agent.task_state
    owner = (agent.session_id, agent.task_id)
    if state is None or (state.session_id, state.task_id) != owner:
        return None
    records = [r for r in agent.verifications.records if (r.get("session_id"), r.get("task_id")) == owner]
    files = _written(state.operations)
    latest = records[-1] if records and records[-1] is agent.verifications.records[-1] else None
    summary = dict(task_id=agent.task_id, session_id=agent.session_id, writes=len(files),
                   operations=len(state.operations), checks=len(records),
                   check=_check(latest) if latest else "none",
                   pending=sum(op["state"] in ("unknown", "prepared", "running") for op in state.operations))
    if summary["pending"] and summary["check"] == "passed":
        summary["check"] = "unknown"
    if not details:
        return summary
    # Expose only the program-owned facts used by the UI. Omit arguments,
    # sandbox configuration, commands, credentials, workspace and log paths.
    summary.update(files=files[:MAX_ROWS], verify_enabled=bool(agent.verify),
                   can_run=bool(agent.verify and not summary["pending"] and agent.mode not in ("plan", "readonly")
                                and not agent._verification_busy()),
                   actions=[dict(name=str(op["name"])[:100], state=op["state"],
                                 sequence=op["sequence"], exit_code=_number(op, "exit_code"))
                            for op in reversed(state.operations[-MAX_ROWS:])],
                   results=[_result(r) for r in reversed(records[-MAX_ROWS:])])
    return summary


def inspect(server, message):
    """Recheck the most recent evidence on the main service lane, without
    executing the verification command or any user/project code."""
    agent = server.agent
    ticket = message["ticket"]
    if not server.trusted or server.busy or agent.task_state is None or (
            message["session_id"], message["task_id"]) != (agent.session_id, agent.task_id):
        server.proto.send("activity", ticket=ticket, error="任务已切换或仍在执行，请稍后重试。")
        return
    try:
        agent.verifications.current(agent.toolbox.root, agent.toolbox.cwd, agent._verification_config(),
                                    agent._verification_busy(), owner=(agent.session_id, agent.task_id))
        data = snapshot(agent, details=True)
        if getattr(server, "reviews", None):
            server.reviews.attach(data)
    except Exception:
        server.proto.send("activity", ticket=ticket, error="暂时无法核对任务记录。")
        return
    server.proto.send("activity", ticket=ticket, data=data)
    server.push_status()


def rerun(server, message):
    """Never accept a command, path, or permission from the activity panel."""
    from . import session
    from .runcontrol import RunStopped
    agent = server.agent
    if not server.trusted or server.busy or agent.task_state is None or (
            message["session_id"], message["task_id"]) != (agent.session_id, agent.task_id) or not snapshot(agent):
        server.proto.send("note", level="warn", text="任务已切换或仍在执行，没有重新校验。")
        return
    server.busy = True
    try:
        server.push_status()
        result = agent.verify_again()
        session.save(server.workspace, agent, agent.session_id)
        status = snapshot(agent)["check"]
        labels = {"passed": "重新校验通过", "failed": "重新校验失败", "stale": "校验期间文件发生变化，结果已失效",
                  "environment_blocked": "受运行环境限制，校验未通过", "not_run": "未运行校验"}
        text = labels.get(status, "无法确认校验结果")
        if result.rejected:
            text += " · " + result.rejected
        server.proto.send("note", level="notice" if status == "passed" else "warn", text=text)
        server.proto.send("note", level="notice", topic="verification", text=agent.verification_summary())
    except RunStopped:
        server.proto.send("note", level="warn", text="当前任务已停止，请检查任务限制。")
    except ValueError as error:
        server.proto.send("note", level="warn", text=str(error))
    finally:
        server.busy = False
        server.proto.send("turn_end")
        server.push_status()
