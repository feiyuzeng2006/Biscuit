"""Coding plans, Biscuit gateway, and the trusted-window subscription protocol."""
from datetime import datetime
import hashlib
import ipaddress
import json
import math
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from . import __version__, chatgpt, keys

GATEWAY = "biscuit-gateway"


def gateway_url(value):
    error = chatgpt.AccountError("请填写 HTTPS 网关地址，例如 https://api.example.com/v1。HTTP 仅可用于本机测试。")
    if not isinstance(value, str) or not 1 <= len(value) <= 2048 or re.search(r"[\s\\?#]", value):
        raise error
    try:
        url = urllib.parse.urlsplit(value)
        port = url.port
        if (not url.hostname or url.username is not None or url.password is not None or port == 0
                or not valid_gateway_host(url.hostname)
                or not re.fullmatch(r"(?:/[A-Za-z0-9_~-]+)*/?", url.path)
                or (url.scheme != "https" and not (url.scheme == "http" and
                    url.hostname in {"localhost", "127.0.0.1", "::1"}))):
            raise error
    except ValueError:
        raise error from None
    path = url.path.rstrip("/")
    if not path.endswith("/v1"):
        path += "/v1"
    return urllib.parse.urlunsplit((url.scheme, url.netloc.lower(), path, "", ""))


def valid_gateway_host(host):
    if ":" in host:
        return isinstance(ipaddress.ip_address(host), ipaddress.IPv6Address) and "%" not in host
    return len(host) <= 253 and all(
        re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
        for label in host.removesuffix(".").split(".")
    )


def gateway_credentials(msg):
    if msg.get("source"):
        source = msg["source"]
        row = keys.load().get(source, {}) if isinstance(source, str) else {}
        if row.get("plan") != GATEWAY:
            raise chatgpt.AccountError("请从已保存的 Biscuit 订阅中选择。")
        msg = row
    base = gateway_url(msg.get("base_url"))
    token = msg.get("key")
    if not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,4096}", token):
        raise chatgpt.AccountError("请填写 Biscuit 订阅 Token。")
    if token in urllib.parse.urlsplit(base).path.split("/") or (len(token) >= 8 and token in msg["base_url"]):
        raise chatgpt.AccountError("网关地址不能包含订阅 Token。")
    return base, token


def gateway_request(base, token, endpoint):
    request = urllib.request.Request(base + endpoint, headers={
        "Accept": "application/json", "Authorization": "Bearer " + token,
        "User-Agent": f"Biscuit/{__version__}",
    })
    try:
        with urllib.request.build_opener(chatgpt._NoRedirect).open(request, timeout=12) as response:
            raw = response.read(2_000_001)
            if len(raw) <= 2_000_000:
                data = json.loads(raw)
                if isinstance(data, dict):
                    return data
    except urllib.error.HTTPError as exc:
        with exc:
            if exc.code in (401, 403):
                raise chatgpt.AccountError("订阅 Token 无效、已吊销或无法访问该网关。") from None
            if exc.code == 429:
                raise chatgpt.AccountError("网关暂时限流，请稍后再试。") from None
    except (OSError, ValueError, RecursionError):
        pass
    raise chatgpt.AccountError("无法读取 Biscuit 网关，请检查地址、网络和网关状态。")


def gateway_catalog(base, token):
    entries = gateway_request(base, token, "/models").get("data")
    if not isinstance(entries, list):
        raise chatgpt.AccountError("Biscuit 网关返回的模型目录格式不正确。")
    rows = {}
    for entry in entries[:250]:
        if not isinstance(entry, dict):
            continue
        model = entry.get("id")
        if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9._:/-]{1,128}", model):
            continue
        if model == token or len(token) >= 8 and token in model:
            continue
        label = entry.get("name")
        if (not isinstance(label, str) or len(label) > 200 or not label.isprintable()
                or label == token or len(token) >= 8 and token in label):
            label = model
        limit = entry.get("context_length")
        output = entry.get("max_completion_tokens")
        rows[model] = dict(id=model, label=label, vision=entry.get("vision") is True,
                           tools=entry.get("tools") is True,
                           limit=limit if type(limit) is int and 0 < limit <= 10_000_000 else None,
                           max_tokens=min(8192, output) if type(output) is int and output > 0 else None)
    return rows


def gateway_quota(base, token):
    data = gateway_request(base, token, "/quota")
    amounts = ("limit_usd", "used_usd", "remaining_usd")
    try:
        if data["status"] not in ("active", "expired", "exhausted", "revoked"):
            raise ValueError
        expires = datetime.fromisoformat(data["expires_at"].replace("Z", "+00:00"))
        if expires.tzinfo is None or any(type(data[key]) not in (int, float) or
                                        not 0 <= data[key] <= 1e9 or not math.isfinite(data[key]) for key in amounts):
            raise ValueError
    except (KeyError, ValueError, AttributeError, TypeError):
        raise chatgpt.AccountError("Biscuit 网关返回的额度格式不正确。") from None
    plan = data.get("plan")
    if (not isinstance(plan, str) or not plan.isprintable() or len(plan) > 80
            or plan == token or len(token) >= 8 and token in plan):
        plan = "Biscuit"
    return dict(plan=plan, expires_at=expires.isoformat(), status=data["status"],
                **{key: data[key] for key in amounts})


def save_gateway(base, token, choice):
    name = f"Biscuit · {choice['id']} · {urllib.parse.urlsplit(base).netloc}"
    old = keys.load().get(name)
    if old and (old.get("plan") != GATEWAY or old.get("base_url") != base):
        raise chatgpt.AccountError("Biscuit 模型配置名称已被使用，请先移除冲突的配置。")
    keys.add(name, base_url=base, model=choice["id"], key=token, plan=GATEWAY,
             vision=choice["vision"], limit=choice["limit"], max_tokens=choice["max_tokens"])
    return name


# A plan is a separate route, not a fallback for metered API keys. Suggestions
# are editable because plan catalogs can change independently of Biscuit.
PLANS = {
    "kimi-cn": dict(label="Kimi Code", region="中国内地", base_url="https://api.kimi.com/coding/v1",
                    examples=["k3.1-pro", "k3.1-pro-highspeed", "kimi-for-coding"]),
    "kimi-global": dict(label="Kimi Code", region="国际", base_url="https://api.kimi.ai/coding/v1",
                        examples=["k3.1-pro", "k3.1-pro-highspeed", "kimi-for-coding"]),
    "minimax-cn": dict(label="MiniMax M Plan", region="中国内地", base_url="https://api.minimax.cn/v1",
                       examples=["MiniMax-M3.1-Flash"]),
    "minimax-global": dict(label="MiniMax M Plan", region="国际", base_url="https://api.minimax.io/v1",
                           examples=["MiniMax-M3.1-Flash"]),
    "bailian": dict(label="百炼 Coding Plan", region="中国内地", base_url="https://coding.dashscope.aliyuncs.com/v1",
                    examples=["qwen3.7-plus", "qwen3.6-plus", "kimi-k2.5", "glm-5", "MiniMax-M2.5", "qwen3.5-plus"],
                    placeholder="sk-sp-…"),
    "ark": dict(label="方舟 Coding Plan", region="中国内地", base_url="https://ark.cn-beijing.volces.com/api/coding/v3",
                examples=["ark-code-latest", "doubao-seed-2.1-pro", "doubao-seed-2.1-lite", "glm-5.4",
                          "deepseek-v4.1-flash", "kimi-k3.1-pro"],
                note="使用已开通 Coding Plan 的方舟 API Key。选择 ark-code-latest 可在方舟控制台管理模型。"),
    **{"mimo-" + cluster: dict(label="MiMo Token Plan", region=region,
                              base_url=f"https://token-plan-{cluster}.xiaomimimo.com/v1",
                              examples=["mimo-v2.6-pro", "mimo-v2.6-flash"], placeholder="tp-… 或 ttp-…")
       for cluster, region in (("cn", "中国内地"), ("sgp", "新加坡"), ("ams", "欧洲"))},
    "opencode-go": dict(label="OpenCode Go", region="国际", base_url="https://opencode.ai/inference/go/openai/v1",
                        examples=["glm-5.3", "kimi-k3.1-pro", "minimax-m3.1-flash", "qwen3.7-plus"],
                        catalog=True, note="使用已订阅 Go 的工作区密钥。若控制台开启 Use balance，超额后可能扣除余额。"),
}


def plan_for(plan):
    if not isinstance(plan, str) or plan not in PLANS:
        raise chatgpt.AccountError("请选择支持的编程套餐。")
    return PLANS[plan]


def plan_models(plan):
    """Public catalog, only on demand. The key stays in the password input."""
    if plan != "opencode-go":
        raise chatgpt.AccountError("此套餐请手动填写模型 ID。")
    request = urllib.request.Request("https://opencode.ai/inference/go/v1/models",
                                     headers={"Accept": "application/json", "User-Agent": f"Biscuit/{__version__}"})
    try:
        with urllib.request.build_opener(chatgpt._NoRedirect).open(request, timeout=12) as response:
            raw = response.read(2_000_001)
            if len(raw) > 2_000_000:
                raise ValueError
            entries = json.loads(raw)["data"]
        models = {}
        for entry in entries:
            name = entry.get("id")
            if (not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9._:/-]{1,128}", name)
                    or entry.get("type") != "chat" or not entry.get("capabilities", {}).get("tools", {}).get("supported")):
                continue
            size = entry.get("limit", {}).get("context")
            models[name] = dict(id=name, vision="image" in entry.get("modalities", {}).get("input", []),
                                limit=size if type(size) is int and size > 0 else None)
        if models:
            return list(models.values())[:250]
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        pass
    raise chatgpt.AccountError("未能读取 OpenCode Go 目录，可手动填写模型 ID。")


def save_plan(plan, model, key, name="", *, metadata=None):
    entry = plan_for(plan)
    if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9._:/-]{1,128}", model):
        raise chatgpt.AccountError("请填写有效的模型 ID。")
    if not isinstance(key, str) or not 1 <= len(key) <= 4096 or not key.isascii() or not key.isprintable() or " " in key:
        raise chatgpt.AccountError("请填写套餐专用密钥。")
    if plan == "bailian" and (not key.startswith("sk-sp-") or len(key) == 6):
        raise chatgpt.AccountError("百炼 Coding Plan 需要 sk-sp- 开头的套餐密钥。")
    if plan.startswith("mimo-") and not re.fullmatch(r"tt?p-.+", key):
        raise chatgpt.AccountError("MiMo Token Plan 需要 tp- 或 ttp- 开头的套餐密钥。")
    if not name:
        name = f"{entry['label']} · {model} ({entry['region']})"
    if not isinstance(name, str) or len(name) > 200 or not name.isprintable():
        raise chatgpt.AccountError("请修改配置名称。")
    if name in keys.load():
        raise chatgpt.AccountError("名称已存在，请换一个配置名称。")
    if key in (name, model) or len(key) >= 8 and (key in name or key in model):
        raise chatgpt.AccountError("配置名称和模型 ID 不能使用密钥。")
    details = metadata or {}
    keys.add(name, base_url=entry["base_url"], model=model, key=key, plan=plan,
             vision=details.get("vision", False), limit=details.get("limit"))
    return name


def save_chatgpt(ref, selected):
    if not any(row["id"] == ref and row["connected"] for row in chatgpt.accounts()):
        raise chatgpt.AccountError("请先登录所选账户。")
    name = f"ChatGPT · {selected['id']} · {ref[:8]}"
    old = keys.load().get(name)
    if old and (old.get("kind") != "chatgpt" or old.get("account") != ref):
        raise chatgpt.AccountError("配置名称冲突，已保留原配置。")
    keys.add(name, kind="chatgpt", key="", base_url=None, model=selected["id"],
             account=ref, vision=selected["vision"], limit=selected["limit"])
    return name


def remove_subscription(agent, name):
    entry = keys.load().get(name, {})
    if not entry:
        raise chatgpt.AccountError("请从已保存的模型中选择。")
    if name == agent.name and any(m.get("role") != "system" for m in agent.backend.messages):
        raise chatgpt.AccountError("当前会话正在使用此配置。请先切换模型或新建会话。")
    if not keys.remove(name, choose_model=name == agent.name):
        raise chatgpt.AccountError("此配置已被移除，请刷新。")
    if name == agent.helper:
        agent.set_helper("")
    if name == agent.name:
        agent.backend, agent.name = None, ""
        agent.toolbox.vision = False
        agent.credits, agent.credits_note = None, ""


class Connections:
    """Network work runs off the reader. Only the main loop may switch models."""
    def __init__(self, server):
        self.server = server
        self.cancel = threading.Event()
        self.network = threading.Lock()
        self.choices = {}
        self.plan_choices = {}
        self.gateway_choices = None

    def reply(self, msg, **data):
        self.server.proto.send("subscription", ticket=msg.get("ticket"), action=msg.get("action"), **data)

    def handle(self, msg):
        action = msg.get("action")
        if not self.server.trusted:
            self.reply(msg, error="请从受信任的桌面应用管理订阅。")
        elif action == "cancel":
            self.cancel.set()
        elif action in ("activate", "save", "select", "remove", "gateway_activate"):
            if self.server.busy:
                self.reply(msg, error="请等当前轮次结束后再切换。")
            else:
                self.server.inbox.put(("subscription", json.dumps(msg)))
        elif action in ("list", "catalog", "login", "logout", "plan_models", "gateway_models", "gateway_quota"):
            if action in ("login", "logout") and self.server.busy:
                return self.reply(msg, error="请等当前轮次结束后再更改账户。")
            if action != "list" and not self.network.acquire(blocking=False):
                return self.reply(msg, error="上一次操作尚未结束，请稍后再试。")
            if action == "login":
                self.cancel.clear()
            threading.Thread(target=self.fetch, args=(msg,), daemon=True).start()
        else:
            self.reply(msg, error="不支持的订阅操作。")

    def fetch(self, msg):
        ref, action = msg.get("account", ""), msg["action"]
        try:
            result = {}
            if action in ("gateway_models", "gateway_quota"):
                base, token = gateway_credentials(msg)
                if action == "gateway_models":
                    self.gateway_choices = None
                quota = gateway_quota(base, token)
                result.update(quota=quota, base_url=base)
                if action == "gateway_models":
                    rows = gateway_catalog(base, token) if quota["status"] == "active" else {}
                    self.gateway_choices = (base, hashlib.sha256(token.encode()).digest(), rows, time.monotonic())
                    result["models"] = list(rows.values())
            if action == "plan_models":
                plan = msg.get("plan")
                rows = plan_models(plan)
                self.plan_choices[plan] = {item["id"]: item for item in rows}
                result["models"] = rows
            if action == "login":
                ref = chatgpt.sign_in(ref, cancel=self.cancel)
            if action == "logout":
                result["revoked"] = chatgpt.sign_out(ref)
                self.choices.pop(ref, None)
            if action in ("login", "catalog"):
                self.choices.pop(ref, None)
                rows = chatgpt.catalog(ref)
                self.choices[ref] = {item["id"]: item for item in rows}
                result["models"] = rows
            if action not in ("gateway_models", "gateway_quota"):
                result.update(accounts=chatgpt.accounts(), plans=PLANS, account=ref)
        except chatgpt.AccountError as exc:
            result = {"error": str(exc)}
        except Exception:
            result = {"error": "无法读取账户，请检查网络和本地配置目录。"}
        finally:
            if action != "list":
                self.network.release()
        self.reply(msg, **result)
        if action in ("login", "logout", "catalog"):
            self.server.push_models()
            self.server.push_status()

    def activate(self, msg):
        try:
            if not self.server.trusted:
                raise chatgpt.AccountError("请从受信任的桌面应用管理订阅。")
            agent = self.server.agent
            if self.server.busy:
                raise chatgpt.AccountError("请等当前轮次结束后再切换。")
            action = msg["action"]
            if action in ("select", "remove"):
                name = msg.get("name")
                entry = keys.load().get(name, {}) if isinstance(name, str) else {}
                if not entry:
                    raise chatgpt.AccountError("请从已保存的模型中选择。")
                if action == "remove":
                    remove_subscription(agent, name)
                elif entry.get("kind") == "chatgpt" and not any(
                    row["id"] == entry["account"] and row["connected"] for row in chatgpt.accounts()
                ):
                    raise chatgpt.AccountError("请先重新登录此账户。")
            elif action == "activate":
                ref = msg["account"]
                choice = self.choices.get(ref, {}).get(msg.get("model"))
                if not choice:
                    raise chatgpt.AccountError("请重新从当前账户选择模型。")
                name = save_chatgpt(ref, choice)
            elif action == "save":
                plan, model = msg.get("plan"), msg.get("model")
                name = save_plan(plan, model, msg.get("key"), msg.get("name"),
                                 metadata=self.plan_choices.get(plan, {}).get(model))
            elif action == "gateway_activate":
                base, token = gateway_credentials(msg)
                selected = msg.get("model")
                catalog = self.gateway_choices
                if (not isinstance(selected, str) or not catalog or catalog[0] != base
                        or catalog[1] != hashlib.sha256(token.encode()).digest()
                        or time.monotonic() - catalog[3] > 600 or selected not in catalog[2]):
                    raise chatgpt.AccountError("请先刷新此订阅的模型目录与额度。")
                previous = keys.load()
                name = save_gateway(base, token, catalog[2][selected])
                try:
                    activated = agent.use_model(name)
                except Exception:
                    keys.save(previous)
                    raise
                if not activated:
                    keys.save(previous)
                    raise chatgpt.AccountError("当前会话无法切换到此模型。请新建会话后重试。")
            else:
                raise chatgpt.AccountError("不支持的订阅操作。")
            if action not in ("remove", "gateway_activate") and not agent.use_model(name):
                raise chatgpt.AccountError("未能切换模型，请刷新配置。")
            self.server.push_models()
            self.server.push_help()
            self.server.push_settings()
            self.server.push_status()
            if action == "remove":
                self.reply(msg, removed=name)
            else:
                self.reply(msg, active=name)
        except chatgpt.AccountError as exc:
            self.reply(msg, error=str(exc))
        except Exception:
            self.reply(msg, error="无法保存订阅，请检查配置目录和依赖。")
