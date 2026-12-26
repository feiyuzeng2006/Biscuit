"""The desktop reads the execution journal, never the assistant's claims."""
import io
import json
import tempfile
from pathlib import Path
from unittest.mock import Mock, patch

from feiyu import activity, permissions, serve, session
from tests.test_agent import Base, quiet


class ActivityTests(Base):
    def setUp(self):
        super().setUp()
        self.root = Path(self.tmp.name)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        settings = patch.object(session, "DIR", folder.name)
        settings.start()
        self.addCleanup(settings.stop)
        self.use([("一切通过", [])])
        quiet(self.agent.send, "review this file")
        self.agent.verify = "true"
        self.buf = io.StringIO()
        self.server = serve.Server(self.agent, self.root, self.agent.trace, serve.Protocol(self.buf), trusted=True)
        self.owner = dict(session_id=self.agent.session_id, task_id=self.agent.task_id)
        self.request = dict(ticket="test", **self.owner)

    def read(self):
        return activity.snapshot(self.agent, details=True)

    def test_no_shell_pass_and_no_unrelated_actions(self):
        self.assertEqual(self.read()["check"], "none")
        state = self.agent.task_state
        for i, (name, path, status) in enumerate([
            ("bash", "fake-write", "completed"), ("edit_file", "src/a.js", "completed"),
            ("write_file", "src/a.js", "completed"), ("write_file", "rejected", "failed"),
            ("write_file", "pending", "unknown"), ("write_file", ".env", "completed"),
            ("write_file", "../other", "completed"), ("edit_file", "/private", "completed"),
            ("edit_file", "src/../secret", "completed"), ("write_file", "src/b.js", "completed")
        ]):
            state.operations.append(dict(sequence=i+1, name=name, local_path=path, state=status,
                                         exit_code=0, args={"key": "private-key"}, cwd="/private"))
        data = self.read()
        self.assertEqual(data["check"], "none")
        self.assertEqual(data["pending"], 1)
        self.assertFalse(data["can_run"])
        self.assertEqual(data["files"], [dict(path="src/b.js", edits=1), dict(path="src/a.js", edits=2)])
        self.assertNotIn("private", json.dumps(data))
        self.assertNotIn("actions", activity.snapshot(self.agent))
        self.agent.task_id = "other"
        self.assertIsNone(activity.snapshot(self.agent))

    def test_old_or_unowned_results_cannot_prove_a_pass(self):
        records = self.agent.verifications.records
        row = {**self.owner, "category": "baseline", "validity": "current", "execution": "passed",
               "command": "secret", "ended_at": "private", "duration": {}, "log": "hidden"}
        records.append(row)
        self.assertEqual(self.read()["check"], "baseline")
        records.append(dict(row, category="post_change"))
        self.assertEqual(self.read()["check"], "passed")
        for text in ("private", "secret", "hidden"):
            self.assertNotIn(text, json.dumps(self.read()))
        records.append(dict(row, category="post_change", validity="stale"))
        self.assertEqual(self.read()["check"], "stale")
        for field in ("session_id", "task_id"):
            records.append(dict(row, category="post_change", **{field: "different"}))
            self.assertEqual(self.read()["check"], "none")
            self.assertEqual(self.read()["checks"], 3)

    def test_readback_rechecks_log_but_never_runs_commands(self):
        self.agent.approve = Mock(return_value="yes")
        self.assertTrue(self.agent.verify_again().ok)
        self.assertEqual(self.read()["check"], "passed")
        log = Path(self.agent.verifications.records[-1]["log"])
        log.unlink()
        with patch("feiyu.hooks.run", side_effect=AssertionError("must not execute")):
            activity.inspect(self.server, self.request)
        self.assertEqual(self.read()["check"], "unknown")
        self.assertNotIn(str(log), self.buf.getvalue())
        self.assertEqual(self.agent.approve.call_count, 1)

    def test_change_is_taken_at_write_time_and_never_persisted_in_journal(self):
        state = self.agent.task_state
        op = dict(id="edit", sequence=1, name="edit_file", local_path="modified.py", state="running")
        state.operations.append(op)
        target = self.agent.toolbox.root / "modified.py"
        self.server.reviews.capture(target, "keep\noriginal\n", "keep\nupdated\n")
        target.write_text("external changes")
        op["state"] = "completed"
        data = self.read()
        self.assertNotIn("original", json.dumps(data))
        self.assertNotIn("original", json.dumps(state.operations))
        with patch.object(Path, "read_bytes", side_effect=AssertionError("no file readback")):
            self.server.reviews.attach(data)
        change, = data["files"][0]["changes"]
        self.assertEqual((change["added"], change["removed"]), (1, 1))
        self.assertEqual(change["rows"], [(" ", 1, 1, "keep"), ("-", 2, None, "original"),
                                          ("+", None, 2, "updated")])
        self.assertNotIn("external", json.dumps(data))
        for scenario in ("denied", "switched", "other-operation"):
            data = self.read()
            if scenario == "switched":
                data["task_id"] = "unrelated"
            if scenario == "other-operation":
                op["id"] = "different"
            deny = ["Read(modified.py)"] if scenario == "denied" else []
            with patch.object(permissions, "load", return_value={"deny": deny}):
                self.server.reviews.attach(data)
            self.assertNotIn("changes", data["files"][0])

    def test_diff_preview_limits_and_terminal_newlines(self):
        self.assertIsNone(activity._excerpt("", "a" * 256001))
        self.assertIsNone(activity._excerpt("b\n" * 4001, "ok"))
        rows = activity._excerpt("a\n" * 400, "b\n" * 300)
        self.assertTrue(rows["clipped"])
        self.assertLessEqual(len(rows["rows"]), 60)
        self.assertEqual((rows["removed"], rows["added"]), (400, 300))
        self.assertIn("末尾无换行", activity._excerpt("abc", "abc\n")["rows"][0][3])

    def test_busy_untrusted_and_switched_are_rejected(self):
        self.agent.approve = Mock(return_value="yes")
        for trusted, busy in ((False, False), (True, True)):
            self.server.trusted, self.server.busy = trusted, busy
            for op in ("activity", "reverify"):
                self.server._dispatch_in(json.dumps(dict(op=op, **self.request)))
            self.assertTrue(self.server.inbox.empty())
            activity.inspect(self.server, self.request)
            activity.rerun(self.server, self.request)
        self.server.trusted, self.server.busy = True, False
        activity.rerun(self.server, dict(self.request, task_id="previous"))
        self.agent.approve.assert_not_called()
        self.assertEqual(self.read()["checks"], 0)

    def test_action_uses_only_the_configured_command_after_explicit_consent(self):
        self.server._dispatch_in(json.dumps(dict(op="reverify", command="untrusted", **self.request)))
        op, raw = self.server.inbox.get_nowait()
        self.assertEqual((op, json.loads(raw)), ("reverify", self.request))
        for decision in ("always", "no", "yes"):
            self.agent.approve = Mock(return_value=decision)
            quiet(activity.rerun, self.server, self.request)
            self.assertTrue(self.agent.approve.call_args.args[1]["manual_check"])
            self.assertEqual(self.agent.approve.call_args.args[1]["command"], "true")
            self.assertEqual(self.read()["check"], "passed" if decision == "yes" else "not_run")
        self.assertEqual(self.read()["operations"], 1)
        self.assertEqual(self.read()["checks"], 3)
        self.assertFalse(self.server.busy)

    def test_policy_and_background_activity_still_apply(self):
        self.agent.approve = Mock(return_value="yes")
        with patch.object(self.agent, "_verification_busy", return_value=True):
            self.assertFalse(self.read()["can_run"])
            with self.assertRaises(ValueError):
                self.agent.verify_again()
        self.agent.mode = "readonly"
        with self.assertRaises(ValueError):
            self.agent.verify_again()
        self.agent.mode = "auto"
        Path(permissions.STORE).write_text('{"deny":["Bash(true)"]}')
        self.assertFalse(self.agent.verify_again().ok)
        self.agent.approve.assert_not_called()
        self.assertEqual(self.read()["operations"], 0)

