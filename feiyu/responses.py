"""ChatGPT plan adapter. Keep Biscuit in charge of tools, approvals and history."""
from . import chatgpt
from .providers import (OpenAICompatBackend, STREAM_TIMEOUT, ToolCall, TurnResult,
                        _parse_args, request_attempt)
from .runcontrol import active_control
from .sdk_worker import Exchange, WorkerError


def _admission(code, status=None):
    if code == "subscription_sharing_unsupported_capability":
        return "当前 ChatGPT 套餐或模型不支持此输入、工具或推理设置。请调整后重试。"
    if code == "subscription_sharing_route_not_supported":
        return "ChatGPT 套餐不支持此请求路径，请检查 Biscuit 版本。"
    if code in ("chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context"):
        return "当前授权不允许此操作，请检查「模型与订阅」中的套餐权限。"
    if code == "subscription_sharing_user_not_eligible" or status == 403:
        return "ChatGPT 账户、工作区或所在地区的政策不允许使用此功能。"
    if code == "subscription_sharing_invalid_user" or status == 401:
        return "ChatGPT 无法验证当前账户，请在「模型与订阅」检查账户及授权状态。"
    if code == "subscription_sharing_usage_limit_exceeded" or status == 429:
        return "ChatGPT 用量受限，请在「管理用量」中查看。"


def _text(output):
    return "".join((part.get("text") or part.get("refusal") or "")
                   for item in output if item.get("type") == "message"
                   for part in item.get("content", []))


def _ordered(order, content, reasoning, calls):
    """Replay interleaved messages and tools without duplicating their text.

    Only offsets and phases live in the layout. Compaction may shorten or
    remove an item, so fall back to native history on any disagreement.
    """
    if not isinstance(content, str):
        return None
    items = []
    pos = ri = ci = 0
    for part in order:
        if part == "reasoning" and ri < len(reasoning):
            items.append(reasoning[ri])
            ri += 1
        elif part == "call" and ci < len(calls):
            items.append(calls[ci])
            ci += 1
        elif (isinstance(part, list) and len(part) == 2 and type(part[0]) is int
              and part[0] > 0 and part[1] in (None, "commentary", "final_answer")):
            size, phase = part
            items.append(dict(role="assistant", content=content[pos:pos+size]))
            if phase:
                items[-1]["phase"] = phase
            pos += size
        else:
            return None
    if (pos, ri, ci) == (len(content), len(reasoning), len(calls)):
        return items


def _input(messages, account):
    # Keep the app's native tool call/result pairs so undo, compaction, expiry
    # and session restore continue to work. Only translate at the wire boundary.
    result = []
    for msg in messages:
        role = msg["role"]
        if role == "system":
            continue
        if role == "tool":
            result.append(dict(type="function_call_output", call_id=msg["tool_call_id"],
                               output=msg["content"]))
            continue
        content = msg.get("content")
        calls = [dict(type="function_call", namespace="biscuit", call_id=call["id"],
                      name=call["function"]["name"], arguments=call["function"]["arguments"])
                 for call in msg.get("tool_calls") or ()]
        if role == "assistant" and msg.get("account") == account:
            reasoning = msg.get("encrypted_reasoning", ())
            if order := msg.get("response_order"):
                items = _ordered(order, content or "", reasoning, calls)
                if items is not None:
                    result.extend(items)
                    continue
            else:
                result.extend(reasoning)
        if isinstance(content, list):
            content = [dict(type="input_text", text=part["text"]) if part["type"] == "text"
                       else dict(type="input_image", image_url=part["image_url"]["url"])
                       for part in content if part["type"] in ("text", "image_url")]
        if content:
            result.append(dict(role=role, content=content))
        result.extend(calls)
    return result


class ChatGPTBackend(OpenAICompatBackend):
    """A fresh access token is read before each isolated SDK request."""
    client = None  # request_attempt owns accounting, including model-side calls

    def __init__(self, *, system, tools, model, account):
        self.system, self.model, self.account = system, model, account
        self.set_tools(tools)
        self.reset()

    def list_models(self):
        return [item["id"] for item in chatgpt.catalog(self.account)]

    def _stream(self, params):
        config = dict(api_key=chatgpt.access_token(self.account), base_url=chatgpt.API,
                      timeout=STREAM_TIMEOUT)
        return Exchange("responses", config, "stream", params, active_control.get())

    def _response(self, params, on_text, on_tool=None):
        params.update(model=self.model, stream=True, store=False)
        if self.effort and self.thinking_on:
            params["reasoning"] = {"effort": self.effort}
        chunks, progress, done = [], {}, None
        try:
            with self._stream(params) as stream:
                for event in stream:
                    self._event()
                    kind = event["type"]
                    if kind == "response.output_text.delta":
                        chunks.append(event["delta"])
                        on_text(chunks[-1])
                    elif kind == "response.output_item.added" and event["item"]["type"] == "function_call":
                        progress[event["output_index"]] = [event["item"]["name"], ""]
                    elif kind == "response.function_call_arguments.delta" and on_tool:
                        slot = progress.get(event["output_index"])
                        if slot:
                            slot[1] += event["delta"]
                            on_tool(*slot)
                    elif kind in ("response.completed", "response.failed", "response.incomplete", "error"):
                        done = event.get("response") or {}
                        usage = done.get("usage") or {}
                        self._observe(dict(prompt_tokens=usage.get("input_tokens"),
                                           completion_tokens=usage.get("output_tokens"),
                                           prompt_tokens_details=usage.get("input_tokens_details")))
                        if kind != "response.completed" or done.get("status") != "completed":
                            error = done.get("error") or event
                            hint = _admission(error.get("code")) if isinstance(error, dict) else None
                            raise chatgpt.AccountError(hint or "ChatGPT 回复未完成，本次工具请求未执行。")
        except WorkerError as exc:
            if getattr(exc, "sdk_cleanup_error", None):
                raise
            hint = _admission(getattr(exc, "admission", None), getattr(exc, "status_code", 0))
            if hint:
                raise chatgpt.AccountError(hint) from None
            raise
        # Never run arguments pieced together from deltas. Only a completed,
        # authoritative output array may introduce tool calls.
        if not done or not done.get("output"):
            raise chatgpt.AccountError("ChatGPT 连接提前结束，本次工具请求未执行。")
        self._attempt_finished = True
        text = "".join(chunks)
        if not text:
            text = _text(done["output"])
            if text:
                on_text(text)
        return text, done["output"]

    @request_attempt
    def ask(self, prompt, max_tokens=2000, *, json_reply=False):
        # The plan route requires streaming and forbids max_output_tokens.
        text, _ = self._response(dict(input=[dict(role="user", content=prompt)]), lambda _: None)
        return text

    @request_attempt
    def run_turn(self, on_text, on_tool=None, on_think=None):
        from .history_switch import text_only
        messages = self.messages if getattr(self, "vision", True) else text_only(self.messages)
        params = dict(instructions=self.system, input=_input(messages, self.account))
        if self.tools:
            params["tools"] = [dict(type="namespace", name="biscuit",
                                    description="Local Biscuit tools, subject to user permissions.",
                                    tools=[dict(type="function", strict=False, **t["function"])
                                           for t in self.tools])]
        text, output = self._response(params, on_text, on_tool)
        assistant = dict(role="assistant", content=text or None)
        calls, encrypted, ids, order = [], [], set(), []
        for item in output:
            if item["type"] == "reasoning" and item.get("encrypted_content"):
                encrypted.append(dict(type="reasoning", id=item["id"], summary=[],
                                      encrypted_content=item["encrypted_content"]))
                order.append("reasoning")
            if item["type"] == "message" and (part := _text([item])):
                order.append([len(part), item.get("phase")])
            if item["type"] != "function_call":
                continue
            call_id, name, raw = item.get("call_id"), item.get("name"), item.get("arguments")
            if (not isinstance(call_id, str) or not call_id or call_id in ids
                    or item.get("namespace") not in (None, "biscuit")
                    or item.get("status") not in (None, "completed")
                    or not isinstance(name, str) or not isinstance(raw, str)):
                raise chatgpt.AccountError("ChatGPT 返回了不完整或重复的工具请求，已停止。")
            ids.add(call_id)
            order.append("call")
            args, error = _parse_args(raw)
            if not raw or not isinstance(args, dict):
                args, error = {}, "工具参数必须是 JSON 对象，未执行。"
            calls.append(ToolCall(id=call_id, name=name, input=args, error=error))
            assistant.setdefault("tool_calls", []).append(dict(id=call_id, type="function",
                function=dict(name=name, arguments="{}" if error else raw)))
        if order and _text(output) == text:
            assistant.update(account=self.account, response_order=order)
            if encrypted:
                assistant["encrypted_reasoning"] = encrypted
        if not text and not calls:
            raise chatgpt.AccountError("ChatGPT 没有返回正文或工具请求。")
        self.messages.append(assistant)
        return TurnResult(text=text, tool_calls=calls)
