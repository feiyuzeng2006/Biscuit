"""Model-facing contract and persisted tool results for inline visual answers."""

import json
import re
from html.parser import HTMLParser

from . import enabled

NAME = "render_ui"
LIMITS = {"title": 240, "subtitle": 320, "summary": 2400, "openui_lang": 32768, "html": 32768, "css": 12288, "js": 16384}
MAX_BYTES = 49152
MAX_BLOCKS = 12
_OPENUI_ROOT = re.compile(r"(?m)^\s*root\s*=")
_SHOWN = "Visual answer displayed.\n"
_FALLBACK = "Visual answer displayed as text.\n"
_TONES = {"neutral", "ok", "alert", "accent", "blue", "muted"}
_CHART_KINDS = {"bar", "line", "area", "donut"}
_DIAGRAM_LAYOUTS = {"flow", "layers", "grid"}
_CONTROL_KINDS = {"range", "segment", "toggle", "number"}
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,31}$", re.ASCII)
_EXPR_SAFE = re.compile(r"^[A-Za-z0-9_+\-*/%^().,?:<>=!&|\s]{1,240}$", re.ASCII)

SCHEMA = {
    "name": NAME,
    "description": (
        "在对话里展示自带纯文本摘要的生成式交互视觉回答（OpenUI / Intelligent UI）。"
        "优先传 openui_lang（OpenUI Lang 声明式组件语法，省 token、原生 React 渲染图表/表格/步骤/卡片/表单，自动适配浅/深色主题），"
        "也兼容结构化 blocks 或自定义 html/css/js。"
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "title": {"type": "string", "description": "简短标题（最多 240 UTF-8 字节）"},
            "subtitle": {"type": "string", "description": "可选副标题或前提说明（最多 320 UTF-8 字节）"},
            "summary": {"type": "string", "description": "可独立阅读的纯文本答案，说明主要结论、单位及默认值（最多 2400 UTF-8 字节）"},
            "openui_lang": {
                "type": "string",
                "description": (
                    "首选：OpenUI Lang 声明式代码（最多 32 KiB）。每行 `id = Expr`，入口必须是 `root = Card([...])`，"
                    "参数全部按位置传递（不要写 key: value）。常用组件：CardHeader(title, subtitle?)、TextContent(text)、"
                    "Callout(variant, title, desc)、TagBlock([\"标签1\", \"标签2\"], \"sm\")、"
                    "Table([Col(label, [values...]), ...])、BarChart([labels], [Series(name, [values])])、"
                    "LineChart([labels], [Series(name, [values])])、PieChart([labels], [values], \"donut\")、"
                    "Tabs([TabItem(val, trigger, [content])])、Steps([StepsItem(title, desc)])、"
                    "ListBlock([ListItem(title, subtitle?)])、FollowUpBlock([FollowUpItem(text)])、"
                    "Buttons([Button(label, @ToAssistant(\"追问内容\"), \"secondary\")])。"
                ),
            },
            "blocks": {
                "type": "array",
                "description": (
                    "推荐：原生结构化交互组件数组（最多 12 项）。支持 type："
                    "metrics(items:[{label,value,delta?,tone?,note?}])、"
                    "chart(kind:bar|line|area|donut,title?,labels:[],series:[{name,values:[],tone?}],unit?,note?)、"
                    "controls(inputs:[{id,label,kind:range|segment|toggle|number,min?,max?,step?,value,unit?,options?:[{label,value}]}],"
                    "outputs:[{label,expr,unit?,decimals?,tone?,note?}],chart?:{title?,kind:bar|line|area,steps,label_prefix?,label_suffix?,series:[{name,expr,tone?}],unit?},draft_template?)、"
                    "diagram(layout:flow|layers|grid,nodes:[{id,label,badge?,summary,details?,next?:[],draft?}])、"
                    "compare(columns:[],rows:[{cells:[],badge?,highlight?,draft?}],sortable?,filterable?)、"
                    "checklist(items:[{label,note?,checked?}],draft_prefix?)、"
                    "callout(title?,text,tone?)、"
                    "actions(items:[{label,draft}])"
                ),
                "items": {"type": "object"},
            },
            "html": {"type": "string", "description": "可选自定义 HTML/SVG 片段（最多 32 KiB，与 blocks 二选一）。可用内置 .bui-* 类与 button[data-biscuit-draft]。"},
            "css": {"type": "string", "description": "可选样式（配合 html 使用，最多 12 KiB），可用 Biscuit CSS 变量"},
            "js": {"type": "string", "description": "可选原生 JavaScript（配合 html 使用，最多 16 KiB），可用 window.BiscuitUI 辅助方法"},
        },
        "required": ["title", "summary"],
        "additionalProperties": False,
    },
}

PROMPT = (
    "\n\n视觉回答：如果可视化结构、图表、数据对比表、步骤拆解或交互操作能明显帮助用户理解或做决定，"
    "可用 render_ui 展示生成式界面卡片。普通解释、简单事实和常规代码回答优先用简洁文字。每个回答通常最多一张卡。"
    "首选传 openui_lang（OpenUI Lang 声明式组件语法）：每行 `name = Comp(arg1, arg2)`，入口必须定义 `root = Card([...])`，"
    "所有已定义变量必须被父组件引用，参数严格按位置传递，交互追问按钮用 `@ToAssistant(\"...\")`；"
    "支持 CardHeader/TextContent/Callout/TagBlock/Table/BarChart/LineChart/AreaChart/PieChart/Tabs/Steps/Accordion/ListBlock/FollowUpBlock/Buttons。"
    "需要公式驱动的实时滑块计算器时可用 blocks（controls）；仅在前两者无法表达时才传自定义 html/css/js。"
    "summary 用用户的语言写成可独立阅读的纯文本，保留核心结论、单位和默认值。"
    "工具成功后无需复述卡片内容；工具无法展示时直接用文字完成回答。"
)

_CONTROLS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
_LOCAL = re.compile(r"#[\w.:-]*", re.ASCII)
_IMAGE = re.compile(r"data:image/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+={0,2}", re.I | re.ASCII)
_CSS_URL = re.compile(r"url\s*\(\s*(['\"]?)(#[\w.:-]+)\1\s*\)", re.I | re.ASCII)
_CSS_EXTERNAL = re.compile(r"(?:url|(?:-webkit-)?image-set)\s*\(|@import\b|\\", re.I)
_CLOSED_TAGS = set("script style link meta base iframe frame frameset object embed portal fencedframe form template "
                   "audio video source track picture foreignobject animate animatemotion animatetransform set".split())
_URL_ATTRS = set("href src xlink:href srcset imagesrcset action formaction ping poster data background cite manifest "
                  "longdesc profile codebase archive usemap itemtype itemid attribution-src".split())
_CSS_ATTRS = set("style fill stroke filter clip-path mask cursor marker marker-start marker-mid marker-end".split())


class InvalidAnswer(ValueError):
    pass


def mode() -> str:
    return "auto" if enabled.on("tools", NAME) else "off"


def _text(value, field, *, required=False) -> str:
    if not isinstance(value, str) or len(value) > LIMITS[field] or _CONTROLS.search(value):
        raise InvalidAnswer(f"{field} 无效或过长")
    try:
        size = len(value.encode("utf-8"))
    except UnicodeError as exc:
        raise InvalidAnswer(f"{field} 包含无效字符") from exc
    if size > LIMITS[field] or (required and not value.strip()):
        raise InvalidAnswer(f"{field} 为空或过长")
    return value.strip()


def _check_css(css):
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    if _CSS_EXTERNAL.search(_CSS_URL.sub("", css)):
        raise InvalidAnswer("样式只能引用同一图内的 SVG 标识符")


class _Markup(HTMLParser):
    def handle_starttag(self, tag, attrs):
        if tag in _CLOSED_TAGS:
            raise InvalidAnswer(f"不支持 HTML/SVG 元素 {tag}")
        for name, value in attrs:
            if name.startswith("on") or name in {"srcdoc", "autofocus", "is"}:
                raise InvalidAnswer(f"不支持属性 {name}")
            if name in _URL_ATTRS:
                value = (value or "").strip()
                local = name in {"href", "xlink:href"} and _LOCAL.fullmatch(value)
                image = (tag in {"img", "image"} and name in {"src", "href", "xlink:href"}
                         and _IMAGE.fullmatch(value))
                if not (local or image):
                    raise InvalidAnswer("只允许片段链接或内嵌位图")
            if name in _CSS_ATTRS:
                _check_css(value or "")

    def handle_decl(self, decl):
        raise InvalidAnswer("请提供 HTML/SVG 片段")


def _short(value, max_bytes=240, *, required=False, name="字段") -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str) or len(value) > max_bytes or _CONTROLS.search(value):
        raise InvalidAnswer(f"{name} 无效或过长")
    try:
        size = len(value.encode("utf-8"))
    except UnicodeError as exc:
        raise InvalidAnswer(f"{name} 包含无效字符") from exc
    if size > max_bytes or (required and not value.strip()):
        raise InvalidAnswer(f"{name} 为空或过长")
    return value.strip()


def _num(value, *, default=None, name="数值") -> float:
    if value is None and default is not None:
        return float(default)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InvalidAnswer(f"{name} 必须是数字")
    f = float(value)
    if f != f or f in (float("inf"), float("-inf")):
        raise InvalidAnswer(f"{name} 必须是有限数字")
    return f


def _tone(value, default="neutral") -> str:
    if value is None or value == "":
        return default
    if not isinstance(value, str) or value not in _TONES:
        return default
    return value


def _expr(value, name="公式") -> str:
    text = _short(value, 240, required=True, name=name)
    if not _EXPR_SAFE.fullmatch(text):
        raise InvalidAnswer(f"{name} 含不支持的字符")
    return text


def _validate_block(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise InvalidAnswer("组件必须是对象")
    kind = raw.get("type")
    if kind == "metrics":
        items = raw.get("items")
        if not isinstance(items, list) or not (1 <= len(items) <= 8):
            raise InvalidAnswer("metrics.items 需包含 1-8 项")
        out = []
        for item in items:
            if not isinstance(item, dict):
                raise InvalidAnswer("metrics 项无效")
            entry = {
                "label": _short(item.get("label"), 80, required=True, name="指标名称"),
                "value": _short(str(item.get("value", "")) if isinstance(item.get("value"), (int, float)) else item.get("value"), 80, required=True, name="指标数值"),
                "tone": _tone(item.get("tone")),
            }
            if delta := _short(item.get("delta"), 48, name="指标变化"):
                entry["delta"] = delta
            if note := _short(item.get("note"), 160, name="指标说明"):
                entry["note"] = note
            out.append(entry)
        return {"type": "metrics", "items": out}

    if kind == "chart":
        ckind = raw.get("kind")
        if ckind not in _CHART_KINDS:
            raise InvalidAnswer("chart.kind 仅支持 bar/line/area/donut")
        labels = raw.get("labels")
        series = raw.get("series")
        if not isinstance(labels, list) or not (1 <= len(labels) <= 24):
            raise InvalidAnswer("chart.labels 需包含 1-24 项")
        clean_labels = [_short(str(x), 48, required=True, name="图表标签") for x in labels]
        if not isinstance(series, list) or not (1 <= len(series) <= 5):
            raise InvalidAnswer("chart.series 需包含 1-5 组数据")
        clean_series = []
        for row in series:
            if not isinstance(row, dict):
                raise InvalidAnswer("chart.series 项无效")
            vals = row.get("values")
            if not isinstance(vals, list) or len(vals) != len(clean_labels):
                raise InvalidAnswer("chart.series.values 长度必须与 labels 一致")
            clean_series.append({
                "name": _short(row.get("name"), 64, required=True, name="系列名称"),
                "values": [_num(v, name="图表数据") for v in vals],
                "tone": _tone(row.get("tone"), "blue"),
            })
        block = {"type": "chart", "kind": ckind, "labels": clean_labels, "series": clean_series}
        if title := _short(raw.get("title"), 120, name="图表标题"):
            block["title"] = title
        if unit := _short(raw.get("unit"), 24, name="图表单位"):
            block["unit"] = unit
        if note := _short(raw.get("note"), 200, name="图表说明"):
            block["note"] = note
        return block

    if kind == "controls":
        inputs = raw.get("inputs")
        outputs = raw.get("outputs")
        if not isinstance(inputs, list) or not (1 <= len(inputs) <= 8):
            raise InvalidAnswer("controls.inputs 需包含 1-8 项")
        if not isinstance(outputs, list) or not (1 <= len(outputs) <= 8):
            raise InvalidAnswer("controls.outputs 需包含 1-8 项")
        clean_inputs = []
        seen_ids = set()
        for item in inputs:
            if not isinstance(item, dict):
                raise InvalidAnswer("controls.inputs 项无效")
            cid = _short(item.get("id"), 32, required=True, name="参数 id")
            if not _IDENT.fullmatch(cid) or cid in seen_ids or cid == "step":
                raise InvalidAnswer(f"参数 id 无效或重复: {cid}")
            seen_ids.add(cid)
            ckind = item.get("kind", "range")
            if ckind not in _CONTROL_KINDS:
                raise InvalidAnswer("controls.inputs.kind 无效")
            entry = {
                "id": cid,
                "label": _short(item.get("label"), 80, required=True, name="参数名称"),
                "kind": ckind,
            }
            if unit := _short(item.get("unit"), 24, name="参数单位"):
                entry["unit"] = unit
            if ckind in ("range", "number"):
                lo = _num(item.get("min"), default=0, name="最小值")
                hi = _num(item.get("max"), default=100, name="最大值")
                if hi <= lo:
                    raise InvalidAnswer("最大值必须大于最小值")
                step = _num(item.get("step"), default=1, name="步长")
                if step <= 0:
                    raise InvalidAnswer("步长必须大于 0")
                val = _num(item.get("value"), default=lo, name="默认值")
                entry.update({"min": lo, "max": hi, "step": step, "value": max(lo, min(hi, val))})
            elif ckind == "toggle":
                entry["value"] = 1 if bool(item.get("value")) else 0
            elif ckind == "segment":
                opts = item.get("options")
                if not isinstance(opts, list) or not (2 <= len(opts) <= 6):
                    raise InvalidAnswer("segment.options 需包含 2-6 项")
                clean_opts = []
                for opt in opts:
                    if not isinstance(opt, dict):
                        raise InvalidAnswer("segment 选项无效")
                    clean_opts.append({
                        "label": _short(opt.get("label"), 48, required=True, name="选项名"),
                        "value": _num(opt.get("value"), name="选项值"),
                    })
                val = _num(item.get("value"), default=clean_opts[0]["value"], name="默认选项")
                entry["options"] = clean_opts
                entry["value"] = val if any(o["value"] == val for o in clean_opts) else clean_opts[0]["value"]
            clean_inputs.append(entry)
        clean_outputs = []
        for item in outputs:
            if not isinstance(item, dict):
                raise InvalidAnswer("controls.outputs 项无效")
            decimals = int(_num(item.get("decimals"), default=2, name="小数位"))
            entry = {
                "label": _short(item.get("label"), 80, required=True, name="结果名称"),
                "expr": _expr(item.get("expr"), "计算公式"),
                "decimals": max(0, min(6, decimals)),
                "tone": _tone(item.get("tone")),
            }
            if unit := _short(item.get("unit"), 24, name="结果单位"):
                entry["unit"] = unit
            if note := _short(item.get("note"), 160, name="结果说明"):
                entry["note"] = note
            clean_outputs.append(entry)
        block = {"type": "controls", "inputs": clean_inputs, "outputs": clean_outputs}
        if isinstance(raw.get("chart"), dict):
            ch = raw["chart"]
            ckind = ch.get("kind", "line")
            if ckind not in {"bar", "line", "area"}:
                raise InvalidAnswer("controls.chart.kind 仅支持 bar/line/area")
            steps = int(_num(ch.get("steps"), default=10, name="步数"))
            if not (2 <= steps <= 24):
                raise InvalidAnswer("controls.chart.steps 需在 2-24 之间")
            series = ch.get("series")
            if not isinstance(series, list) or not (1 <= len(series) <= 4):
                raise InvalidAnswer("controls.chart.series 需包含 1-4 组")
            clean_series = [{
                "name": _short(s.get("name"), 64, required=True, name="曲线名称"),
                "expr": _expr(s.get("expr"), "曲线公式"),
                "tone": _tone(s.get("tone"), "blue"),
            } for s in series if isinstance(s, dict)]
            if len(clean_series) != len(series):
                raise InvalidAnswer("controls.chart.series 项无效")
            cobj = {"kind": ckind, "steps": steps, "series": clean_series}
            if t := _short(ch.get("title"), 120, name="联动图标题"):
                cobj["title"] = t
            if lp := _short(ch.get("label_prefix"), 16, name="标签前缀"):
                cobj["label_prefix"] = lp
            if ls := _short(ch.get("label_suffix"), 16, name="标签后缀"):
                cobj["label_suffix"] = ls
            if u := _short(ch.get("unit"), 24, name="联动图单位"):
                cobj["unit"] = u
            block["chart"] = cobj
        if draft_tpl := _short(raw.get("draft_template"), 600, name="草稿模板"):
            block["draft_template"] = draft_tpl
        return block

    if kind == "diagram":
        layout = raw.get("layout", "flow")
        if layout not in _DIAGRAM_LAYOUTS:
            raise InvalidAnswer("diagram.layout 仅支持 flow/layers/grid")
        nodes = raw.get("nodes")
        if not isinstance(nodes, list) or not (2 <= len(nodes) <= 12):
            raise InvalidAnswer("diagram.nodes 需包含 2-12 个节点")
        clean_nodes = []
        ids = set()
        for node in nodes:
            if not isinstance(node, dict):
                raise InvalidAnswer("diagram.nodes 项无效")
            nid = _short(node.get("id"), 40, required=True, name="节点 id")
            if nid in ids:
                raise InvalidAnswer(f"节点 id 重复: {nid}")
            ids.add(nid)
            entry = {
                "id": nid,
                "label": _short(node.get("label"), 80, required=True, name="节点名称"),
                "summary": _short(node.get("summary"), 200, required=True, name="节点摘要"),
            }
            if badge := _short(node.get("badge"), 32, name="节点徽标"):
                entry["badge"] = badge
            if details := _short(node.get("details"), 600, name="节点详情"):
                entry["details"] = details
            if isinstance(node.get("next"), list):
                entry["next"] = [_short(n, 40, required=True, name="下游节点") for n in node["next"][:6]]
            if draft := _short(node.get("draft"), 400, name="节点追问"):
                entry["draft"] = draft
            clean_nodes.append(entry)
        for node in clean_nodes:
            if "next" in node:
                node["next"] = [n for n in node["next"] if n in ids and n != node["id"]]
        block = {"type": "diagram", "layout": layout, "nodes": clean_nodes}
        if title := _short(raw.get("title"), 120, name="图解标题"):
            block["title"] = title
        return block

    if kind == "compare":
        columns = raw.get("columns")
        rows = raw.get("rows")
        if not isinstance(columns, list) or not (2 <= len(columns) <= 6):
            raise InvalidAnswer("compare.columns 需包含 2-6 列")
        if not isinstance(rows, list) or not (1 <= len(rows) <= 20):
            raise InvalidAnswer("compare.rows 需包含 1-20 行")
        clean_cols = [_short(str(c), 64, required=True, name="列名") for c in columns]
        clean_rows = []
        for row in rows:
            if not isinstance(row, dict):
                raise InvalidAnswer("compare.rows 项无效")
            cells = row.get("cells")
            if not isinstance(cells, list) or len(cells) != len(clean_cols):
                raise InvalidAnswer("compare.rows.cells 长度必须与列数一致")
            entry = {"cells": [_short(str(c), 160, name="单元格") for c in cells]}
            if badge := _short(row.get("badge"), 32, name="行标签"):
                entry["badge"] = badge
            if row.get("highlight"):
                entry["highlight"] = True
            if draft := _short(row.get("draft"), 400, name="行追问"):
                entry["draft"] = draft
            clean_rows.append(entry)
        return {
            "type": "compare",
            "columns": clean_cols,
            "rows": clean_rows,
            "sortable": bool(raw.get("sortable", True)),
            "filterable": bool(raw.get("filterable", len(clean_rows) >= 4)),
        }

    if kind == "checklist":
        items = raw.get("items")
        if not isinstance(items, list) or not (1 <= len(items) <= 16):
            raise InvalidAnswer("checklist.items 需包含 1-16 项")
        clean_items = []
        for item in items:
            if not isinstance(item, dict):
                raise InvalidAnswer("checklist 项无效")
            entry = {
                "label": _short(item.get("label"), 140, required=True, name="清单项"),
                "checked": bool(item.get("checked", False)),
            }
            if note := _short(item.get("note"), 200, name="清单说明"):
                entry["note"] = note
            clean_items.append(entry)
        block = {"type": "checklist", "items": clean_items}
        if prefix := _short(raw.get("draft_prefix"), 200, name="草稿前缀"):
            block["draft_prefix"] = prefix
        return block

    if kind == "callout":
        block = {
            "type": "callout",
            "text": _short(raw.get("text"), 600, required=True, name="提示正文"),
            "tone": _tone(raw.get("tone")),
        }
        if title := _short(raw.get("title"), 100, name="提示标题"):
            block["title"] = title
        return block

    if kind == "actions":
        items = raw.get("items")
        if not isinstance(items, list) or not (1 <= len(items) <= 6):
            raise InvalidAnswer("actions.items 需包含 1-6 项")
        clean_items = []
        for item in items:
            if not isinstance(item, dict):
                raise InvalidAnswer("actions 项无效")
            clean_items.append({
                "label": _short(item.get("label"), 64, required=True, name="按钮文案"),
                "draft": _short(item.get("draft"), 600, required=True, name="草稿内容"),
            })
        return {"type": "actions", "items": clean_items}

    raise InvalidAnswer(f"不支持的视觉组件类型: {kind}")


def fallback(args: dict) -> dict:
    return {field: _text(args.get(field), field, required=True) for field in ("title", "summary")}


def validate(args: dict) -> dict:
    answer = fallback(args)
    if args.get("subtitle"):
        answer["subtitle"] = _text(args.get("subtitle"), "subtitle")
    raw_openui = args.get("openui_lang")
    if isinstance(raw_openui, str) and raw_openui.strip():
        code = _text(raw_openui, "openui_lang", required=True)
        if not _OPENUI_ROOT.search(code):
            raise InvalidAnswer("openui_lang 缺少 root = 入口定义")
        answer["openui_lang"] = code
        if len(json.dumps(answer, ensure_ascii=False).encode("utf-8")) > MAX_BYTES:
            raise InvalidAnswer("视觉回答超过 48 KiB")
        return answer
    raw_blocks = args.get("blocks")
    if isinstance(raw_blocks, list) and raw_blocks:
        if len(raw_blocks) > MAX_BLOCKS:
            raise InvalidAnswer("视觉组件过多")
        answer["blocks"] = [_validate_block(item) for item in raw_blocks]
        if len(json.dumps(answer, ensure_ascii=False).encode("utf-8")) > MAX_BYTES:
            raise InvalidAnswer("视觉回答超过 48 KiB")
        return answer
    for field in ("html", "css", "js"):
        answer[field] = _text(args.get(field, ""), field, required=field == "html")
    if sum(len(value.encode("utf-8")) for value in answer.values()) > MAX_BYTES:
        raise InvalidAnswer("视觉回答超过 48 KiB")
    parser = _Markup()
    try:
        parser.feed(answer["html"])
        parser.close()
    except AssertionError as exc:
        raise InvalidAnswer("HTML/SVG 片段格式无效") from exc
    _check_css(answer["css"])
    return answer


def result_text(answer: dict) -> str:
    return (_SHOWN if ("openui_lang" in answer or "blocks" in answer or "html" in answer) else _FALLBACK) + answer["summary"]


def restore(args, result) -> dict | None:
    if not isinstance(result, str) or not result.startswith((_SHOWN, _FALLBACK)):
        return None
    if isinstance(args, str) and len(args) <= MAX_BYTES * 6 + 1024:
        try:
            args = json.loads(args)
        except (ValueError, RecursionError):
            return None
    if not isinstance(args, dict):
        return None
    try:
        plain = fallback(args)
        summary = result.split("\n", 1)[1]
        if summary != plain["summary"] and not summary.startswith(plain["summary"] + "\n\n---\n\n"):
            return None
        if result.startswith(_SHOWN):
            try:
                return validate(args)
            except InvalidAnswer:
                pass
        return plain
    except InvalidAnswer:
        return None


def history_rows(messages) -> list[dict]:
    """Project speech and completed visual answers from either native history shape."""
    from .providers import _field

    out = []
    pending = {}

    def append_visual(call_id, content):
        if not isinstance(call_id, str) or call_id not in pending:
            return
        answer = restore(pending.pop(call_id), content)
        if answer is not None:
            out.append({"role": "assistant", "visual": answer})

    for msg in messages or []:
        if not isinstance(msg, dict):
            continue
        role, content = msg.get("role"), msg.get("content")
        if role == "tool":
            append_visual(msg.get("tool_call_id"), content)
            continue
        if role not in ("assistant", "user"):
            continue
        if role == "assistant":
            for call in msg.get("tool_calls") or ():
                fn = _field(call, "function")
                cid = _field(call, "id")
                if _field(fn, "name") == NAME and isinstance(cid, str):
                    pending[cid] = _field(fn, "arguments")
        if isinstance(content, str):
            if text := content.strip():
                out.append({"role": role, "text": text})
            continue
        for block in content if isinstance(content, list) else ():
            kind = _field(block, "type")
            if kind == "text":
                if text := (_field(block, "text") or "").strip():
                    out.append({"role": "assistant", "text": text})
            elif kind == "tool_use" and role == "assistant" and _field(block, "name") == NAME:
                cid = _field(block, "id")
                if isinstance(cid, str):
                    pending[cid] = _field(block, "input")
            elif kind == "tool_result" and role == "user" and not _field(block, "is_error"):
                append_visual(_field(block, "tool_use_id"), _field(block, "content"))
    return out


def restore_compacted(rows) -> list[dict]:
    restored = []
    for row in rows if isinstance(rows, list) else ():
        if not isinstance(row, dict):
            continue
        try:
            plain = fallback(row)
        except InvalidAnswer:
            continue
        try:
            restored.append(validate(row))
        except InvalidAnswer:
            restored.append(plain)
    return restored
