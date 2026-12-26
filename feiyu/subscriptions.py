"""Official coding plans and the trusted-window subscription protocol."""
import json
import re
import threading
import urllib.request

from . import __version__, chatgpt, keys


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
    if not (entry.get("plan") or entry.get("kind") == "chatgpt"):
        raise chatgpt.AccountError("请从已保存的订阅中选择。")
    if name == agent.name and any(m.get("role") != "system" for m in agent.backend.messages):
        raise chatgpt.AccountError("当前会话正在使用此配置。请先切换模型或新建会话。")
    if not keys.remove(name):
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

    def reply(self, msg, **data):
        self.server.proto.send("subscription", ticket=msg.get("ticket"), action=msg.get("action"), **data)

    def handle(self, msg):
        action = msg.get("action")
        if not self.server.trusted:
            self.reply(msg, error="请从受信任的桌面应用管理订阅。")
        elif action == "cancel":
            self.cancel.set()
        elif action in ("activate", "save", "select", "remove"):
            if self.server.busy:
                self.reply(msg, error="请等当前轮次结束后再切换。")
            else:
                self.server.inbox.put(("subscription", json.dumps(msg)))
        elif action in ("list", "catalog", "login", "logout", "plan_models"):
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
                entry = keys.load().get(name, {})
                if not (entry.get("plan") or entry.get("kind") == "chatgpt"):
                    raise chatgpt.AccountError("请从已保存的订阅中选择。")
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
            else:
                raise chatgpt.AccountError("不支持的订阅操作。")
            if action != "remove" and not agent.use_model(name):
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
