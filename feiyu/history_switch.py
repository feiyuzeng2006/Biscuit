"""Public conversation data for an explicit switch between model routes.

Same-route histories stay native. Route changes keep tool call IDs and results
together, without carrying a provider's private reasoning, signatures, cache
markers or stale system instructions into another provider's request.
"""
import hashlib
import json
import re

from . import compaction, native_history
from .providers import AnthropicBackend, OpenAICompatBackend


class IncompatibleHistory(ValueError):
    pass


def route(backend, name):
    # Subclasses can implement their own storage and message formats even
    # when they share the parent tool and token bookkeeping.
    from .responses import ChatGPTBackend
    if type(backend) is AnthropicBackend:
        kind = "anthropic"
    elif type(backend) in (OpenAICompatBackend, ChatGPTBackend):
        kind = "openai"
    else:
        return None  # Custom backends own their native persistence contract.
    # Don't store a URL, key or account name in the format marker.
    origin = str(getattr(getattr(backend, "client", None), "base_url", ""))
    identity = json.dumps([name, getattr(backend, "model", ""), origin, getattr(backend, "account", None)])
    return kind + "/" + hashlib.sha256(identity.encode()).hexdigest()


def _parts(content, target):
    if isinstance(content, str):
        return [{"type": "text", "text": content}] if content else []
    parts = []
    for block in content or ():
        kind = block["type"]
        if kind == "text" and block.get("text"):
            parts.append(dict(type="text", text=block["text"]))
        elif kind in ("image", "image_url"):
            if kind == "image":
                src = block["source"]
                if src["type"] != "base64":
                    raise IncompatibleHistory
                media, data = src["media_type"], src["data"]
            else:
                info, data = block["image_url"]["url"].split(",", 1)
                if not info.startswith("data:") or not info.endswith(";base64"):
                    raise IncompatibleHistory
                media = info[5:-7]
            if not re.fullmatch(r"image/(?:png|webp|gif|jpeg)", media):
                raise IncompatibleHistory
            if target == "openai":
                parts.append(dict(type="image_url", image_url=dict(url=f"data:{media};base64,{data}")))
            else:
                parts.append(dict(type="image", source=dict(type="base64", media_type=media, data=data)))
        elif kind not in ("text", "tool_use", "tool_result", "thinking", "redacted_thinking"):
            raise IncompatibleHistory
    return parts


def _body(parts):
    if len(parts) == 1 and parts[0]["type"] == "text":
        return parts[0]["text"]
    return parts or None


def _openai(messages):
    for message in messages:
        role = message["role"]
        if role == "system":
            continue
        if role == "tool":
            yield dict(role="tool", tool_call_id=message["tool_call_id"], content=message["content"])
            continue
        if role not in ("user", "assistant"):
            raise IncompatibleHistory
        content = message.get("content")
        body = _parts(content, "openai")
        calls = []
        for item in message.get("tool_calls") or ():
            fn = item["function"]
            calls.append(dict(id=item["id"], type="function",
                              function=dict(name=fn["name"], arguments=fn["arguments"])))
        for item in content if isinstance(content, list) else ():
            if item["type"] == "tool_use" and role == "assistant":
                fn = dict(name=item["name"], arguments=json.dumps(item["input"], ensure_ascii=False))
                calls.append(dict(id=item["id"], type="function", function=fn))
            if item["type"] == "tool_result" and role == "user":
                parts = _parts(item["content"], "openai")
                text = "\n".join(p["text"] for p in parts if p["type"] == "text")
                if item.get("is_error"):
                    text = "错误: " + text
                yield dict(role="tool", tool_call_id=item["tool_use_id"], content=text)
                body.extend(p for p in parts if p["type"] == "image_url")
        if body or calls:
            result = dict(role=role, content=_body(body))
            if calls:
                result["tool_calls"] = calls
            yield result


def _anthropic(messages):
    results = []
    for message in messages:
        role = message["role"]
        if role == "tool":
            text = message["content"]
            results.append(dict(type="tool_result", tool_use_id=message["tool_call_id"],
                                content=text, is_error=text.startswith("错误: ")))
            continue
        if results:
            yield dict(role="user", content=results)
            results = []
        body = _parts(message.get("content"), "anthropic")
        for call in message.get("tool_calls") or ():
            fn = call["function"]
            args = json.loads(fn["arguments"])
            if not isinstance(args, dict):
                raise IncompatibleHistory
            body.append(dict(type="tool_use", id=call["id"], name=fn["name"], input=args))
        if body:
            yield dict(role=role, content=_body(body))
    if results:
        yield dict(role="user", content=results)


def adapt(messages, previous, destination):
    if not previous or not destination or previous == destination:
        return messages
    try:
        plain = native_history.plain(messages)
        compaction.check_pairs(plain)
        outgoing = _openai(plain)
        converted = list(_anthropic(outgoing) if destination.startswith("anthropic/") else outgoing)
        compaction.check_pairs(converted)
        return converted
    except (AttributeError, ValueError, TypeError, KeyError) as exc:
        raise IncompatibleHistory("无法完整转换这段对话。请保留当前模型，或新建会话再切换。") from exc


def text_only(messages):
    """Suppress historical images on a text-only request without erasing them
    from the session or changing JSON objects supplied as arguments to tools."""
    def strip(block):
        if not isinstance(block, dict):
            return block
        if block.get("type") in ("image", "image_url"):
            return dict(type="text", text="（历史图片未发送给当前纯文本模型）")
        if block.get("type") == "tool_result" and isinstance(block.get("content"), list):
            return {**block, "content": [strip(p) for p in block["content"]]}
        return block
    return [{**m, "content": [strip(p) for p in m["content"]]}
            if isinstance(m.get("content"), list) else m for m in messages]
