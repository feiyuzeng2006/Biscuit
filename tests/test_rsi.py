"""Comprehensive tests for Biscuit's 3-Layer RSI engine (feiyu/rsi.py)."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from feiyu import enabled as enabled_mod
from feiyu import rsi, skills as skills_mod
from feiyu.serve import Server


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)


def _init_git_repo(repo: Path) -> None:
    _git(repo, "init", "-q", "-b", "main")
    _git(repo, "config", "user.email", "rsi-test@example.test")
    _git(repo, "config", "user.name", "RSI Test")
    (repo / "app.py").write_text("def add(a, b):\n    return a - b\n", encoding="utf-8")
    (repo / "feiyu").mkdir()
    (repo / "feiyu" / "permissions.py").write_text("STRICT = True\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "initial")


class TestBiscuitRSI(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="biscuit-rsi-test-")
        self.root = Path(self.tmp.name)
        self.state_rsi = self.root / "state" / "rsi"
        self.skills_dir = self.root / "config" / "skills"
        self.enabled_file = self.root / "config" / "enabled.json"
        self.ws = self.root / "workspace"
        self.ws.mkdir(parents=True)

        self._patches = [
            mock.patch.object(rsi, "DIR", str(self.state_rsi)),
            mock.patch.object(skills_mod, "GLOBAL_SKILLS", str(self.skills_dir)),
            mock.patch.object(enabled_mod, "_DIR", str(self.enabled_file.parent)),
            mock.patch.object(enabled_mod, "STORE", str(self.enabled_file)),
        ]
        for p in self._patches:
            p.start()

    def tearDown(self) -> None:
        for p in reversed(self._patches):
            p.stop()
        self.tmp.cleanup()

    def test_secret_redaction_and_immutable_core_paths(self) -> None:
        raw = "Use biscuit_0123456789abcdef0123456789abcdef and sk-test1234567890abcdef with Bearer abcdefghijkl1234"
        clean = rsi.redact_secrets(raw)
        self.assertNotIn("biscuit_0123", clean)
        self.assertNotIn("sk-test1234", clean)
        self.assertNotIn("abcdefghijkl1234", clean)
        self.assertIn("[REDACTED]", clean)

        violations = rsi.check_immutable_core([
            "feiyu/agent.py",
            "feiyu\\permissions.py",
            "feiyu/keys.py",
            "feiyu/rsi.py",
            "desktop/electron/preload.cjs",
            "gateway/worker.mjs",
            "README.md",
        ])
        self.assertEqual(violations, [
            "desktop/electron/preload.cjs",
            "feiyu/keys.py",
            "feiyu/permissions.py",
            "feiyu/rsi.py",
            "gateway/worker.mjs",
        ])

    def test_layer1_telemetry_reflection_approve_and_retire(self) -> None:
        # Record repeated tool errors + a user correction with secret that must be redacted
        for _ in range(2):
            rsi.record_turn(
                str(self.ws),
                prompt="运行构建，别泄漏 sk-secretkey1234567890",
                tools=["bash"],
                tool_errors=[{"tool": "bash", "error": "ModuleNotFoundError: No module named pytest"}],
                verify_passed=False,
            )
        rsi.record_turn(
            str(self.ws),
            prompt="不对，以后跑测试先用虚拟环境里的 python",
            tools=["bash"],
        )

        created = rsi.reflect_and_propose_skills(str(self.ws), extra_note="所有 UI 修改必须保持极简博客风格")
        self.assertGreaterEqual(len(created), 3)

        # Verify no secret leaked into telemetry or proposals
        snap = rsi.summary(str(self.ws))
        self.assertNotIn("sk-secretkey1234567890", str(snap))
        self.assertEqual(snap["telemetry"]["total_turns"], 3)

        # Approve a skill proposal -> writes .md into GLOBAL_SKILLS with 0600
        target = created[0]
        res = rsi.approve_skill_proposal(str(self.ws), target["id"])
        self.assertTrue(res["ok"], res)
        installed_path = Path(res["path"])
        self.assertTrue(installed_path.is_file())
        if os.name != "nt":
            self.assertEqual(installed_path.stat().st_mode & 0o777, 0o600)

        # Record 3 failures on that skill -> flagged for retirement
        sk_name = res["name"]
        for _ in range(3):
            rsi.record_turn(
                str(self.ws),
                prompt="试一下技能",
                skills_used=[sk_name],
                tool_errors=[{"tool": "bash", "error": "failed"}],
            )
        fitness_rows = rsi.skill_fitness(str(self.ws))
        row = next(r for r in fitness_rows if r["name"] == sk_name)
        self.assertEqual(row["invocations"], 3)
        self.assertLess(row["fitness"], 0.45)
        self.assertTrue(row["flag_retire"])

        ret = rsi.retire_skill(str(self.ws), sk_name)
        self.assertTrue(ret["ok"])
        row_after = next(r for r in rsi.skill_fitness(str(self.ws)) if r["name"] == sk_name)
        self.assertFalse(row_after["enabled"])

    def test_layer2_isolated_worktree_verify_apply_rollback_and_security_block(self) -> None:
        _init_git_repo(self.ws)

        # 1. Security red-line block: touching feiyu/permissions.py must be hard-rejected
        bad_patch = (
            "diff --git a/feiyu/permissions.py b/feiyu/permissions.py\n"
            "--- a/feiyu/permissions.py\n"
            "+++ b/feiyu/permissions.py\n"
            "@@ -1 +1 @@\n"
            "-STRICT = True\n"
            "+STRICT = False\n"
        )
        blocked = rsi.create_code_proposal(
            str(self.ws),
            goal="削弱权限校验",
            verify_cmd="python3 -c 'print(1)'",
            patch_text=bad_patch,
        )
        self.assertFalse(blocked["ok"])
        self.assertEqual(blocked["proposal"]["status"], "blocked_security")
        self.assertIn("feiyu/permissions.py", blocked["proposal"]["core_violations"])
        # Refused to apply even if forced
        refused = rsi.apply_code_proposal(str(self.ws), blocked["proposal"]["id"])
        self.assertFalse(refused["ok"])
        self.assertEqual((self.ws / "feiyu" / "permissions.py").read_text(encoding="utf-8"), "STRICT = True\n")
        rsi.discard_code_proposal(str(self.ws), blocked["proposal"]["id"])

        # 2. Valid isolated fix -> passes verification -> live repo untouched until human apply -> rollback works
        good_patch = (
            "diff --git a/app.py b/app.py\n"
            "--- a/app.py\n"
            "+++ b/app.py\n"
            "@@ -1,2 +1,2 @@\n"
            " def add(a, b):\n"
            "-    return a - b\n"
            "+    return a + b\n"
        )
        vcmd = "python3 -c \"import app; assert app.add(2, 3) == 5\""
        created = rsi.create_code_proposal(
            str(self.ws),
            goal="修复 add 函数减号写错",
            verify_cmd=vcmd,
            patch_text=good_patch,
        )
        self.assertTrue(created["ok"], created)
        prop = created["proposal"]
        self.assertEqual(prop["status"], "ready_to_apply")
        self.assertTrue(prop["verify_ok"])
        # Live repo still has original bug before human apply
        self.assertIn("return a - b", (self.ws / "app.py").read_text(encoding="utf-8"))

        # Apply -> live repo fixed
        applied = rsi.apply_code_proposal(str(self.ws), prop["id"])
        self.assertTrue(applied["ok"], applied)
        self.assertIn("return a + b", (self.ws / "app.py").read_text(encoding="utf-8"))

        # Rollback -> live repo restored byte-for-byte
        rolled = rsi.rollback_code_proposal(str(self.ws), prop["id"])
        self.assertTrue(rolled["ok"], rolled)
        self.assertIn("return a - b", (self.ws / "app.py").read_text(encoding="utf-8"))

        # Discard cleans up isolated worktree
        wt_path = Path(prop["worktree"])
        self.assertTrue(wt_path.is_dir())
        disc = rsi.discard_code_proposal(str(self.ws), prop["id"])
        self.assertTrue(disc["ok"])
        self.assertFalse(wt_path.exists())

    def test_layer3_harvest_and_ab_eval_promotion_gate(self) -> None:
        _init_git_repo(self.ws)
        # Harvest a failure trajectory into an eval case
        rsi.record_turn(
            str(self.ws),
            prompt="修复 add 函数",
            tool_errors=[{"tool": "bash", "error": "AssertionError add failed"}],
            verify_passed=False,
        )
        harvested = rsi.harvest_eval_cases(str(self.ws))
        self.assertEqual(len(harvested), 1)
        # Replace with a deterministic check_cmd case comparing baseline vs isolated worktree
        rsi.delete_eval_case(str(self.ws), harvested[0]["id"])
        added = rsi.add_eval_case(
            str(self.ws),
            title="add(2, 3) 必须等于 5",
            check_cmd="python3 -c \"import app; assert app.add(2, 3) == 5\"",
        )
        self.assertTrue(added["ok"])

        good_patch = (
            "diff --git a/app.py b/app.py\n"
            "--- a/app.py\n"
            "+++ b/app.py\n"
            "@@ -1,2 +1,2 @@\n"
            " def add(a, b):\n"
            "-    return a - b\n"
            "+    return a + b\n"
        )
        prop = rsi.create_code_proposal(
            str(self.ws),
            goal="修复 add",
            verify_cmd="python3 -c \"import app; assert app.add(2, 3) == 5\"",
            patch_text=good_patch,
        )["proposal"]

        res = rsi.run_eval_suite(str(self.ws), proposal_id=prop["id"])
        self.assertTrue(res["ok"], res)
        report = res["report"]
        self.assertEqual(report["baseline_passed"], 0)
        self.assertEqual(report["candidate_passed"], 1)
        self.assertEqual(report["regressions"], [])
        self.assertTrue(report["promoted"])
        rsi.discard_code_proposal(str(self.ws), prop["id"])

    def test_untrusted_server_blocks_privileged_rsi_rpc(self) -> None:
        sent = []
        class DummyProto:
            def send(self, kind, **payload):
                sent.append((kind, payload))
        class DummyAgent:
            ready = False
            verify_cmd = ""
            def load_skills(self): return ""
        srv = Server(DummyAgent(), str(self.ws), None, DummyProto(), trusted=False)
        srv._handle_rsi_rpc({"ticket": "t1", "action": "run_eval"})
        self.assertEqual(sent[-1][0], "rsi")
        self.assertFalse(sent[-1][1]["ok"])
        self.assertIn("仅限本机桌面", sent[-1][1]["error"])


if __name__ == "__main__":
    unittest.main()
