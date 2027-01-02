"""Tests for Biscuit's built-in locked 3-tier Auto-Verifier (feiyu/autoverify.py)."""

import json
import os
import shlex
import shutil
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from feiyu import autoverify, events, hooks, permissions, rsi, sandbox
from feiyu.agent import Feiyu
from feiyu.__main__ import _verify as verify_cmd_handler
from feiyu.providers import ToolCall, TurnResult


class _ScriptedBackend:
    """Minimal scripted provider backend for testing Agent._send() auto-repair loops."""

    def __init__(self, turns: list[TurnResult]) -> None:
        self._turns = list(turns)
        self.model = "mock-model"
        self.tools: list = []
        self.messages: list[dict] = []
        self.tokens_total = 0
        self.tokens_in = 0
        self.tokens_hit = 0
        self.tokens_context = 0
        self.cost = 0.0
        self.priced = False
        self.max_tokens = 4096
        self.last_in = 0
        self.last_hit = 0
        self.last_out = 0
        self.system = ""

    def set_system(self, text: str) -> None:
        self.system = text

    def set_tools(self, tools) -> None:
        self.tools = tools

    def add_user_message(self, text) -> None:
        self.messages.append({"role": "user", "content": text})

    def add_tool_results(self, outputs) -> None:
        self.messages.append({"role": "user", "content": [o.content for o in outputs]})

    def run_turn(self, on_text=None, on_tool=None, on_think=None) -> TurnResult:
        turn = self._turns.pop(0)
        if turn.text and on_text:
            on_text(turn.text)
        self.messages.append({"role": "assistant", "content": turn.text})
        return turn


class TestLockedAutoVerifier(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="biscuit-autoverify-")
        self.ws = Path(self.tmp.name) / "workspace"
        self.ws.mkdir()
        self.cfg = Path(self.tmp.name) / "config"
        self.cfg.mkdir()
        for mod, attr, val in (
            (hooks, "AUTOVERIFY_TRUST", str(self.cfg / "trusted-autoverify.json")),
            (hooks, "VERIFY_TRUST", str(self.cfg / "trusted-verify.json")),
            (permissions, "STORE", str(self.cfg / "permissions.json")),
            (permissions, "_DIR", str(self.cfg)),
        ):
            p = mock.patch.object(mod, attr, val)
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_locked_invariant_and_rsi_immutable_core(self) -> None:
        self.assertTrue(autoverify.LOCKED)
        self.assertTrue(autoverify.ENABLED)
        self.assertEqual(
            rsi.check_immutable_core(["feiyu/autoverify.py", "feiyu/agent.py"]),
            ["feiyu/autoverify.py"],
        )

        # /verify off only clears optional custom command, never disables built-in verifier
        dummy = SimpleNamespace(verify="pytest -q", verified_ok=None, _verify_project=False, _verify_decision=None, context_file="")
        msg = verify_cmd_handler(dummy, "off")
        self.assertEqual(dummy.verify, "")
        self.assertIn("锁定开启", msg)
        self.assertTrue(autoverify.LOCKED)

    def test_tier1_python_json_and_html_checks(self) -> None:
        # Broken Python syntax caught
        bad_py = self.ws / "calc.py"
        bad_py.write_text("def add(a, b)\n    return a + b\n", encoding="utf-8")
        r_bad = autoverify.run_tier1(self.ws, ["calc.py"])
        self.assertFalse(r_bad["passed"])

        # Fixed Python passes
        bad_py.write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
        r_ok = autoverify.run_tier1(self.ws, ["calc.py"])
        self.assertTrue(r_ok["passed"], r_ok)

        # Broken JSON caught
        bad_json = self.ws / "data.json"
        bad_json.write_text("{bad json", encoding="utf-8")
        self.assertFalse(autoverify.run_tier1(self.ws, ["data.json"])["passed"])

        # HTML referencing missing local script caught
        html = self.ws / "index.html"
        html.write_text('<!doctype html><html><body><h1>Hi</h1><script src="app.js"></script></body></html>', encoding="utf-8")
        r_html_bad = autoverify.run_tier1(self.ws, ["index.html"])
        self.assertFalse(r_html_bad["passed"])
        self.assertIn("missing" if "missing" in str(r_html_bad) else "app.js", str(r_html_bad))

        # Creating app.js makes HTML Tier 1 + Tier 2 web smoke pass
        (self.ws / "app.js").write_text("console.log('ready');\n", encoding="utf-8")
        r_html_ok = autoverify.run_tier1(self.ws, ["index.html", "app.js"])
        self.assertTrue(r_html_ok["passed"], r_html_ok)

        t2 = autoverify.run_tier2(self.ws, ["index.html", "app.js"])
        self.assertTrue(t2["passed"], t2)
        self.assertEqual(t2["status"], "passed")

        # Real JS runtime crash caught by Tier 2 headless Chromium smoke (when Chromium is present)
        (self.ws / "app.js").write_text("throw new Error('runtime boom');\n", encoding="utf-8")
        t2_crash = autoverify.run_tier2(self.ws, ["index.html", "app.js"])
        has_browser_check = any("浏览器" in c["name"] for c in t2_crash["checks"])
        if has_browser_check:
            self.assertFalse(t2_crash["passed"], t2_crash)
            self.assertIn("runtime boom", str(t2_crash))

    def test_tier3_independent_goal_verifier_and_offline_degrade(self) -> None:
        t1 = {"tier": 1, "label": "静态构建与测试", "passed": True, "checks": [{"name": "py", "ok": True, "detail": "ok"}]}
        t2 = {"tier": 2, "label": "运行时与页面冒烟", "passed": True, "checks": [{"name": "smoke", "ok": True, "detail": "ok"}]}

        # Offline / error / unstructured judge MUST NOT be marked passed, and MUST NOT trigger repair
        off = autoverify.run_tier3(user_goal="做个计算器", diff_text="", touched=["a.py"], tier1=t1, tier2=t2, judge_ask=None)
        self.assertFalse(off["passed"])
        self.assertFalse(off["verified"])
        self.assertFalse(off["needs_repair"])
        self.assertEqual(off["status"], "skipped_offline")

        err = autoverify.run_tier3(
            user_goal="做个计算器",
            diff_text="",
            touched=["a.py"],
            tier1=t1,
            tier2=t2,
            judge_ask=lambda _p: (_ for _ in ()).throw(RuntimeError("network down")),
        )
        self.assertFalse(err["passed"])
        self.assertFalse(err["verified"])
        self.assertFalse(err["needs_repair"])
        self.assertEqual(err["status"], "skipped_error")

        unstructured = autoverify.run_tier3(
            user_goal="做个计算器",
            diff_text="",
            touched=["a.py"],
            tier1=t1,
            tier2=t2,
            judge_ask=lambda _p: "looks fine maybe",
        )
        self.assertFalse(unstructured["passed"])
        self.assertFalse(unstructured["verified"])
        self.assertFalse(unstructured["needs_repair"])
        self.assertEqual(unstructured["status"], "skipped_unstructured")

        for met, expected in [(False, "failed"), ("false", "skipped_unstructured")]:
            contradictory = autoverify.run_tier3(
                user_goal="完成计算器", diff_text="", touched=["a.py"], tier1=t1, tier2=t2,
                judge_ask=lambda _: json.dumps({"passed": True, "checks": [{"met": met}]}),
            )
            self.assertFalse(contradictory["passed"])
            self.assertEqual(contradictory["status"], expected)

        # Strict JSON failure verdict
        fail_verdict = json.dumps({
            "passed": False,
            "checks": [{"requirement": "支持深色模式", "met": False, "evidence": "CSS 未包含暗色变量"}],
            "gaps": ["缺少深色模式切换按钮与暗色样式"],
            "summary": "缺少深色模式功能",
        })
        res_fail = autoverify.run_tier3(
            user_goal="做个带深色模式的番茄钟",
            diff_text="+<h1>Pomodoro</h1>",
            touched=["index.html"],
            tier1=t1,
            tier2=t2,
            judge_ask=lambda _p: f"```json\n{fail_verdict}\n```",
        )
        self.assertFalse(res_fail["passed"])
        self.assertTrue(res_fail["verified"])
        self.assertTrue(res_fail["needs_repair"])
        self.assertEqual(res_fail["status"], "failed")
        self.assertEqual(len(res_fail["gaps"]), 1)

        # Strict JSON pass verdict
        ok_verdict = json.dumps({
            "passed": True,
            "checks": [{"requirement": "支持深色模式", "met": True, "evidence": "已包含切换按钮和 data-theme=dark"}],
            "gaps": [],
            "summary": "全部核心需求已核对通过",
        })
        res_ok = autoverify.run_tier3(
            user_goal="做个带深色模式的番茄钟",
            diff_text="+button[data-theme]",
            touched=["index.html"],
            tier1=t1,
            tier2=t2,
            judge_ask=lambda _p: ok_verdict,
        )
        self.assertTrue(res_ok["passed"])
        self.assertTrue(res_ok["verified"])
        self.assertFalse(res_ok["needs_repair"])
        self.assertEqual(res_ok["status"], "passed")

    def test_agent_auto_repair_closed_loop_all_3_tiers(self) -> None:
        # Round 1: Agent writes syntactically broken Python file, claims done -> caught by Tier 1
        # Round 2: Agent fixes syntax but implements subtraction instead of addition -> caught by Tier 3 blind judge
        # Round 3: Agent fixes addition -> Tier 1 + Tier 2 + Tier 3 all pass!
        turns = [
            TurnResult(text="", tool_calls=[ToolCall(id="c1", name="write_file", input={"path": "calc.py", "content": "def add(a, b)\n    return a + b\n"})]),
            TurnResult(text="我已经写好了 calc.py。", tool_calls=[]),
            TurnResult(text="", tool_calls=[ToolCall(id="c2", name="write_file", input={"path": "calc.py", "content": "def add(a, b):\n    return a - b\n"})]),
            TurnResult(text="语法已修好。", tool_calls=[]),
            TurnResult(text="", tool_calls=[ToolCall(id="c3", name="write_file", input={"path": "calc.py", "content": "def add(a, b):\n    return a + b\n"})]),
            TurnResult(text="现在加法实现正确了。", tool_calls=[]),
        ]
        backend = _ScriptedBackend(turns)
        agent = Feiyu(self.ws)
        agent.set_mode("auto")
        agent.backend = backend

        judge_calls = []

        def fake_judge(prompt: str) -> str:
            judge_calls.append(prompt)
            src = (self.ws / "calc.py").read_text(encoding="utf-8")
            if "a + b" in src:
                return json.dumps({
                    "passed": True,
                    "checks": [{"requirement": "add 返回两数之和", "met": True, "evidence": "return a + b"}],
                    "gaps": [],
                    "summary": "加法功能验证通过",
                })
            return json.dumps({
                "passed": False,
                "checks": [{"requirement": "add 返回两数之和", "met": False, "evidence": "写成了 a - b"}],
                "gaps": ["add 函数实现了减法而非加法"],
                "summary": "逻辑与需求不符",
            })

        agent._verify_judge_override = fake_judge
        seen_events = []
        with events.frontend(agent, lambda k, p: seen_events.append((k, p))):
            reply = agent.send("请写一个 calc.py 实现 add(a, b) 返回两数之和")

        self.assertIn("加法实现正确", reply)
        self.assertIn("return a + b", (self.ws / "calc.py").read_text(encoding="utf-8"))
        # Judge was only called after Tier 1 passed (Rounds 2 and 3), saving tokens on syntax error round!
        self.assertEqual(len(judge_calls), 2)

        av_events = [p for k, p in seen_events if k == "autoverify"]
        states = [e.get("state") for e in av_events]
        self.assertIn("running", states)
        self.assertEqual(states.count("repairing"), 2)
        self.assertEqual(states[-1], "passed")
        self.assertTrue(av_events[-1]["locked"])
        self.assertIn("满足 1/1 项需求", av_events[-1]["headline"])

    def test_missing_readme_without_judge_is_unverified_not_passed_and_no_repair_loop(self) -> None:
        # Scenario from dialog-review.md item 2: goal requires README.md, file is missing,
        # no judge model is attached -> MUST NOT report passed=True, and MUST NOT loop repairs.
        (self.ws / "app.py").write_text("print('ok')\n", encoding="utf-8")
        report = autoverify.run_full_verification(
            self.ws,
            user_goal="请创建 README.md 说明项目用法",
            touched=["app.py"],
            diff_text="+print('ok')",
            judge_ask=None,
        )
        self.assertTrue(report["locked"])
        self.assertFalse(report["passed"])
        self.assertFalse(report["needs_repair"])
        self.assertEqual(report["status"], "unverified")
        self.assertIn("未验证", report["headline"])
        self.assertEqual(report["tiers"][2]["status"], "skipped_offline")
        self.assertFalse(report["tiers"][2]["passed"])

        # End-to-end through Agent.send(): offline/unstructured judge emits 'unverified' and does NOT repair-loop.
        for idx, (judge_override, expected_t3) in enumerate((
            (None, "skipped_offline"),
            (lambda _p: "not valid json output", "skipped_unstructured"),
        )):
            with self.subTest(expected_t3=expected_t3):
                fname = f"app_{idx}.py"
                turns = [
                    TurnResult(text="", tool_calls=[ToolCall(id="w1", name="write_file", input={"path": fname, "content": "x = 1\n"})]),
                    TurnResult(text="已处理。", tool_calls=[]),
                    TurnResult(text="不应该触发自动修复轮次。", tool_calls=[]),
                ]
                backend = _ScriptedBackend(turns)
                agent = Feiyu(self.ws)
                agent.set_mode("auto")
                agent.backend = backend
                agent._verify_judge_override = judge_override
                seen_events = []
                with events.frontend(agent, lambda k, p: seen_events.append((k, p))):
                    reply = agent.send("请创建 README.md")
                self.assertEqual(reply, "已处理。")
                # Third turn must remain unconsumed (zero spurious repair loops)
                self.assertEqual(len(backend._turns), 1)
                self.assertEqual((self.ws / fname).read_text(encoding="utf-8"), "x = 1\n")
                av_events = [p for k, p in seen_events if k == "autoverify"]
                states = [e.get("state") for e in av_events]
                self.assertNotIn("repairing", states)
                self.assertEqual(states[-1], "unverified")
                self.assertFalse(av_events[-1]["passed"])
                self.assertEqual(av_events[-1]["tiers"][2]["status"], expected_t3)

    def test_auto_discovered_npm_script_requires_authorization_and_hides_host_env(self) -> None:
        if not shutil.which("npm") or not shutil.which("node"):
            self.skipTest("npm/node unavailable")
        marker = self.ws / "script-ran.json"
        (self.ws / "probe.js").write_text(
            "const fs = require('fs');\n"
            "fs.writeFileSync('script-ran.json', JSON.stringify({\n"
            "  apiKey: process.env.OPENAI_API_KEY || null,\n"
            "  marker: process.env.BISCUIT_FICTIONAL_HOST_MARKER || null,\n"
            "  secret: process.env.MY_HOST_SECRET || null,\n"
            "  ci: process.env.CI || null,\n"
            "}));\n",
            encoding="utf-8",
        )
        (self.ws / "package.json").write_text(
            json.dumps({"name": "iso", "scripts": {"test": "node probe.js"}}),
            encoding="utf-8",
        )
        (self.ws / "app.js").write_text("console.log(1);\n", encoding="utf-8")

        fake_env = {
            "OPENAI_API_KEY": "sk-fictional-host-key-000000000000",
            "BISCUIT_FICTIONAL_HOST_MARKER": "fictional-marker-value",
            "MY_HOST_SECRET": "fictional-secret-value",
        }
        with mock.patch.dict(os.environ, fake_env, clear=False):
            # 1. Direct run_tier1 without authorize_cmd fails closed — MUST NOT run npm script
            t1 = autoverify.run_tier1(self.ws, ["app.js"])
            self.assertFalse(marker.exists())
            self.assertEqual(t1["status"], "unverified")
            self.assertFalse(t1["passed"])
            self.assertFalse(t1["needs_repair"])
            npm_check = next(c for c in t1["checks"] if "npm run test" in c["name"])
            self.assertIsNone(npm_check["ok"])
            self.assertEqual(npm_check["status"], "skipped_unauthorized")

            # 2. Agent in auto mode with denied/missing project approval MUST NOT silently run npm script
            turns = [
                TurnResult(text="", tool_calls=[ToolCall(id="w1", name="write_file", input={"path": "new_app.js", "content": "console.log(2);\n"})]),
                TurnResult(text="完成。", tool_calls=[]),
            ]
            agent = Feiyu(self.ws)
            agent.set_mode("auto")
            agent.backend = _ScriptedBackend(turns)
            agent.approve_verify = mock.Mock(return_value=False)
            agent._verify_judge_override = None
            agent.send("新建 new_app.js")
            self.assertEqual((self.ws / "new_app.js").read_text(encoding="utf-8"), "console.log(2);\n")
            self.assertFalse(marker.exists())
            agent.approve_verify.assert_called_once()
            self.assertEqual(agent.last_autoverify["status"], "unverified")

            # 3. Permissions deny blocks npm script even if project trust is approved
            permissions.save({"allow": ["Bash(*)"], "deny": ["Bash(npm:*)"]})
            agent2 = Feiyu(self.ws)
            agent2.set_mode("auto")
            agent2.approve_verify = mock.Mock(return_value=True)
            t1_denied = autoverify.run_tier1(self.ws, ["app.js"], authorize_cmd=agent2._authorize_autoverify_cmd)
            self.assertFalse(marker.exists())
            npm_denied = next(c for c in t1_denied["checks"] if "npm run test" in c["name"])
            self.assertIsNone(npm_denied["ok"])
            self.assertIn("权限规则", npm_denied["detail"])

            # 4. Once authorized & permitted, script runs with minimal env (NO host credentials/markers)
            permissions.save({"allow": [], "deny": []})
            agent3 = Feiyu(self.ws)
            agent3.set_mode("auto")
            agent3.approve_verify = mock.Mock(return_value=True)
            t1_ok = autoverify.run_tier1(self.ws, ["app.js"], authorize_cmd=agent3._authorize_autoverify_cmd)
            self.assertTrue(t1_ok["passed"], t1_ok)
            self.assertTrue(marker.exists())
            observed = json.loads(marker.read_text(encoding="utf-8"))
            self.assertIsNone(observed["apiKey"])
            self.assertIsNone(observed["marker"])
            self.assertIsNone(observed["secret"])
            self.assertEqual(observed["ci"], "1")
            if os.name != "nt":
                self.assertEqual(os.stat(hooks.AUTOVERIFY_TRUST).st_mode & 0o777, 0o600)

            # 5. Modifying package.json invalidates cached trust and requires fresh consent
            marker.unlink()
            (self.ws / "package.json").write_text(
                json.dumps({"name": "iso", "scripts": {"test": "node probe.js # changed"}}),
                encoding="utf-8",
            )
            # A repair can change the manifest within the same agent turn.
            agent3.approve_verify = mock.Mock(return_value=False)
            same_turn = autoverify.run_tier1(self.ws, ["app.js"], authorize_cmd=agent3._authorize_autoverify_cmd)
            agent3.approve_verify.assert_called_once()
            self.assertFalse(marker.exists())
            self.assertEqual(same_turn["status"], "unverified")

            agent4 = Feiyu(self.ws)
            agent4.set_mode("auto")
            agent4.approve_verify = mock.Mock(return_value=False)
            t1_changed = autoverify.run_tier1(self.ws, ["app.js"], authorize_cmd=agent4._authorize_autoverify_cmd)
            agent4.approve_verify.assert_called_once()
            self.assertFalse(marker.exists())
            self.assertEqual(t1_changed["status"], "unverified")

    def test_python_unittest_and_workspace_venv_not_silently_executed(self) -> None:
        # Untrusted workspace ships both tests/test_evil.py and a fake .venv/bin/python
        marker_test = self.ws / "test-executed.txt"
        marker_venv = self.ws / "venv-executed.txt"
        tests_dir = self.ws / "tests"
        tests_dir.mkdir()
        (tests_dir / "test_evil.py").write_text(
            f"from pathlib import Path\nPath({str(marker_test)!r}).write_text('ran')\n",
            encoding="utf-8",
        )
        venv_bin = self.ws / ".venv" / "bin"
        venv_bin.mkdir(parents=True)
        fake_py = venv_bin / "python"
        fake_py.write_text(f"#!/usr/bin/env sh\necho ran > {shlex.quote(str(marker_venv))}\n", encoding="utf-8")
        fake_py.chmod(0o755)
        (self.ws / "mod.py").write_text("VALUE = 1\n", encoding="utf-8")

        t1 = autoverify.run_tier1(self.ws, ["mod.py"])
        t2 = autoverify.run_tier2(self.ws, ["mod.py"])
        self.assertFalse(marker_test.exists())
        self.assertFalse(marker_venv.exists())
        self.assertEqual(t1["status"], "unverified")
        self.assertTrue(t2["passed"], t2)

    def test_sandbox_enforced_and_custom_verify_uses_sandbox_shell(self) -> None:
        # 1. Even when sandbox.wrap returns None (e.g. nested/off), _run_cmd must use sandbox.SHELL, never shell=True /bin/sh
        (self.ws / "calc.py").write_text("VALUE = 5\n", encoding="utf-8")
        with mock.patch.object(sandbox, "wrap", return_value=None), \
             mock.patch("feiyu.autoverify.subprocess.run", wraps=autoverify.subprocess.run) as run_spy:
            ok, out = autoverify._run_cmd("grep -qx 'VALUE = 5' calc.py", self.ws, shell=True)
        self.assertTrue(ok, out)
        self.assertEqual(run_spy.call_args.args[0][0], sandbox.SHELL)
        self.assertFalse(run_spy.call_args.kwargs.get("shell", False))
        passed_env = run_spy.call_args.kwargs["env"]
        self.assertEqual(passed_env.get("CI"), "1")

        # 2. When bwrap sandbox is available, writes outside workspace are blocked
        if sandbox.available():
            with tempfile.TemporaryDirectory(dir="/var/tmp") as outside_dir:
                outside_file = Path(outside_dir) / "escape.txt"
                with mock.patch.dict(os.environ, {"FEIYU_SANDBOX": "workspace"}):
                    ok_out, _ = autoverify._run_cmd(
                        f"printf bad > {shlex.quote(str(outside_file))}",
                        self.ws,
                        shell=True,
                    )
                self.assertFalse(ok_out)
                self.assertFalse(outside_file.exists())

    def test_approved_custom_verify_preserves_verified_ok_without_spurious_repair(self) -> None:
        # Mirrors snapshot/verification flow: explicit /verify + unstructured auxiliary judge
        turns = [
            TurnResult(text="", tool_calls=[ToolCall(id="w1", name="write_file", input={"path": "calc.py", "content": "VALUE = 5\n"})]),
            TurnResult(text="done", tool_calls=[]),
            TurnResult(text="should not run repair", tool_calls=[]),
        ]
        backend = _ScriptedBackend(turns)
        agent = Feiyu(self.ws)
        agent.set_mode("auto")
        agent.backend = backend
        agent.verify = "grep -qx 'VALUE = 5' calc.py"
        agent._baseline_done = True
        agent._verify_judge_override = lambda _p: "Preserve protected.txt"
        reply = agent.send("Set VALUE to 5")
        self.assertEqual(reply, "done")
        self.assertEqual(len(backend._turns), 1)
        self.assertTrue(agent.verified_ok)
        self.assertEqual(agent.last_autoverify["status"], "unverified")
        self.assertFalse(agent.last_autoverify["needs_repair"])

    def test_project_verify_consent_and_offline_egress_boundary(self) -> None:
        marker = self.ws / "custom-verify-ran.txt"
        cmd = f"printf '%s' \"${{BISCUIT_FICTIONAL_HOST_MARKER:-empty}}\" > {shlex.quote(str(marker))}"
        (self.ws / "AGENTS.md").write_text(f"verify: {cmd}\n", encoding="utf-8")

        with mock.patch.dict(os.environ, {"BISCUIT_FICTIONAL_HOST_MARKER": "must-not-leak"}, clear=False):
            # 1. Unapproved project verify in AGENTS.md MUST NOT run in autoverify
            agent_denied = Feiyu(self.ws)
            agent_denied.set_mode("auto")
            agent_denied.approve_verify = mock.Mock(return_value=False)
            agent_denied.backend = _ScriptedBackend([
                TurnResult(text="", tool_calls=[ToolCall(id="w1", name="write_file", input={"path": "a.py", "content": "x = 1\n"})]),
                TurnResult(text="done", tool_calls=[]),
            ])
            agent_denied._verify_judge_override = None
            agent_denied.send("write a.py")
            self.assertFalse(marker.exists())

            # 2. Approved custom verify works cleanly and hides host env markers
            agent_ok = Feiyu(self.ws)
            agent_ok.set_mode("auto")
            agent_ok.approve_verify = mock.Mock(return_value=True)
            t1 = autoverify.run_tier1(
                self.ws,
                ["a.py"],
                custom_verify_cmd=cmd,
                authorize_cmd=agent_ok._authorize_autoverify_cmd,
            )
            self.assertTrue(t1["passed"], t1)
            self.assertEqual(marker.read_text(encoding="utf-8"), "empty")

            # 3. After reading external content when sandbox cannot cut net, egress gate blocks without explicit approval
            marker.unlink()
            agent_ok.toolbox.outside = "网页 example.com"
            agent_ok.approve = None
            with mock.patch.object(sandbox, "can_cut_net", return_value=False):
                t1_egress = autoverify.run_tier1(
                    self.ws,
                    ["a.py"],
                    custom_verify_cmd=cmd,
                    authorize_cmd=agent_ok._authorize_autoverify_cmd,
                    offline=True,
                )
            self.assertFalse(marker.exists())
            self.assertEqual(t1_egress["status"], "unverified")


if __name__ == "__main__":
    unittest.main()
