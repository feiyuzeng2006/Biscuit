import React, { useState } from 'react';
import {
  ArrowRight,
  Braces,
  CheckCheck,
  ClipboardPaste,
  FileCheck2,
  FileInput,
  GitCommitHorizontal,
  ListChecks,
  Plus,
  Trash2,
  UserRound,
} from 'lucide-react';
import {
  blank,
  boundaries,
  coordinates,
  editable,
  kinds,
  MAX_ROWS,
  readShared,
  SAMPLE,
  splitRequirements,
  suggestions,
} from './delivery-draft.mjs';

const icons = { example: Braces, suite: FileCheck2, manual: UserRound };

export function newDraft(setup, view) {
  const plan = view?.plan;
  const targets = setup.examples.map((c) => c.path + '#' + c.symbol);
  return {
    title: plan?.title || '',
    id: view?.entry?.id,
    version: plan?.sha,
    base: plan?.baseline.commit || setup.commits[0],
    reason: '',
    source: '',
    target: targets.length === 1 ? targets[0] : '',
    criteria: plan?.criteria.map(editable) || [],
    original: plan?.original || [],
    setup,
    targets,
  };
}

function Targets({ draft }) {
  return (
    <>
      <datalist id="delivery-examples">
        {draft.targets.map((value, i) => (
          <option key={i} value={value} />
        ))}
      </datalist>
      <datalist id="delivery-tests">
        {draft.setup.tests.map((file) => (
          <option key={file} value={file} />
        ))}
      </datalist>
      <datalist id="delivery-commits">
        {draft.setup.commits.map((sha, i) => (
          <option value={sha} key={sha}>
            {i ? 'HEAD~' + i : 'HEAD'} · {sha.slice(0, 10)}
          </option>
        ))}
      </datalist>
    </>
  );
}

function Basics({ draft, patch }) {
  const [custom, setCustom] = useState(!draft.setup.commits.includes(draft.base));
  return (
    <div className="dv-basics">
      <label>
        验收名称
        <input
          data-focus="title"
          autoComplete="off"
          value={draft.title}
          maxLength={100}
          onChange={(e) => patch({ title: e.target.value })}
          placeholder="例如，日程时长计算"
        />
      </label>
      <div className="dv-field">
        <span>
          <GitCommitHorizontal size={15} />
          旧版提交
        </span>
        {custom ? (
          <div className="dv-flex">
            <input
              aria-label="旧版提交哈希"
              className="mono"
              value={draft.base}
              onChange={(e) => patch({ base: e.target.value })}
              spellCheck={false}
              placeholder="提交哈希或 HEAD~1"
              list="delivery-commits"
            />
            <button
              onClick={() => {
                setCustom(false);
                patch({ base: draft.setup.commits[0] });
              }}
            >
              列表
            </button>
          </div>
        ) : (
          <select
            aria-label="旧版提交"
            className="mono"
            value={draft.base}
            onChange={(e) => {
              if (!e.target.value) setCustom(true);
              patch({ base: e.target.value });
            }}
          >
            {draft.setup.commits.map((sha, i) => (
              <option value={sha} key={sha}>
                {i ? 'HEAD~' + i : 'HEAD'} · {sha.slice(0, 10)}
              </option>
            ))}
            <option value="">指定其他提交…</option>
          </select>
        )}
      </div>
    </div>
  );
}

export function Compose({ draft, patch, edit, request, error, busy }) {
  const [importing, setImporting] = useState(false);
  const [shared, setShared] = useState('');
  const loadFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';
    try {
      if (file.size > 1024 * 1024) throw Error('标准文件最多 1 MiB。');
      const text = await file.text();
      readShared(text);
      setShared(text);
      error('');
    } catch (reason) {
      error(reason.message || '无法读取标准文件。');
    }
  };
  const add = (mode) => {
    try {
      if (importing) return edit({ ...draft, ...readShared(shared), imported: true }, 0);
      const criteria =
        mode === 'split'
          ? splitRequirements(draft.source, draft.target)
          : [Object.assign(blank('example'), coordinates(draft.target))];
      const title = draft.title.trim() || criteria[0].title.slice(0, 50);
      const original = mode === 'split' ? criteria.map((item) => item.title) : [];
      edit(
        {
          ...draft,
          title,
          original,
          criteria: criteria.map((row, i) => (original.length ? { ...row, source: i } : row)),
        },
        0,
      );
    } catch (err) {
      error(err.message);
    }
  };
  const useRecent = async () => {
    const latest = await request('requirement');
    if (latest) patch({ source: latest.text });
  };
  function sample() {
    const match = draft.targets.find((name) => /#(total|totalMinutes|total_minutes)$/.test(name));
    patch({ source: SAMPLE, title: draft.title || '日程时长计算', target: draft.target || match || '' });
  }
  return (
    <>
      <section className="dv-body dv-compose">
        <div className="dv-column">
          <div className="dv-heading">
            <h3>{importing ? '导入验收标准' : '确认要验收的需求'}</h3>
            <button
              className="dv-link"
              onClick={() => {
                setImporting(!importing);
                error('');
              }}
            >
              <FileInput size={15} />
              {importing ? '返回录入' : '导入标准'}
            </button>
          </div>
          {importing ? (
            <>
              <p>选择本地 JSON 文件或粘贴同事复制的标准。内容会先进入可编辑的草稿，确认前不会运行代码。</p>
              <div className="dv-field">
                <div className="dv-heading">
                  <label htmlFor="dv-import">标准 JSON</label>
                  <label className="dv-file-picker">
                    <FileInput size={14} />
                    选择文件
                    <input
                      type="file"
                      accept=".json,application/json"
                      onChange={loadFile}
                      aria-label="选择标准文件"
                    />
                  </label>
                </div>
                <textarea
                  id="dv-import"
                  className="mono"
                  value={shared}
                  spellCheck={false}
                  rows={10}
                  onChange={(e) => setShared(e.target.value)}
                  placeholder="在此粘贴 Biscuit 标准…"
                />
              </div>
            </>
          ) : (
            <>
              <Basics draft={draft} patch={patch} />
              <div className="dv-field">
                <div className="dv-heading">
                  <label htmlFor="dv-requirements">客户要求</label>
                  <div className="dv-flex">
                    {draft.setup.hasRequest && (
                      <button className="dv-link" disabled={!!draft.source || busy} onClick={useRecent}>
                        <ClipboardPaste size={14} />
                        带入本轮要求
                      </button>
                    )}
                    <button className="dv-link" onClick={sample} disabled={!!draft.source}>
                      填入示例
                    </button>
                  </div>
                </div>
                <textarea
                  id="dv-requirements"
                  rows={5}
                  maxLength={6000}
                  value={draft.source}
                  onChange={(e) => patch({ source: e.target.value })}
                  placeholder={
                    '逐行粘贴要求，或用分号、句号分隔。\n例如，两场分别为 30 和 60 分钟，合计应为 90 分钟。'
                  }
                />
              </div>
              <label>
                关联函数 <small>可选</small>
                <input
                  className="mono"
                  list="delivery-examples"
                  placeholder="相对文件路径#函数名"
                  value={draft.target}
                  spellCheck={false}
                  onChange={(e) => patch({ target: e.target.value })}
                />
              </label>
              <p className="dv-hint">
                可识别「[参数] → 预期值」和部分数字示例。未识别的要求会保留为人工项，可逐条修改。
              </p>
              <Targets draft={draft} />
            </>
          )}
        </div>
      </section>
      <footer>
        <span className="dv-fine">候选版取当前工作区，含未提交改动</span>
        <span className="dv-push" />
        {!importing && (
          <button onClick={() => add('blank')} disabled={busy || !!draft.source.trim()}>
            手动添加
          </button>
        )}
        <button
          className="primary"
          disabled={busy || !(importing ? shared : draft.source).trim()}
          onClick={() => add('split')}
        >
          {importing ? '检查导入内容' : '整理要求'}
          <ArrowRight size={16} />
        </button>
      </footer>
    </>
  );
}

function Criterion({ row, patch, draft }) {
  const [selecting, setSelecting] = useState(false);
  const switchKind = (kind) => {
    if (kind === row.kind) return;
    const init = blank(kind, row.title);
    if (kind === 'example') Object.assign(init, coordinates(draft.target));
    if (kind === 'suite' && draft.setup.tests.length === 1) init.path = draft.setup.tests[0];
    patch(init, true);
  };
  return (
    <div className="dv-form">
      <label>
        验收要求
        <input
          type="text"
          value={row.title}
          maxLength={200}
          placeholder="这项检查要证明什么？"
          onChange={(e) => patch({ title: e.target.value })}
        />
      </label>
      <div className="dv-choices" role="group" aria-label="检查方式">
        {Object.entries(kinds).map(([key, label]) => {
          const Icon = icons[key];
          return (
            <button aria-pressed={row.kind === key} key={key} onClick={() => switchKind(key)}>
              <Icon size={16} />
              {label}
            </button>
          );
        })}
      </div>
      {row.kind === 'manual' ? (
        <p className="dv-explain">自动检查后，由你记录核对结果和说明。在确认前，这项要求一直标为待核对。</p>
      ) : (
        <>
          {row.kind === 'example' ? (
            <>
              <div className="dv-field">
                <div className="dv-heading">
                  <span>调用目标</span>
                  {draft.targets.length > 0 && (
                    <button className="dv-link" onClick={() => setSelecting(!selecting)}>
                      {selecting ? '手动填写' : '从项目选择'}
                    </button>
                  )}
                </div>
                {selecting ? (
                  <select
                    aria-label="从项目选择函数"
                    className="mono"
                    defaultValue=""
                    onChange={(e) => {
                      if (!e.target.value) return;
                      patch(coordinates(e.target.value));
                      setSelecting(false);
                    }}
                  >
                    <option value="">选择函数…</option>
                    {draft.targets.map((value, i) => (
                      <option key={i} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="dv-split">
                    <input
                      className="mono"
                      aria-label="函数文件"
                      placeholder="src/duration.py"
                      value={row.path}
                      onChange={(e) => patch({ path: e.target.value })}
                      spellCheck={false}
                    />
                    <input
                      className="mono"
                      aria-label="函数名"
                      placeholder="total"
                      value={row.symbol}
                      spellCheck={false}
                      onChange={(e) => patch({ symbol: e.target.value })}
                    />
                  </div>
                )}
              </div>
              <div className="dv-split">
                <label>
                  参数列表 <small>JSON</small>
                  <textarea
                    rows={2}
                    className="mono"
                    spellCheck={false}
                    placeholder="[[30,60]]"
                    onChange={(e) => patch({ args: e.target.value })}
                    value={row.args}
                  />
                </label>
                <label>
                  预期值 <small>JSON</small>
                  <textarea
                    rows={2}
                    className="mono"
                    spellCheck={false}
                    placeholder={row.goal ? '90' : '按需求填写预期值'}
                    onChange={(e) => patch({ expected: e.target.value })}
                    value={row.expected}
                  />
                </label>
              </div>
              <small>传入两个数字用 [30,60]，传入一个列表用 [[30,60]]。支持 Python 和 Node.js。</small>
            </>
          ) : (
            <>
              <label>
                测试文件
                <input
                  className="mono"
                  list="delivery-tests"
                  placeholder="tests/test_duration.py"
                  value={row.path}
                  spellCheck={false}
                  onChange={(e) => patch({ path: e.target.value, pin: undefined })}
                />
              </label>
              <small>
                支持 unittest 和 node:test。确认时封存文件，两版运行相同测试。运行前可选用项目内的只读依赖。
              </small>
              {row.pin && (
                <small>
                  同事封存的摘要 <code>{row.pin.slice(0, 12)}</code>
                </small>
              )}
            </>
          )}
          <label>
            判定方式
            <select value={row.goal} onChange={(e) => patch({ goal: e.target.value })}>
              {!row.goal && <option value="">请按原始需求选择判定方式</option>}
              <option value="fix">验证修复 · 旧版失败，候选版通过</option>
              <option value="keep">保持原行为 · 两版均通过</option>
            </select>
          </label>
          {row.kind === 'suite' && row.goal === 'fix' && (
            <>
              <label>
                目标用例名 <small>可选</small>
                <input
                  className="mono"
                  spellCheck={false}
                  value={row.selector}
                  maxLength={160}
                  onChange={(e) => patch({ selector: e.target.value })}
                  placeholder="例如 test_total 或 two events"
                />
              </label>
              <small>
                指定后，旧版必须恰好匹配到这个用例，且它的断言失败。留空时检查整份测试能否从失败变为全部通过。
              </small>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function Edit({ draft, index, select, patch, review, busy }) {
  const items = draft.criteria;
  const row = items[index];
  const related = suggestions(draft);
  const inputs = boundaries(items, row);
  const missing = draft.original
    .map((title, source) => ({ title, source }))
    .filter((item) => !items.some((r) => r.source === item.source));
  const replace = (change, reset = false) =>
    patch({
      criteria: items.map((r, i) =>
        i === index ? (reset ? { ...change, source: r.source } : { ...r, ...change }) : r,
      ),
    });
  const add = () => {
    patch({ criteria: [...items, blank()] });
    select(items.length);
  };
  const remove = () => {
    patch({ criteria: items.filter((_, i) => i !== index) });
    select(Math.min(index, items.length - 2));
  };
  return (
    <>
      <section className="dv-body dv-edit">
        <Basics draft={draft} patch={patch} />
        {draft.id && (
          <label>
            修订原因
            <input
              value={draft.reason}
              maxLength={300}
              placeholder="说明客户要求或测试为何调整"
              onChange={(e) => patch({ reason: e.target.value })}
            />
          </label>
        )}
        {!!missing.length && (
          <div className="dv-notice dv-missing">
            <strong>{missing.length} 条原始要求未覆盖，整单不会标为通过</strong>
            {missing.map(({ title, source }) => (
              <div className="dv-heading" key={source}>
                <span>{title}</span>
                <button
                  className="act"
                  disabled={items.length >= MAX_ROWS}
                  onClick={() => {
                    patch({ criteria: [...items, { ...blank('manual', title), source }] });
                    select(items.length);
                  }}
                >
                  恢复为人工项
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="dv-edit-grid">
          <div className="dv-items">
            <div className="dv-heading">
              <strong>
                验收项{' '}
                <small>
                  {items.length} / {MAX_ROWS}
                </small>
              </strong>
              <button disabled={items.length >= MAX_ROWS} className="dv-link" onClick={add}>
                <Plus size={14} />
                添加
              </button>
            </div>
            <div className="dv-item-list">
              {items.map((item, i) => {
                const Icon = icons[item.kind];
                return (
                  <button
                    key={i}
                    title={item.title}
                    aria-current={i === index ? 'true' : undefined}
                    onClick={() => select(i)}
                  >
                    <span className="dv-index">{String(i + 1).padStart(2, '0')}</span>
                    <span className="dv-item-title">{item.title || '待填写'}</span>
                    <Icon size={15} aria-label={kinds[item.kind]} />
                  </button>
                );
              })}
            </div>
            {related.length > 0 && (
              <div className="dv-suggestions">
                <small>建议补查 · 按导入关系</small>
                {related.map(({ path, reaches }) => (
                  <button
                    key={path}
                    disabled={items.length >= MAX_ROWS}
                    title={'关联到 ' + reaches.map(([p]) => p).join('、')}
                    onClick={() => {
                      const item = { ...blank('suite', ('复查 ' + path.split('/').at(-1)).slice(0, 200)), path };
                      patch({ criteria: [...items, item] });
                      select(items.length);
                    }}
                  >
                    <Plus size={14} />
                    <code>{path}</code>
                  </button>
                ))}
              </div>
            )}
            {inputs.length > 0 && (
              <div className="dv-suggestions dv-boundaries">
                <small>补查边界 · 预期由你填写</small>
                {inputs.map((item) => (
                  <button
                    key={item.args}
                    disabled={items.length >= MAX_ROWS}
                    title={item.args}
                    onClick={() => {
                      patch({ criteria: [...items, item] });
                      select(items.length);
                    }}
                  >
                    <Plus size={14} />
                    <span>{item.title}</span>
                    <code>{item.args}</code>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="dv-row-editor">
            <div className="dv-heading">
              <strong>第 {index + 1} 项</strong>
              <button className="dv-remove" onClick={remove} disabled={items.length === 1}>
                <Trash2 size={14} />
                删除此项
              </button>
            </div>
            <Criterion key={index + '-' + row.kind} row={row} patch={replace} draft={draft} />
          </div>
        </div>
        <Targets draft={draft} />
      </section>
      <footer>
        <span className="dv-fine">
          <ListChecks size={15} />
          {items.filter((i) => i.kind !== 'manual').length} 项自动检查
          <span>·</span>
          {items.filter((i) => i.kind === 'manual').length} 项人工核对
        </span>
        <span className="dv-push" />
        <button disabled={busy} className="primary" onClick={review}>
          <CheckCheck size={17} />
          核对标准
        </button>
      </footer>
    </>
  );
}
