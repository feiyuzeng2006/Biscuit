// A draft is always user-editable. No text is evaluated or used as a command.
export const SAMPLE = '两场分别为 30 和 60 分钟，合计应为 90 分钟\n空列表返回 0，保持原行为\n跨时区日程由人工核对';
export const MAX_ROWS = 20;
export const kinds = { example: '函数示例', suite: '测试文件', manual: '人工核对' };

export const blank = (kind = 'manual', title = '') => ({
  kind,
  title,
  goal: kind === 'suite' ? 'keep' : 'fix',
  path: '',
  symbol: '',
  args: '',
  expected: '',
  selector: '',
});

export function coordinates(target) {
  const at = target.lastIndexOf('#');
  return at < 0
    ? { path: target.trim(), symbol: '' }
    : { path: target.slice(0, at).trim(), symbol: target.slice(at + 1).trim() };
}

function suggest(line, target) {
  const except =
    /(?:人工|手工|未确定|未检查|不需要|除外|不应|不能|无需|禁止|不可|不得|并非|而非|不是|manual|must not)/i;
  const row = blank('manual', line);
  if (line.length > 200 || except.test(line)) return row;
  let args, expected;
  const clause = line.replace(/[,，]\s*(?:验证修复|保持(?:原有?)?行为|保持不变|回归检查|preserve)$/i, '');
  const explicit = clause.match(/(\[.*\])\s*(?:=>|->|→|应返回|返回|应为|等于)\s*(.+)$/u);
  const natural = clause.replace(/\s+/g, ' ');
  const duration = natural.match(
    /(\d{1,7})\s*(?:分钟)?\s*(?:\+|和|与|、)\s*(\d{1,7})\s*(?:分钟)?(?:的?(?:活动|会议|日程))?\s*[,，]?\s*(?:(?:合计|总计|之和)(?:应为|应等于|为|等于|=)?|应为|应等于|为|等于|=)\s*(\d{1,8})(?:\s*分钟)?$/u,
  );
  const empty = natural.match(
    /空(?:列表|数组|日程)(?:的?合计|仍|时|应当|应该|应|\s|，|,)*(?:返回|为|等于)\s*(-?\d{1,8})(?:\s*分钟)?$/u,
  );
  // Do not turn one matching suffix of a compound sentence into a check for
  // the whole requirement, or mistake the last two terms of a longer sum.
  const match = explicit || duration || empty;
  if (!match) return row;
  const prefix = (explicit ? clause : natural).slice(0, match.index).replace(/^例如[,，]/u, '');
  if (/[,，且]|同时|另外/u.test(prefix) || (!explicit && /[\d.\-+]/.test(prefix.replace(/2\s*场/u, ''))))
    return row;
  try {
    if (explicit) {
      const value = JSON.parse(explicit[1]);
      if (!Array.isArray(value)) return row;
      // Retain the original JSON. The backend rejects duplicate keys, invalid
      // numbers and ambiguous values without JS number coercion.
      args = explicit[1];
      expected = explicit[2].trim();
      JSON.parse(expected);
    } else if (duration) {
      // "30 + 60" may mean two positional parameters. Only infer list
      // semantics if the request refers to durations or explicitly says list.
      const list = /(?:场|分钟|列表|数组)/u.test(line);
      const pair = duration.slice(1, 3).map(Number);
      args = JSON.stringify(list ? [pair] : pair);
      expected = String(Number(duration[3]));
    } else if (empty) {
      args = '[[]]';
      expected = String(Number(empty[1]));
    } else return row;
  } catch {
    return row;
  }
  return {
    ...row,
    kind: 'example',
    ...coordinates(target),
    args,
    expected,
    goal:
      !line.endsWith('验证修复') && (empty || /(?:保持|原行为|仍|不变|回归检查|preserve)/i.test(line))
        ? 'keep'
        : 'fix',
  };
}

export function splitRequirements(input, target = '') {
  // Preserve punctuation inside quoted JSON. Anything ambiguous becomes a
  // visible manual row. Never drop overflow or silently truncate the source.
  const rows = [];
  let text = '',
    quote = '',
    escaped = false,
    depth = 0;
  const flush = () => {
    if (text.trim()) rows.push(suggest(text.trim(), target));
    text = quote = '';
    escaped = false;
    depth = 0;
  };
  const source = input.replace(/\r\n?/g, '\n');
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\n' || (!quote && /[;；。]/u.test(c))) {
      flush();
      continue;
    }
    if (
      !quote &&
      !depth &&
      /[,，]/u.test(c) &&
      text.trim() &&
      !/^\s*(?:验证修复|保持(?:原有?)?行为|保持不变|回归检查|preserve)\s*(?:$|[,，;；。\n])/i.test(
        source.slice(i + 1),
      ) &&
      suggest(text.trim(), target).kind === 'example'
    ) {
      flush();
      continue;
    }
    if (!escaped && c === quote) quote = '';
    else if (!quote && !escaped && (c === '"' || c === '“')) quote = c === '“' ? '”' : '"';
    else if (!quote && (c === '[' || c === '{')) depth++;
    else if (!quote && (c === ']' || c === '}')) depth = Math.max(0, depth - 1);
    escaped = !escaped && c === '\\';
    text += c;
  }
  flush();
  if (rows.length > MAX_ROWS) throw Error('一次最多整理 20 项，请把要求分成多份验收。');
  if (rows.some((item) => item.title.length > 200)) throw Error('单项要求超过 200 字，请先拆行。');
  if (!rows.length) throw Error('请先粘贴客户的要求，或手动添加验收项。');
  return rows;
}

export function editable(item) {
  const data = blank(item.kind);
  for (const key of Object.keys(data)) if (typeof item[key] === 'string') data[key] = item[key];
  if (Number.isInteger(item.source)) data.source = item.source;
  return data;
}

export function readShared(source) {
  let data;
  try {
    data = JSON.parse(source);
  } catch {
    throw Error('无法读取标准，请粘贴完整的 Biscuit 标准 JSON。');
  }
  if (
    data?.format !== 'biscuit.delivery/1' ||
    typeof data.title !== 'string' ||
    data.title.length > 100 ||
    typeof data.base !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.base) ||
    !Array.isArray(data.original) ||
    data.original.length > 200 ||
    !data.original.every((text) => typeof text === 'string' && text.length <= 200) ||
    !Array.isArray(data.criteria) ||
    !data.criteria.length ||
    data.criteria.length > MAX_ROWS
  )
    throw Error('验收标准格式不符，请从 Biscuit 复制标准。');
  const criteria = data.criteria.map((row) => {
    if (
      !row ||
      typeof row.kind !== 'string' ||
      !Object.hasOwn(kinds, row.kind) ||
      !row.title ||
      typeof row.title !== 'string' ||
      !Number.isInteger(row.source) ||
      row.source < 0 ||
      row.source >= data.original.length ||
      (row.kind === 'suite' && (typeof row.pin !== 'string' || !/^[a-f0-9]{64}$/.test(row.pin)))
    )
      throw Error('标准包含无效的验收项。');
    return { ...editable(row), ...(row.kind === 'suite' ? { pin: row.pin } : {}) };
  });
  return { title: data.title, base: data.base, criteria, original: data.original };
}

// Greedy weighted set cover over linked modules. Shorter paths, explicit
// examples and small suites win ties. A suggestion never becomes a check
// without a click, and this ranking has no influence on the final verdict.
export function suggestions(draft, limit = 3) {
  const suites = draft.setup.relations || [];
  const chosen = new Set(draft.criteria.filter((c) => c.kind === 'suite').map((c) => c.path));
  const explicit = new Set(draft.criteria.filter((c) => c.kind === 'example').map((c) => c.path));
  const changed = new Set(draft.base === draft.setup.after.commit ? draft.setup.changed : []);
  const remaining = new Set([...changed, ...explicit]);
  for (const suite of suites)
    if (chosen.has(suite.path)) for (const [path] of suite.reaches) remaining.delete(path);
  const picked = [];
  while (remaining.size && picked.length < limit) {
    let best;
    for (const suite of suites) {
      if (chosen.has(suite.path) || suite.bytes > 262144) continue;
      const reaches = suite.reaches.filter(([path]) => remaining.has(path));
      if (!reaches.length) continue;
      const gain = reaches.reduce(
        (sum, [p, depth]) => sum + ((explicit.has(p) ? 4 : 0) + (changed.has(p) ? 2 : 0)) / depth,
        0,
      );
      const score = gain / (1 + Math.log2(1 + suite.bytes / 16384));
      if (!best || score > best.score || (score === best.score && suite.path < best.path))
        best = { path: suite.path, reaches, score };
    }
    if (!best) break;
    picked.push(best);
    chosen.add(best.path);
    for (const [path] of best.reaches) remaining.delete(path);
  }
  return picked;
}

// Propose nearby inputs only. A known answer to one example cannot determine
// the expected output or the intended change for a different input.
export function boundaries(rows, selected) {
  if (selected?.kind !== 'example' || !selected.path || !selected.symbol || selected.args.length > 4096) return [];
  const decode = (text) => {
    try {
      return text.length <= 4096 ? JSON.parse(text) : undefined;
    } catch {
      return undefined;
    }
  };
  const args = decode(selected.args);
  if (!Array.isArray(args) || args.length !== 1) return [];
  const existing = new Set(
    rows
      .filter((row) => row.kind === 'example' && row.path === selected.path && row.symbol === selected.symbol)
      .map((row) => JSON.stringify(decode(row.args))),
  );
  const choices = [];
  function offer(title, input) {
    const text = JSON.stringify([input]);
    if (!existing.has(text) && text.length <= 100) {
      choices.push({
        ...blank('example', title),
        path: selected.path,
        symbol: selected.symbol,
        args: text,
        goal: '',
      });
      existing.add(text);
    }
  }
  const input = args[0];
  if (
    Array.isArray(input) &&
    input.length &&
    input.length <= 32 &&
    input.every(
      (x) => Number.isSafeInteger(x) || typeof x === 'boolean' || (typeof x === 'string' && x.length <= 48),
    )
  ) {
    offer('空列表', []);
    offer('单元素列表', [input[0]]);
    offer('调换顺序', [...input].reverse());
    offer('重复元素', [input[0], input[0]]);
  } else if (typeof input === 'string' && input.trim()) {
    offer('空字符串', '');
    offer('纯空格', ' ');
    offer('首尾空格', ' ' + input.trim() + ' ');
  } else if (Number.isSafeInteger(input)) {
    offer('零值', 0);
    if (Number.isSafeInteger(input - 1)) offer('前一个整数', input - 1);
    if (Number.isSafeInteger(input + 1)) offer('后一个整数', input + 1);
  }
  return choices.slice(0, 2);
}
