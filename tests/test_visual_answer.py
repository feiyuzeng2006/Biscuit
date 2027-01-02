import contextlib
import io
import json
from types import SimpleNamespace

import pytest

from feiyu import enabled, events, serve, session, visual_answer
from feiyu.agent import Feiyu
from tests.fakes import FakeBackend, call


ANSWER = {
    "title": "单位转换",
    "summary": "2 米等于 200 厘米。\n每米等于 100 厘米。",
    "html": '<label>米 <input id="meters" type="range"></label><output for="meters">200 cm</output>',
    "css": "output {color: var(--text)}",
    "js": "document.querySelector('input').oninput = e => { document.querySelector('output').value = e.target.value * 100; };",
}


@pytest.fixture
def agent(tmp_path, monkeypatch):
    monkeypatch.setattr(enabled, "_DIR", str(tmp_path / "config"))
    monkeypatch.setattr(enabled, "STORE", str(tmp_path / "config/enabled.json"))
    monkeypatch.setattr(session, "DIR", str(tmp_path / "sessions"))
    instance = Feiyu(tmp_path)
    instance.name = "fixture"
    instance.backend = FakeBackend([])
    instance.apply_toggles()
    return instance


def test_tool_is_conversation_only_and_accepts_svg_fragment(agent):
    mutations = []
    agent.toolbox.on_mutation = mutations.append
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">'
           '<defs><linearGradient id="paint"/></defs><rect width="20" height="20" fill="url(#paint)"/>'
           '</svg>')
    answer = {**ANSWER, "html": svg}
    result = agent.toolbox.run(visual_answer.NAME, answer)
    assert not result.is_error
    assert result.visual == answer
    assert result.summary == ANSWER["summary"]
    assert not mutations
    spec = agent.toolbox.execution.spec(visual_answer.NAME)
    assert (spec.scope, spec.network, spec.effects, spec.concurrency) == ('conversation', 'none', 'presentation', 'serial')


@pytest.mark.parametrize("patch", [
    {"html": '<img src="https://example.test/asset">'},
    {"html": '<img src="data:image/svg+xml;base64,AAAA">'},
    {"html": '<a href="&#x6a;avascript:alert(1)">link</a>'},
    {"html": '<svg><use xlink:href="//example.test/icons#mark"/></svg>'},
    {"html": '<script>void 0</script>'},
    {"html": '<div onclick="void 0">Answer</div>'},
    {"html": '<meta http-equiv="refresh" content="0;url=/">'},
    {"html": '<!DOCTYPE html><p>Answer</p>'},
    {"html": '<div style="background:url(https://example.test)">Answer</div>'},
    {"css": '@import "external.css";'},
    {"css": r'div { background: u\72l(external.png); }'},
    {"css": 'div { background: image-set("external.png" 1x); }'},
    {"html": "中" * 11000},
    {"js": "x" * 16385},
    {"js": "\ud800"},
    {"html": "<p>" + "x" * 32000 + "</p>", "css": "x" * 11000, "js": "x" * 10000},
])
def test_unsafe_or_oversized_payload_uses_only_the_summary(agent, patch):
    args = ANSWER | patch
    result = agent.toolbox.run(visual_answer.NAME, args)
    assert not result.is_error
    assert result.visual == visual_answer.fallback(ANSWER)
    assert visual_answer.restore(json.dumps(args), result.content) == result.visual


@pytest.mark.parametrize("patch", [{"title": "界" * 81}, {"summary": " "}, {"summary": "a\x1b[b"}, {"summary": 10}])
def test_invalid_required_plain_text_returns_error(agent, patch):
    result = agent.toolbox.run(visual_answer.NAME, ANSWER | patch)
    assert result.is_error
    assert result.visual is None


def test_settings_toggle_persists_updates_live_schema_and_prompt(agent):
    output = io.StringIO()
    server = serve.Server(agent, agent.toolbox.root, agent.trace, serve.Protocol(output))
    assert visual_answer.mode() == "auto"
    assert any(row["function"]["name"] == visual_answer.NAME for row in agent.backend.tools)
    assert "视觉回答：" in agent.context_layers.rules

    server.toggle("tool", visual_answer.NAME, False)
    assert json.loads(output.getvalue())["visual_mode"] == "off"
    assert enabled.disabled("tools") == {visual_answer.NAME}
    assert all(row["function"]["name"] != visual_answer.NAME for row in agent.backend.tools)
    assert "视觉回答：" not in agent.context_layers.rules
    assert agent.toolbox.run(visual_answer.NAME, ANSWER).is_error
    assert all(row["name"] != visual_answer.NAME for row in Feiyu(agent.toolbox.root).tool_schemas())

    output.seek(0)
    output.truncate()
    server.toggle("tool", visual_answer.NAME, True)
    assert json.loads(output.getvalue())["visual_mode"] == "auto"
    assert any(row["function"]["name"] == visual_answer.NAME for row in agent.backend.tools)

    output.seek(0)
    output.truncate()
    server.run_command("/visual off")
    assert visual_answer.mode() == "off"
    server.run_command("/visual auto")
    assert visual_answer.mode() == "auto"


def test_protocol_emits_validated_payload_and_session_restores(agent, monkeypatch):
    agent.backend.script = [("可以试试这个。", [call("widget", visual_answer.NAME, **ANSWER)]), ("换算完成。", [])]
    wire = io.StringIO()
    terminal = io.StringIO()
    proto = serve.Protocol(wire)
    server = serve.Server(agent, agent.toolbox.root, agent.trace, proto)
    with events.frontend(agent, lambda kind, payload: proto.send(kind, **payload)), contextlib.redirect_stdout(terminal):
        server.handle_prompt("把米换算成厘米")
    rows = [json.loads(line) for line in wire.getvalue().splitlines()]
    visual_events = [row for row in rows if row["kind"] == "visual_answer"]
    assert len(visual_events) == 1
    assert visual_events[0]["answer"] == ANSWER
    assert ANSWER["summary"] in terminal.getvalue()
    assert ANSWER["js"] not in terminal.getvalue()
    assert not any(row.get("args", {}).get("html") for row in rows)

    saved = session.load(agent.toolbox.root, agent.session_id)
    restored = Feiyu(agent.toolbox.root)

    def load_fixture(name):
        restored.name = name
        restored.backend = FakeBackend([])
        return True

    monkeypatch.setattr(restored, "use_model", load_fixture)
    agent._task_store.close()
    assert restored.restore(saved)
    assert serve.history_view(restored) == [
        {"role": "user", "text": "把米换算成厘米"},
        {"role": "assistant", "text": "可以试试这个。"},
        {"role": "assistant", "visual": ANSWER},
        {"role": "assistant", "text": "换算完成。"},
    ]
    restored._task_store.close()


def test_anthropic_history_requires_prior_call_and_successful_matching_result():
    output = visual_answer.result_text(ANSWER)
    rows = [
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "ok", "content": output}]},
        {"role": "assistant", "content": [
            {"type": "tool_use", "id": cid, "name": name, "input": ANSWER}
            for cid, name in [("ok", visual_answer.NAME), ("failed", visual_answer.NAME),
                              ("other", "read_file"), ("missing", visual_answer.NAME)]
        ]},
        {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": cid, "content": output, "is_error": cid == "failed"}
            for cid in ("ok", "failed", "other")
        ]},
    ]
    assert serve.history_view(SimpleNamespace(backend=SimpleNamespace(messages=rows))) == [
        {"role": "assistant", "visual": ANSWER},
    ]


def test_compaction_preserves_the_card_outside_model_context(agent):
    agent.backend.script = [("", [call("widget", visual_answer.NAME, **ANSWER)]), ("换算完成。", [])]
    agent.send("把米换算成厘米")
    assert agent.compact() == "这是摘要"
    assert not any(message.get("tool_calls") for message in agent.backend.messages)
    assert serve.history_view(agent)[-1] == {"role": "assistant", "visual": ANSWER}
    assert agent.compact() == "这是摘要"
    saved = session.load(agent.toolbox.root, agent.session_id)
    assert saved["compacted_visual_answers"] == [ANSWER]
    assert visual_answer.restore_compacted(saved["compacted_visual_answers"]) == [ANSWER]
    agent._task_store.close()


NATIVE_BLOCKS_ANSWER = {
    "title": "复利与架构交互探索",
    "subtitle": "拖动参数实时重算曲线，并可点击分步查看架构节点。",
    "summary": "本金 10 万、年化 5% 复利 10 年后约 16.29 万，累计收益 6.29 万。",
    "blocks": [
        {
            "type": "controls",
            "inputs": [
                {"id": "p", "label": "本金", "kind": "range", "min": 1, "max": 100, "step": 1, "value": 10, "unit": "万"},
                {"id": "r", "label": "年化利率", "kind": "range", "min": 1, "max": 15, "step": 0.5, "value": 5, "unit": "%"},
                {"id": "compound", "label": "计息方式", "kind": "segment",
                 "options": [{"label": "复利", "value": 1}, {"label": "单利", "value": 0}], "value": 1},
            ],
            "outputs": [
                {"label": "10年后总额", "expr": "compound ? p * pow(1 + r / 100, 10) : p * (1 + r / 100 * 10)",
                 "unit": "万", "decimals": 2, "tone": "accent"},
                {"label": "累计收益", "expr": "(compound ? p * pow(1 + r / 100, 10) : p * (1 + r / 100 * 10)) - p",
                 "unit": "万", "decimals": 2, "tone": "ok"},
            ],
            "chart": {
                "title": "10 年增长曲线",
                "kind": "area",
                "steps": 10,
                "label_prefix": "第",
                "label_suffix": "年",
                "series": [
                    {"name": "总额", "expr": "compound ? p * pow(1 + r / 100, step) : p * (1 + r / 100 * step)", "tone": "blue"},
                    {"name": "本金", "expr": "p", "tone": "muted"},
                ],
                "unit": "万",
            },
            "draft_template": "按本金 {{p}} 万、年化 {{r}}% 算出 10 年总额 {{out0}} 万，请给配置建议。",
        },
        {
            "type": "diagram",
            "title": "Attention 三步流",
            "layout": "flow",
            "nodes": [
                {"id": "qkv", "label": "Q/K/V 投影", "badge": "Step 1", "summary": "线性映射为查询、键、值",
                 "details": "输入隐状态分别乘以 Wq/Wk/Wv 得到三组向量。", "next": ["score"]},
                {"id": "score", "label": "缩放点积", "badge": "Step 2", "summary": "QKᵀ / √dₖ + Softmax",
                 "details": "归一化相关性权重，防止维度过大导致梯度消失。", "next": ["out"],
                 "draft": "解释为什么要点积后除以 sqrt(d_k)"},
                {"id": "out", "label": "加权汇聚", "badge": "Step 3", "summary": "权重乘以 V 输出上下文向量"},
            ],
        },
        {
            "type": "compare",
            "columns": ["模型", "价格", "场景"],
            "rows": [
                {"cells": ["DeepSeek V4", "$0.28/M", "高频日常编码"], "badge": "推荐", "highlight": True},
                {"cells": ["Grok 4.7", "$1.50/M", "长推理探索"]},
            ],
            "sortable": True,
            "filterable": True,
        },
        {
            "type": "checklist",
            "items": [
                {"label": "开启沙箱隔离", "checked": True},
                {"label": "核对浅深色对比度", "checked": False},
            ],
            "draft_prefix": "待办：",
        },
        {"type": "callout", "title": "提示", "text": "所有计算均在离线沙箱内即时完成。", "tone": "blue"},
        {"type": "actions", "items": [{"label": "换一组利率对比", "draft": "请对比 3%、5%、8% 三档年化收益"}]},
    ],
}


def test_native_declarative_blocks_validate_and_restore(agent):
    result = agent.toolbox.run(visual_answer.NAME, NATIVE_BLOCKS_ANSWER)
    assert not result.is_error
    assert result.visual["blocks"][0]["type"] == "controls"
    assert result.visual["blocks"][1]["type"] == "diagram"
    assert result.visual["subtitle"] == NATIVE_BLOCKS_ANSWER["subtitle"]
    assert visual_answer.restore(json.dumps(NATIVE_BLOCKS_ANSWER), result.content) == result.visual


@pytest.mark.parametrize("bad_blocks", [
    [{"type": "unknown"}],
    [{"type": "chart", "kind": "pie", "labels": ["A"], "series": [{"name": "s", "values": [1]}]}],
    [{"type": "chart", "kind": "bar", "labels": ["A", "B"], "series": [{"name": "s", "values": [1]}]}],
    [{"type": "controls", "inputs": [{"id": "step", "label": "x", "kind": "range", "value": 1}],
      "outputs": [{"label": "y", "expr": "1"}]}],
    [{"type": "controls", "inputs": [{"id": "p", "label": "p", "kind": "range", "value": 1}],
      "outputs": [{"label": "y", "expr": 'alert("xss")'}]}],
    [{"type": "diagram", "layout": "flow", "nodes": [{"id": "only", "label": "one", "summary": "too few"}]}],
])
def test_invalid_blocks_degrade_to_plain_text_summary(agent, bad_blocks):
    args = {"title": "坏组件测试", "summary": "仍保留纯文本摘要。", "blocks": bad_blocks}
    result = agent.toolbox.run(visual_answer.NAME, args)
    assert not result.is_error
    assert result.visual == {"title": "坏组件测试", "summary": "仍保留纯文本摘要。"}


def test_openui_lang_validates_restores_and_rejects_invalid(agent):
    code = (
        'root = Card([header, tags, tbl, acts])\n'
        'header = CardHeader("模型对比", "OpenUI Lang 原生渲染")\n'
        'tags = TagBlock(["省 67% Token"], "sm")\n'
        'tbl = Table([Col("模型", ["DeepSeek", "Grok"]), Col("延迟", ["快", "中"])])\n'
        'acts = Buttons([Button("继续对比", @ToAssistant("请展开对比吞吐"), "secondary")])'
    )
    args = {"title": "模型对比", "summary": "DeepSeek 更快，适合日常编码。", "openui_lang": code}
    result = agent.toolbox.run(visual_answer.NAME, args)
    assert not result.is_error
    assert result.visual["openui_lang"] == code
    assert result.content.startswith("Visual answer displayed.\n")
    assert visual_answer.restore(json.dumps(args), result.content) == result.visual
    assert visual_answer.restore_compacted([result.visual]) == [result.visual]

    bad_args = {"title": "缺少入口", "summary": "回退为纯文本。", "openui_lang": 'card = Card([])'}
    bad_res = agent.toolbox.run(visual_answer.NAME, bad_args)
    assert not bad_res.is_error
    assert bad_res.visual == {"title": "缺少入口", "summary": "回退为纯文本。"}
