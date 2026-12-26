"""Turn explicit, editable checks into versioned criteria and pinned tests."""

import base64
import io
import json
import re
import tokenize

from .common import (
    ReviewError,
    check,
    digest,
    encode,
    fingerprint,
    label,
    parse_json,
    relative,
    stamp,
)
from .repository import changed, is_test

MAX_CRITERIA = 20
MAX_TEST = 256 * 1024
MAX_PINNED = 1024 * 1024
JS = ('.js', '.mjs', '.cjs')
CODE = JS + ('.py',)
SYMBOL = re.compile(r'[A-Za-z_$][\w$]{0,99}', re.ASCII)
FUNCTIONS = {
    'python': re.compile(r'^(?:async +)?def +([A-Za-z_]\w*)\s*\(', re.MULTILINE | re.ASCII),
    'node': re.compile(
        r'^(?:export +(?:default +)?(?:async +)?function +|'
        r'export +(?:const|let|var) +|(?:module\.)?exports\.)([\w$]+)\b',
        re.MULTILINE | re.ASCII,
    ),
}
ASSERT = re.compile(
    rb'\b(?:assert\w*|strictEqual|deepStrictEqual|deepEqual|equal|'
    rb'notEqual|notStrictEqual|doesNotThrow|ok|throws|rejects|expect)\b'
)
# Look for test API syntax rather than words such as "only" in test titles,
# comments, token placeholders or ordinary identifiers. Still a review hint.
SKIP = re.compile(
    rb'(?:\.\s*(?:only|skip|todo)\b|\b(?:skip(?:If|if|Unless|Test)?|todo|xit|xdescribe)\s*\('
    rb'|\b(?:only|skip|todo)\s*:\s*(?!\s|false\b)'
    rb'|(?:@|\.)\s*expectedFailure\b)'
)
_JS_TEXT = re.compile(
    rb'''//[^\r\n]*|/\*.*?(?:\*/|\Z)|"(?:\\.|[^"\\])*(?:"|\Z)|'(?:\\.|[^'\\])*(?:'|\Z)'''
    rb'|`(?:\\.|[^`\\])*(?:`|\Z)',
    re.DOTALL,
)


def _skips(path, data):
    """Ignore examples embedded in test fixtures. Keep a text hint for partial files."""
    if not SKIP.search(data):
        return 0
    if path.endswith('.py'):
        try:
            tokens = tokenize.generate_tokens(io.StringIO(data.decode('utf8')).readline)
            parts = (
                (kind, ' ' if kind in (tokenize.COMMENT, tokenize.STRING) else text)
                for kind, text, *_ in tokens
            )
            data = tokenize.untokenize(parts).encode('utf8')
        except (UnicodeError, tokenize.TokenError, SyntaxError):
            pass
    elif path.endswith((*JS, '.jsx', '.ts', '.tsx', '.mts', '.cts')):
        data = _JS_TEXT.sub(b' ', data)
    return len(SKIP.findall(data))


def engine(path):
    return 'python' if path.endswith('.py') else 'node'


def suggest(snapshot, limit=100):
    """Small local pickers. Heuristics here never participate in a pass verdict."""
    tests, examples = [], []
    budget = 6 * 1024 * 1024
    for path in sorted(snapshot.files, key=lambda p: (not is_test(p), p.count('/'), p)):
        if not path.endswith(CODE) or len(path) > 240:
            continue
        if is_test(path):
            if len(tests) < limit:
                tests.append(path)
            continue
        if budget <= 0 or len(examples) >= limit:
            break
        data = snapshot.files[path].data[:32768]
        budget -= len(data)
        for name in FUNCTIONS[engine(path)].findall(data.decode('utf8', 'replace')):
            if SYMBOL.fullmatch(name) and not name.startswith('_'):
                examples.append({'path': path, 'symbol': name})
                if len(examples) >= limit:
                    break
    return {'tests': tests, 'examples': examples}


def _tests(snapshot, extra):
    return {p: f.sha for p, f in snapshot.files.items() if is_test(p) or p in extra}


def _stats(snapshot, path):
    data = snapshot.files[path].data[:MAX_TEST] if path in snapshot.files else b''
    markers = [line.strip() for line in data.splitlines() if ASSERT.search(line)]
    return {
        'asserts': len(ASSERT.findall(data)),
        'skips': _skips(path, data),
        'markers': digest(b'\n'.join(markers)),
    }


def differences(old, new, extra=()):
    before, after = _tests(old, extra), _tests(new, extra)
    paths = sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))
    changes = []
    for path in paths:
        if path not in after:
            level = 'deleted'
        elif path not in before:
            level = 'added'
        else:
            level = 'modified'
        left, right = _stats(old, path), _stats(new, path)
        changed_assertion = left.pop('markers') != right.pop('markers')
        if level == 'modified' and right['asserts'] < left['asserts']:
            level = 'fewer'
        elif level != 'deleted' and right['skips'] > left['skips']:
            level = 'skip'
        elif level == 'modified' and changed_assertion:
            level = 'assertion'
        changes.append({'path': path, 'level': level, 'before': left, 'after': right})
    risk = {'deleted': 0, 'fewer': 1, 'skip': 2, 'assertion': 3, 'modified': 4, 'added': 5}
    changes.sort(key=lambda x: risk[x['level']])
    return {
        'changed': len(changed(old, new)),
        'count': len(paths),
        'tests': changes,
        'attention': sum(item['level'] != 'added' for item in changes),
        'manifest': fingerprint(after),
    }


def excerpt(old, new, path):
    """Short, local-only lines. The caller verifies the active approval and path."""
    from ..activity import _excerpt

    raw = [s.files[path].data if path in s.files else b'' for s in (old, new)]
    if sum(map(len, raw)) > 128_000 or any(b'\0' in data for data in raw):
        return []
    result = _excerpt(*(data.decode('utf8', 'replace') for data in raw))
    if not result:
        return []
    return [
        [sign, line or other, text[:260]]
        for sign, line, other, text in result['rows']
        if sign in ('+', '-')
    ][:8]


def excerpts(old, new, diff):
    """Prefetch just the first few. Other files can be inspected on demand."""
    excerpts = {}
    for item in diff['tests'][:6]:
        path = item['path']
        excerpts[path] = excerpt(old, new, path)
    return excerpts


def normalize(row):
    check(isinstance(row, dict), '无效的验收项。')
    kind = row.get('kind')
    check(kind in ('example', 'suite', 'manual'), '请选择验收方式。')
    item = {'title': label(row.get('title'), name='要求'), 'kind': kind}
    if kind != 'manual':
        goal = row.get('goal')
        check(goal in ('fix', 'keep'), '请选择修复或保持。')
        path = relative(row.get('path'))
        check(len(path) <= 240 and path.endswith(CODE), '请使用 .py、.js、.cjs 或 .mjs 文件。')
        item.update(goal=goal, path=path, engine=engine(path))
        if kind == 'suite' and goal == 'fix':
            selector = label(row.get('selector', ''), 160, '目标用例名', optional=True)
            if selector:
                item['selector'] = selector
    if kind == 'example':
        name = row.get('symbol')
        check(
            isinstance(name, str)
            and SYMBOL.fullmatch(name)
            and name not in ('constructor', 'prototype', '__proto__')
            and (item['engine'] != 'python' or name.isidentifier()),
            '请输入文件中可调用的函数名。',
        )
        args = parse_json(row.get('args'), '参数列表')
        check(
            isinstance(args, list) and len(args) <= 64, '参数需使用 JSON 数组。单个列表参数要再包一层方括号。'
        )
        expected = parse_json(row.get('expected'), '预期结果')
        args, expected = [encode(x).decode() for x in (args, expected)]
        check(max(len(args), len(expected)) <= 4096, '参数或预期值过长，请缩短到 4096 字符内。')
        item.update(symbol=name, args=args, expected=expected)
    item['key'] = fingerprint(item)[:20]
    return item


def criteria(rows):
    check(type(rows) is list and 1 <= len(rows) <= MAX_CRITERIA, '每份标准可包含 1 到 20 项要求。')
    items = []
    for number, row in enumerate(rows, 1):
        try:
            items.append(normalize(row))
        except ReviewError as exc:
            raise ReviewError(f'第 {number} 项 · {exc}') from None
    check(len({r['key'] for r in items}) == len(items), '要求和检查内容重复，请合并后再确认。')
    check(any(r['kind'] != 'manual' for r in items), '请至少添加一项函数示例或自动测试。')
    checks = [
        {k: v for k, v in row.items() if k not in ('title', 'key', 'goal', 'expected', 'selector')}
        for row in items
        if row['kind'] != 'manual'
    ]
    check(
        len({fingerprint(c) for c in checks}) == len(checks),
        '同一函数输入或同一测试文件只能使用一次，避免重复或冲突的标准。',
    )
    suites = {r['path'] for r in items if r['kind'] == 'suite'}
    check(
        not any(r['kind'] == 'example' and r['path'] in suites for r in items),
        '封存测试和被检查函数需放在不同文件，避免覆盖待验收的实现。',
    )
    return items


def _pin(items, new):
    pins = {}
    size = 0
    for item in items:
        if item['kind'] == 'manual':
            continue
        path = item['path']
        check(path in new.files, '工作区缺少目标文件，或该文件不在可读取范围内。')
        if item['kind'] == 'suite':
            data = new.files[path].data
            size += len(data)
            check(
                len(data) <= MAX_TEST and size <= MAX_PINNED,
                '单个测试文件最多 256 KiB，每份标准最多封存 1 MiB。',
            )
            pins[path] = base64.b64encode(data).decode('ascii')
            item['pin'] = digest(data)
    return pins


def overlay(plan):
    pins = {}
    for item in plan['criteria']:
        if item['kind'] == 'suite':
            path = relative(item['path'])
            raw = base64.b64decode(plan['pins'][path], validate=True)
            check(digest(raw) == item['pin'], '封存测试的校验值不符，已阻止运行。')
            pins[path] = raw
    return pins


def _trace(draft, items, previous):
    """Keep dropped lines visible across edits. A revision cannot forget its source."""
    original = previous['original'] if previous else draft.get('original', [])
    check(type(original) is list and len(original) <= 200, '原始要求格式错误。')
    source = [label(text, name='原始要求') for text in original]
    prior = {row['source']: row for row in previous['criteria']} if previous else {}
    seen = set()
    amendments = []
    for raw, item in zip(draft['criteria'], items):
        index = raw.get('source')
        if index is None:
            index = next(
                (i for i, text in enumerate(source) if text == item['title'] and i not in seen), len(source)
            )
            if index == len(source):
                source.append(item['title'])
        check(
            type(index) is int and 0 <= index < len(source) and index not in seen,
            '原始要求和验收项对应不清，请检查重复项。',
        )
        seen.add(index)
        item['source'] = index
        if source[index] != item['title']:
            item['original'] = source[index]
        old = prior.get(index)
        if old and (old['key'] != item['key'] or old.get('pin') != item.get('pin')):
            amendments.append({'source': index, 'before': old, 'after': item})
    check(len(source) <= 200, '这份标准的历史要求过多，请另建一份验收。')
    return {
        'original': source,
        'uncovered': [i for i in range(len(source)) if i not in seen],
        'amendments': amendments,
    }


def inspect_draft(draft, old, new, previous=None):
    check(isinstance(draft, dict), '请先填写验收标准。')
    title = label(draft.get('title'), 100, '验收名称')
    items = criteria(draft.get('criteria'))
    pins = _pin(items, new)
    for raw, item in zip(draft['criteria'], items):
        if item['kind'] == 'suite' and 'pin' in raw:
            check(
                raw['pin'] == item['pin'],
                '当前测试与导入标准中的摘要不一致。请核对文件后再导入，或重新选取测试。',
            )
    diff = differences(old, new, pins)
    reason = label(draft.get('reason', ''), 300, '修订原因', optional=True)
    number = previous['number'] + 1 if previous else 1
    return {
        'title': title,
        'baseline': old.info,
        'initial': new.info,
        'number': number,
        'previous': previous['sha'] if previous else '',
        'reason': reason,
        'review': '',
        'criteria': items,
        'diff': diff,
        'pins': pins,
        **_trace(draft, items, previous),
    }


def confirm(preview, proof, review=''):
    check(fingerprint(preview) == proof, '工作区或标准已变化，请重新核对后再确认。')
    check(preview['number'] == 1 or preview['reason'], '请说明本次修订的原因。')
    note = label(review, 300, '测试变更说明') if preview['diff']['attention'] else ''
    data = dict(preview, at=stamp(), review=note)
    return dict(data, sha=fingerprint(data))


def public_plan(plan):
    public = {key: value for key, value in plan.items() if key != 'pins'}
    public['standard_sha'] = shared_standard(plan)['sha']
    return public


def portable(plan):
    """Share repeatable inputs, including omissions, without any local evidence."""
    fields = ('title', 'kind', 'goal', 'path', 'symbol', 'args', 'expected', 'pin', 'selector', 'source')
    return {
        'format': 'biscuit.delivery/1',
        'title': plan['title'],
        'base': plan['baseline']['commit'],
        'original': plan['original'],
        'criteria': [{k: row[k] for k in fields if k in row} for row in plan['criteria']],
    }


def shared_standard(plan):
    # The same bytes can be regenerated in another checkout after re-confirming.
    # Local proof hashes deliberately include notes and timestamps. This hash does not.
    text = json.dumps(portable(plan), ensure_ascii=False, indent=2) + '\n'
    return {'json': text, 'sha': digest(text.encode())}
