"""子 agent：派出去摸情况，只把结论带回来

解决的是上下文问题 「这个仓库里哪些地方处理了超时」这种问题，自己搜要翻十几个
文件、几百行原文，全进主对话就把上下文撑爆了 派个子 agent 去看，主对话只收到
它写的一段结论

**工具集限于只读操作**（read_file / list_files / search / code_map / git），这不是省事，
是三个性质一起来的：
- 它不会改任何东西，所以不需要中途向用户要确认（子 agent 跑在工作线程里，
  没法读 stdin）
- 因此它天然可并行，`task` 能进 PARALLEL_SAFE
- 没有 web_fetch，就没有「子 agent 读了个网页然后被诱导去干别的」这条注入路径

代价是它做不了需要联网或者动手的活 那些让主 agent 自己做

"""

TOOLS = ("read_file", "list_files", "search", "code_map", "git")
GIT_READ = ("status", "log", "diff", "show", "blame", "branch")
MAX_ROUNDS = 12
MAX_REPORT = 6000

SYSTEM = """你是被派出来摸情况的 有人给你一个问题，你去代码库里查清楚，然后写一段回答

你只能用 read_file、list_files、search、code_map 和只读 git（status、log、diff、show、blame、branch）

怎么干：
- 用 code_map 定位定义和相关测试，用 search / list_files 缩小范围，再读关键文件核实
- 查到够回答问题就停，不要顺手把周边都摸一遍

怎么答：
- 直接写结论 派你来的人看不到你读过什么，所以该说的事实要写在回答里
- **凡是提到代码的地方都带上 `文件:行号`**，他要照着去看
- 没查到就说没查到，别猜 查到的东西跟问题不完全对得上，也说清楚差在哪
- 不用汇报你的过程，不用写「我搜索了……」 """


def describe(prompt: str, limit: int = 60) -> str:
    return " ".join((prompt or "").split())[:limit]


def run(prompt: str, *, entry: dict, workspace, trace=None, control=None, on_usage=None, event_emit=None) -> tuple[str, list, dict]:
    """跑一个子 agent 返回 (结论, 给人看的过程行, 用量)

    过程行不当场打印而是带回去：并行跑几个子 agent 时，各自往屏幕上写会交叉成
    一团 由调用方在主线程按顺序画
    """
    from .providers import ToolOutput, build_backend
    from . import provenance
    from .tools import TOOL_SCHEMAS, Toolbox
    from .schema import validate

    sources = []
    from . import enabled
    schemas = [s for s in TOOL_SCHEMAS if s["name"] in TOOLS]
    git = next(s for s in schemas if s["name"] == "git")
    props = {k: v for k, v in git["input_schema"]["properties"].items() if k != "message"}
    props["action"] = dict(props["action"], enum=list(GIT_READ))
    git_schema = dict(git["input_schema"], properties=props, additionalProperties=False)
    schemas = [dict(s, description="只读 Git 探查", input_schema=git_schema)
               if s is git else s for s in schemas]
    schemas = [s for s in schemas if enabled.on("tools", s["name"])]
    available = {s["name"] for s in schemas}
    backend = build_backend(entry, system=SYSTEM, tools=schemas)
    try:
        # 自己的 Toolbox：cwd、清单这些状态跟主 agent 和别的子 agent 都不共享
        box = Toolbox(workspace)
        if event_emit is not None:
            box.execution.emit = event_emit
        elif trace is not None:
            box.execution.emit = trace.write
        box.execution.control = control
        box.vision = getattr(backend, "vision", False)
        backend.add_user_message(prompt)

        lines: list[tuple[str, str]] = []
        for _ in range(MAX_ROUNDS):
            if control is None:
                turn = backend.run_turn(on_text=lambda _t: None)
            else:
                with control.attempt(backend):
                    turn = backend.run_turn(on_text=lambda _t: None)
            if not turn.tool_calls:
                report = (turn.text or "").strip()
                break
            outputs = []
            try:
                for call in turn.tool_calls:
                    if call.name not in available:
                        outputs.append(ToolOutput(
                            id=call.id, is_error=True,
                            content="子 agent 只能用 %s" % "、".join(sorted(available))))
                        continue
                    from . import permissions
                    problem = call.error or box.execution.problem(call.name, call.input)
                    if not problem and call.name == "git":
                        problem = " / ".join(validate(call.input, git_schema))
                    if not problem and permissions.verdict(call.name, call.input) == "deny":
                        problem = "被权限规则拒绝"
                    if problem:
                        box.execution.reject(call.name, problem, source="investigation")
                        outputs.append(ToolOutput(id=call.id, content=problem, is_error=True))
                        continue
                    result = box.execution.dispatch(call, box.run)
                    lines.append(("", "%s %s" % (
                        call.name, _target(call.input))[:100] + " → " + (result.summary or "")))
                    # **图片要带上。** `box.vision` 上面刚按后端能力打开了，read_file 读图片
                    # 时 content 只是「（下面是 a.png，1024×768）」这一句，图在 result.image 里 ——
                    # 不抄过来的话子 agent 收到的就只有这句话 主 agent 那两处（_run_parallel、
                    # _note_jobs）是同一个坑，这是第三处
                    sources.append(provenance.ref("external_data", result.content, identity=call.id))
                    outputs.append(ToolOutput(id=call.id, content=result.content,
                                              is_error=result.is_error, image=result.image))
            finally:
                done = {o.id for o in outputs}
                outputs.extend(ToolOutput(id=c.id, content="调查已中断，不自动重试", is_error=True)
                               for c in turn.tool_calls if c.id not in done)
                backend.add_tool_results(outputs)
        else:
            report = "（查了 %d 轮还没收敛，先停了 问题可能太大，拆小一点再派）" % MAX_ROUNDS

        if not report:
            report = "（什么都没查到）"
        # 子 agent 的用量不进主对话，但照样是要付钱的 —— 不带回去就成了看不见的开销
        used = {"tokens": getattr(backend, "tokens_total", 0),
                "cost": getattr(backend, "cost", 0.0),
                "priced": getattr(backend, "priced", False)}
        if trace is not None:
            trace.write("subagent", prompt=prompt, rounds=len(lines), **used)
        return provenance.report(report[:MAX_REPORT], sources), lines, used
    finally:
        if on_usage is not None:
            on_usage(dict(tokens=getattr(backend, 'tokens_total', 0),
                          cost=getattr(backend, 'cost', 0.0),
                          priced=getattr(backend, 'priced', False)))


def _target(args: dict) -> str:
    for key in ("path", "regex", "pattern", "query"):
        if args.get(key):
            return str(args[key])
    return ""
