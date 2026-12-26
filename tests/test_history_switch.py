"""Check explicit provider handoffs using real SDK objects, without inference."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from feiyu import compaction, history_switch, keys, native_history, session
from feiyu.agent import Feiyu


class SwitchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.project = root / "project"
        self.project.mkdir()
        for module, key, value in [(keys, "STORE", "cfg/models.json"), (keys, "STATE", "cfg/state.json"),
                                   (session, "DIR", "history")]:
            change = patch.object(module, key, str(root / value))
            change.start()
            self.addCleanup(change.stop)
        keys.add("messages", kind="anthropic", model="fixture", key="fixture", base_url=None, vision=True)
        keys.add("text", model="fixture", key="fixture", base_url=None)
        for name in ("A", "B"):
            keys.add(name, kind="chatgpt", account=name, model="fixture", key="", base_url=None, vision=True)

    def agent(self, model):
        agent = Feiyu(self.project, model=model)
        def close():
            if agent._task_store:
                agent._task_store.close()
            if getattr(agent.backend, "client", None):
                agent.backend.client.close()
        self.addCleanup(close)
        return agent

    def test_roundtrip_keeps_parallel_tools_errors_images_and_user_text(self):
        from anthropic.types import ThinkingBlock
        agent = self.agent("messages")
        task_id = agent.task_id
        agent.backend.messages = [
            dict(role="user", content="inspect both files"),
            dict(role="assistant", content=[
                ThinkingBlock(type="thinking", thinking="private", signature="signature"),
                dict(type="text", text="checking", cache_control={"type":"ephemeral"}),
                dict(type="tool_use", name="read_file", id="one", input={"path": "a"}),
                dict(type="tool_use", name="read_file", id="two", input={"path": "b"})]),
            dict(role="user", content=[
                dict(type="tool_result", tool_use_id="one", content="missing", is_error=True),
                dict(type="tool_result", tool_use_id="two", content=[
                    dict(type="text", text="pixels"), dict(type="image",
                    source=dict(type="base64", media_type="image/png", data="cGl4ZWxz"))])]),
            dict(role="assistant", content="done")]
        agent.backend.tokens_total = 719
        for target in ("A", "text", "messages", "B", "messages"):
            self.assertTrue(agent.use_model(target))
            result = native_history.export_session(agent.backend)
            compaction.check_pairs(result)
            raw = json.dumps(result, ensure_ascii=False)
            for value in ("inspect both files", "checking", "missing", "pixels", "cGl4ZWxz", "done"):
                self.assertIn(value, raw)
            self.assertNotIn("signature", raw)
            self.assertNotIn("cache_control", raw)
            self.assertEqual(agent.task_id, task_id)
            self.assertEqual(agent.backend.tokens_total, 719)
            if target == "text":
                stripped = history_switch.text_only(agent.backend.messages)
                self.assertNotIn("cGl4ZWxz", json.dumps(stripped))
                self.assertIn("cGl4ZWxz", json.dumps(agent.backend.messages))
            if target == "messages":
                self.assertFalse(any(m["role"] == "system" for m in result))
                results = result[2]["content"]
                self.assertEqual([row["tool_use_id"] for row in results], ["one", "two"])
                self.assertTrue(results[0]["is_error"])
                self.assertFalse(results[1]["is_error"])
            else:
                self.assertEqual(result[0]["role"], "system")
                self.assertEqual([m["tool_call_id"] for m in result if m["role"] == "tool"], ["one", "two"])

    def test_new_account_never_gets_original_reasoning_including_restored_alias(self):
        agent = self.agent("A")
        agent.backend.messages += [
            dict(role="user", content="one request"),
            dict(role="assistant", content="answer", account="A", encrypted_reasoning=[{"id": "hidden-block"}],
                 reasoning_content="private-thought")]
        session.save(self.project, agent)
        saved = session.load(self.project, agent.session_id)
        self.assertTrue(agent.use_model("A"))
        self.assertIn("hidden-block", str(agent.backend.messages))
        self.assertTrue(agent.use_model("B"))
        self.assertNotIn("hidden-block", str(agent.backend.messages))
        self.assertNotIn("private-thought", str(agent.backend.messages))
        self.assertIn("one request", str(agent.backend.messages))
        keys.add("A", kind="chatgpt", account="other", model="fixture", key="", base_url=None)
        restored = self.agent("text")
        self.assertTrue(restored.restore(saved))
        self.assertNotIn("hidden-block", str(restored.backend.messages))
        self.assertEqual(restored.backend.messages[-1], dict(role="assistant", content="answer"))

    def test_bad_tool_pairs_do_not_replace_old_backend_or_selection(self):
        agent = self.agent("A")
        old = agent.backend
        old.messages.append(dict(role="tool", tool_call_id="orphan", content="bad"))
        self.assertFalse(agent.use_model("messages"))
        self.assertIs(agent.backend, old)
        self.assertEqual(agent.name, "A")
        self.assertEqual(keys.pick_default(), "A")

    def test_text_only_filter_leaves_tool_arguments_untouched(self):
        args = {"type": "image", "source": "ordinary tool argument"}
        message = dict(role="assistant", content=[dict(type="tool_use", id="x", input=args)])
        self.assertEqual(history_switch.text_only([message]), [message])
