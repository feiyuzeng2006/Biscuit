"""A self-contained, printable recipient view. No scripts, requests or raw logs."""

import re
from datetime import datetime, timezone
from html import escape

from .common import digest
from .criteria import shared_standard
from .runner import PROBLEMS, STATES, VERDICTS

# Same monochrome dog mark as desktop/ui/logo.svg. No external image or font.
_MARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 7200.000000 7200.000000" fill="currentColor" aria-hidden="true"><g transform="translate(0.000000,7200.000000) scale(2.647059,-2.647059)"><path d="M1195 2458 c-186 -22 -393 -109 -503 -211 -37 -35 -79 -70 -93 -79 -44 -28 -63 -81 -56 -162 9 -99 10 -98 -183 -161 -246 -80 -297 -138 -235 -265 7 -14 15 -68 18 -120 11 -178 63 -318 136 -367 44 -30 72 -32 46 -3 -10 11 -14 20 -8 20 5 0 18 -9 29 -21 57 -64 184 -99 377 -105 162 -5 181 -10 233 -66 121 -127 139 -384 43 -597 -36 -78 -36 -78 42 -46 217 88 461 269 604 449 l65 80 -34 30 c-121 112 -128 323 -21 686 70 234 86 309 94 440 l7 105 13 -45 c22 -75 9 -215 -33 -350 -154 -491 -156 -705 -9 -817 150 -114 389 24 748 433 137 156 178 305 117 421 -50 96 -597 626 -692 672 -152 73 -467 108 -705 79z m1260 -700 c124 -143 82 -336 -105 -487 l-37 -30 43 66 c99 150 126 317 71 436 -31 68 -22 73 28 15z"/></g></svg>'
_SENSITIVE = re.compile(
    r'(?i)(?:https?://|file:|[\\/]home[\\/]|/root/|/Users/|[a-z]:[\\/]|'
    r'[\w.+-]+@[\w.-]+\.\w+|(?:sk[-_]|gh[pousr]_|github_pat_|xox[bpars]-)\w{4,}|'
    r'(?:api[_-]?key|passw(?:or)?d|secret|token|bearer|authorization|cookie|private key|'
    r'密码|密钥|令牌|手机号|身份证)|(?:^|\D)1[3-9]\d{9}(?:$|\D)|'
    r'[A-Za-z0-9_+=/-]{48,}|[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069])'
)
_CSS = """
*{box-sizing:border-box}body{margin:0;background:#f3f6fa;color:#182439;font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
article{max-width:920px;margin:28px auto;padding:44px 54px;background:white}
header,footer,.intro,.meta{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header{font-size:20px;font-weight:700;letter-spacing:-.5px;border-bottom:1px solid #dbe2ec;padding-bottom:20px}
header svg{width:32px;height:32px;margin-right:-6px}header span{font-size:13px;font-weight:500;letter-spacing:.06em;color:#43536c;border-left:1px solid #dbe2ec;padding-left:14px}
time{margin-left:auto;letter-spacing:0;color:#52617b;font-size:12px;font-weight:400}
.intro{justify-content:space-between;margin:30px 0 0;gap:8px 20px}
h1,h2,p{margin:0}h1{flex:1 0 12em;max-width:100%;font-size:27px;line-height:1.35;letter-spacing:-.5px}strong{font-weight:650}
.status{font-size:18px;font-weight:650;white-space:nowrap}
.good{color:#076844}.bad{color:#b12d3e}.warn{color:#91500b}
p,li{color:#495b74;font-size:14px}p{margin:8px 0}
.note{background:#fff5df;padding:9px 14px;color:#774719}
.meta{gap:0;margin:22px 0;font-size:12px;color:#52617b}
.meta span{flex:1;border-left:2px solid #3158d0;padding-left:12px}.meta b{font-size:14px;color:#182439;display:block}
h2{font-size:16px;margin:28px 0 10px}ol{margin:8px 0;padding-left:22px}li+li{margin-top:5px}
table{border-collapse:collapse;text-align:left;table-layout:fixed;width:100%;font-size:14px}
th,td{padding:12px 10px;border-bottom:1px solid #dbe2ec;vertical-align:top}
tr{break-inside:avoid}th{font-weight:500;background:#f1f5fc;color:#485c79;font-size:12px}th:first-child{width:36%}
td:first-child{font-weight:600}small{display:block;font-size:12px;color:#53627a;font-weight:400;line-height:1.55;margin-top:3px}
code{font-family:"SFMono-Regular",Consolas,"Liberation Mono",monospace;font-size:.95em;white-space:pre-wrap}
h1,p,td,code,li,dd{overflow-wrap:anywhere;word-break:break-word;unicode-bidi:isolate}
dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 18px;font-size:12px;color:#4f6079}
dd{margin:0}footer{font-size:12px;color:#52617b;padding-top:14px;border-top:1px solid #dbe2ec;margin-top:22px}
@media(max-width:940px){article{margin:0;padding:30px 5%}}
@media(max-width:600px){article{padding:22px 16px}h1{font-size:22px}.meta{gap:14px}.meta span{flex:1 0 40%}
table,tbody,tr,td{display:block}tr{border-top:1px solid #dbe2ec;padding:9px 0;display:grid;grid-template-columns:1fr 1fr;gap:8px}
td{border:0;padding:2px 0;min-width:0}td:first-child,td:last-child{grid-column:1/-1}
td:nth-child(2):before,td:nth-child(3):before{content:attr(data-label);display:block;color:#52617b;font-size:12px}
thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}dl{grid-template-columns:1fr}dd{margin-bottom:6px}time{margin-left:0}}
@page{size:A4;margin:12mm 13mm}
@media print{body{background:white;font-size:10pt;line-height:1.38}article{padding:0;margin:0;max-width:none}
header{padding-bottom:9px}.intro{margin-top:12px}h1{font-size:20pt}h2{break-after:avoid;margin:12px 0 5px}
td,th{padding:5px 7px}th:first-child{width:44%}p,li,td{font-size:10pt}
p,ol,dl{margin-block:5px}.note{padding:5px 10px}dl,ol,footer,.meta{break-inside:avoid}.meta{margin:10px 0}
small,dl,footer{font-size:8.4pt;line-height:1.35}small{margin-top:1px}dl{gap:2px 12px}
footer{margin-top:9px;padding-top:6px}li+li{margin-top:2px}header svg{height:26px;width:26px}}
"""


def _time(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime('%Y-%m-%d %H:%M UTC')


def _tone(value):
    if value in ('passed', 'fixed', 'kept', 'approved', 'pass'):
        return 'good'
    if value in ('failed', 'missed', 'regressed', 'rejected', 'fail'):
        return 'bad'
    return 'warn'


def make(plan, run, obsolete, options):
    """Include only fields explicitly selected by the user. Never serialize a run."""
    opts = options if isinstance(options, dict) else {}
    titles, examples, targets = [opts.get(k) is True for k in ('titles', 'examples', 'targets')]
    redactions = 0

    def show(value):
        nonlocal redactions
        if _SENSITIVE.search(value):
            redactions += 1
            return '〔已隐藏〕'
        return escape(value, quote=True)

    def observed(cell):
        if not cell:
            return '未自动检查'
        if cell['state'] == 'blocked':
            reason = PROBLEMS.get(cell.get('problem'), '未取得结果')
            if cell.get('without_assertion'):
                reason = f"{cell['registered']} 个用例中有 {cell['without_assertion']} 个未观察到标准断言"
            elif cell.get('skipped') and cell.get('problem') == 'skipped':
                reason = f"跳过或待办 {cell['skipped']} 项"
            return '<span class="warn">' + escape(reason) + '</span>'
        passed = cell['state'] == 'pass'
        text = '通过' if passed else '未通过'
        value = ''
        if 'actual' in cell and examples:
            value = '<code>' + show(cell['actual']) + '</code><br>'
        if 'total' in cell:
            value = f'{cell["total"] - cell["failed"]} / {cell["total"]} 通过<br>'
            for key, label in (('mock_checks', 'Mock 断言'), ('shared_checks', '复用测试方法中的断言')):
                if cell.get(key):
                    value += f'<small>{label} {int(cell[key])} 次</small>'
        return value + f'<span class="{_tone(cell["state"])}">{text}</span>'

    title = show(plan['title']) if titles else '交付验收记录'
    state = 'stale' if obsolete else run['state']
    when = max([run['ended']] + [r['at'] for r in run['rows'] if 'at' in r])
    rows = []
    ok = auto = manual = 0
    comparison = run.get('comparison') or {}
    local = run['runtime'].get('local')
    history = (local or {}).get('options', {}).get('history')
    for i, (item, row) in enumerate(zip(plan['criteria'], run['rows']), 1):
        kind = item['kind']
        name = show(item['title']) if titles else f'要求 {i:02}'
        if titles and item.get('original'):
            name += '<small>原要求　' + show(item['original']) + '</small>'
        result = row['state']
        info = PROBLEMS.get(row.get('problem'), '')
        changed = comparison.get('changes', {}).get(row['key'])
        if changed:
            info = '上次通过，本次未通过' if changed == 'broken' else '上次未通过，本次通过'
        if kind == 'manual':
            goal = '人工核对'
            manual += 1
            if row.get('at'):
                info = _time(row['at'])
        else:
            auto += 1
            goal = '验证修复' if item['goal'] == 'fix' else '保持原行为'
            if kind == 'suite':
                goal += ' · 封存测试 ' + item['pin'][:10]
                if history and item['path'] in history['tests']:
                    goal += ' · 只读 Git 历史'
                    if item['path'] in history['guest']:
                        goal += ' · 离线虚拟机'
            if targets:
                name += (
                    '<small><code>'
                    + show(item['path'] + ('#' + item['symbol'] if kind == 'example' else ''))
                    + '</code></small>'
                )
                if item.get('selector'):
                    name += '<small>目标用例　<code>' + show(item['selector']) + '</code></small>'
            if examples and kind == 'example':
                name += (
                    '<small>参数 <code>'
                    + show(item['args'])
                    + '</code>　预期 <code>'
                    + show(item['expected'])
                    + '</code></small>'
                )
        ok += result in ('fixed', 'kept', 'approved')
        rows.append(f'''<tr><td>{name}<small>{goal}</small></td>
<td data-label="旧版">{observed(row.get('before'))}</td>
<td data-label="候选版">{observed(row.get('after'))}</td>
<td><strong class="{_tone(result)}">{STATES[result]}</strong><small>{info}</small></td></tr>''')
    notes = []
    if plan['uncovered']:
        notes.append(f'另外有 {len(plan["uncovered"])} 条原始要求未纳入本次检查。')
        for index in plan['uncovered']:
            title_line = show(plan['original'][index]) if titles else '原始要求 ' + str(index + 1)
            rows.append(
                f'<tr><td>{title_line}</td><td data-label="旧版">未检查</td>'
                '<td data-label="候选版">未检查</td><td class="warn">未覆盖</td></tr>'
            )
    if obsolete:
        notes.append(escape(obsolete) + '。下表只代表当时的检查结果。')
    if run['drift']:
        notes.append('确认标准后测试文件发生变化。已选测试使用封存副本，需重新核对标准。')
    if run['stopped']:
        notes.append('验收被中止，不能凭部分检查作出通过结论。')
    if plan['diff']['attention']:
        notes.append(
            f'确认标准前有 {plan["diff"]["attention"]} 个旧测试文件变动或存在跳过标记，发起人已记录说明。'
        )
    before, after = run['before'], run['after']
    versions = ' · '.join(escape(v) for v in run['runtime']['versions'].values())
    if local:
        versions += ' · 常规检查' if local.get('guest') else ' ·'
        versions += f" 单次 {run['runtime']['seconds']} 秒 · 整轮 {run['runtime']['budget']} 秒"
        if local['files']:
            versions += f" · 两版共用 {local['files']} 个只读依赖文件"
        if local.get('verified_modules'):
            versions += f" · 其中 {local['verified_modules']} 个 SDK 模块已逐一核对源码摘要"
        if run['runtime'].get('package_sources'):
            versions += ' · 隔离预编译 Python 依赖'
        if history:
            versions += f" · 限定 1 个历史提交，{local['history']['files']} 个只读文件"
        if local.get('guest'):
            versions += f" · 所选测试每次重建断网虚拟机，单次上限 {local['guest']['seconds']} 秒"
    hashes = [
        ('旧版提交', before['commit']),
        ('候选版 HEAD', after['commit']),
        ('旧版内容', before['sha']),
        ('候选版内容', after['sha']),
        ('标准文件', shared_standard(plan)['sha']),
        ('本机确认记录', plan['sha']),
        ('运行环境', run['runtime']['sha']),
        ('验收记录', run['sha']),
    ]
    if local and local['files']:
        hashes.append(('只读依赖', local['sha']))
    if history:
        hashes.append(('只读历史副本', local['history']['sha']))
    if local and local.get('guest'):
        hashes.append(('虚拟机环境', local['guest']['sha']))
    if comparison:
        hashes.append(('上次验收记录', comparison['sha']))
    details = ''.join(f'<dt>{key}</dt><dd><code>{escape(value)}</code></dd>' for key, value in hashes)
    shared = [
        name for on, name in zip((titles, examples, targets), ('要求原文', '输入和返回值', '检查目标')) if on
    ]
    visibility = '已选附加内容为' + '、'.join(shared) if shared else '已隐藏要求原文、输入、返回值和检查目标'
    body = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Biscuit · {title}</title><style>{_CSS}</style></head>
<body><article><header>{_MARK} Biscuit<span>交付验收报告</span><time>{_time(when)}</time></header>
<main><div class="intro"><h1>{title}</h1><div class="status {_tone(state)}">{VERDICTS[state]}</div></div>
<p>本次记录共 {len(rows)} 项，{ok} 项符合标准。其中自动检查 {auto} 项，人工核对 {manual} 项。</p>
{''.join('<p class="note">' + n + '</p>' for n in notes)}
<div class="meta"><span>旧版提交<b><code>{before['commit'][:12]}</code></b></span>
<span>候选版内容<b><code>{after['sha'][:12]}</code></b></span>
<span>确认标准<b>第 {plan['number']} 版</b></span>
<span>计划复验<b>每个版本各 {run['runtime']['repeats']} 轮</b></span></div>
<table aria-label="逐项验收结果"><thead><tr><th>验收要求</th><th>旧版</th><th>候选版</th><th>结论</th></tr></thead>
<tbody>{''.join(rows)}</tbody></table>
<h2>如何复核</h2><ol>
<li>取得两版代码和第 {plan['number']} 版标准 JSON，核对下方标准文件的 SHA-256。候选版包含范围内的未提交文件，仅凭 HEAD 无法完整还原。</li>
<li>在相同环境下按标准调用函数或运行同一份封存测试。修复项需复现旧版错误且候选版通过，保持项需两个版本均通过。跳过、异常或结果不一致均需复查。</li>
<li>对照表中逐项结论，单独复核人工项和未完成项。代码、标准、运行环境变化后请重新验收。</li>
</ol>
<h2>范围与版本</h2><p>{versions}</p>
<p>只读、断网运行。旧版纳入 {before['files']} 个文件，候选版纳入 {after['files']} 个文件，分别排除 {before['omitted']} 和 {after['omitted']} 个条目。忽略的未跟踪文件不计入清单。结论仅覆盖列出的检查项。</p>
<dl>{details}</dl></main>
<footer>{visibility}。未包含源码、原始日志、人工备注或会话。SHA-256 摘要用于对照本机记录，无法证明签发人身份。</footer>
</article></body></html>"""
    return {
        'html': body,
        'sha': digest(body.encode()),
        'redactions': redactions,
        'filename': f'biscuit-review-{run["id"][:10]}.html',
        'verdict': state,
    }
