import React, { useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Search,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock3,
  FileCheck2,
  FilePenLine,
  FileText,
  GitCommitHorizontal,
  History,
  Hourglass,
  LockKeyhole,
  Monitor,
  Play,
  RotateCw,
  ShieldCheck,
  Square,
  UserRoundCheck,
} from 'lucide-react';
import { kinds } from './delivery-draft.mjs';

const labels = {
  ready: '标准已确认',
  passed: '验收通过',
  pending: '待人工确认',
  failed: '未通过',
  partial: '有要求未覆盖',
  blocked: '证据不足',
  stopped: '已停止',
  stale: '结论已过期',
  fixed: '已修复',
  kept: '行为保持',
  missed: '仍未修复',
  regressed: '出现回归',
  approved: '人工通过',
  rejected: '人工未通过',
  pass: '通过',
  fail: '未通过',
};
const changeLabels = {
  modified: '测试已修改',
  assertion: '断言行有变化',
  deleted: '测试已删除',
  fewer: '断言疑似减少',
  skip: '出现跳过标记',
  added: '新增测试',
};
const date = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
export const when = (value) => (value ? date.format(value) : '');
const prefix = (value) => value.slice(0, 10);
const description = (item) =>
  kinds[item.kind] + (item.kind === 'manual' ? '' : item.goal === 'fix' ? ' · 验证修复' : ' · 保持原行为');
const tones = {
  passed: 'good',
  fixed: 'good',
  kept: 'good',
  approved: 'good',
  pass: 'good',
  failed: 'bad',
  missed: 'bad',
  regressed: 'bad',
  rejected: 'bad',
  fail: 'bad',
  pending: 'wait',
  blocked: 'warn',
  stale: 'warn',
  partial: 'warn',
};

export function Status({ value, hideIcon = false }) {
  const tone = tones[value] || 'neutral';
  const Icon = { good: CircleCheck, bad: CircleX, warn: CircleAlert, neutral: CircleDashed, wait: Hourglass }[tone];
  return (
    <span className="dv-status" data-tone={tone}>
      {!hideIcon && <Icon size={16} />}
      {labels[value] || '未运行'}
    </span>
  );
}

function Versions({ before, after, delta }) {
  return (
    <div className="dv-versions">
      <div>
        <GitCommitHorizontal size={17} />
        <span>旧版提交</span>
        <code title={before.commit}>{prefix(before.commit)}</code>
      </div>
      <div className="dv-transition">
        <span />
        <ArrowRight size={16} />
      </div>
      <div>
        <Monitor size={16} />
        <span>候选版内容</span>
        <code title={after.sha}>{prefix(after.sha)}</code>
      </div>
      <small>涉及 {delta} 个文件</small>
    </div>
  );
}

function CriterionInfo({ item, privateKey }) {
  return (
    <div className="dv-item-info">
      <strong>{item.title}</strong>
      {item.original && <small>原要求　{item.original}</small>}
      {item.kind !== 'manual' && (
        <small>
          <code>
            {item.path}
            {item.kind === 'example' ? '#' + item.symbol : ''}
          </code>
        </small>
      )}
      {item.kind === 'example' && (
        <small>
          参数 <code>{item.args}</code>　预期 <code>{item.expected}</code>
        </small>
      )}
      {item.selector && (
        <small>
          目标用例 <code>{item.selector}</code>
        </small>
      )}
      {item.kind === 'suite' && privateKey && (
        <small>
          封存测试 <code title={item.pin}>{prefix(item.pin)}</code>
        </small>
      )}
    </div>
  );
}

function Scope({ plan }) {
  return (
    <>
      {!!plan.uncovered.length && (
        <div className="dv-notice dv-missing">
          <strong>{plan.uncovered.length} 条要求未覆盖</strong>
          {plan.uncovered.map((i) => (
            <div key={i}>{plan.original[i]}</div>
          ))}
        </div>
      )}
      {!!plan.amendments.length && (
        <details className="dv-changes">
          <summary>
            <ChevronDown size={14} />
            与上一版相比，{plan.amendments.length} 项检查有变化
          </summary>
          <div>
            {plan.amendments.map(({ source, before, after }) => (
              <div key={source} className="dv-amendment">
                <div>
                  <small>上版 · {description(before)}</small>
                  <CriterionInfo item={before} privateKey />
                </div>
                <ArrowRight size={16} />
                <div>
                  <small>本版 · {description(after)}</small>
                  <CriterionInfo item={after} privateKey />
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </>
  );
}

const pageSize = 8;

function ChangedTest({ item, initial, load, busy, expanded }) {
  const [lines, setLines] = useState(initial);
  const [loading, setLoading] = useState(false);
  const body = (
    <>
      <span data-level={item.level}>{changeLabels[item.level]}</span>
      <code>{item.path}</code>
      <small>
        断言 {item.before.asserts} → {item.after.asserts}　跳过 {item.before.skips} → {item.after.skips}
      </small>
    </>
  );
  if (!load) return <div className="dv-test-change">{body}</div>;
  const toggle = async (e) => {
    if (!e.currentTarget.open || lines || loading || busy) return;
    setLoading(true);
    try {
      const result = await load(item.path);
      if (result) setLines(result.lines);
    } finally {
      setLoading(false);
    }
  };
  return (
    <details className="dv-review-file" open={expanded} onToggle={toggle}>
      <summary className="dv-test-change">
        <ChevronDown size={14} />
        {body}
      </summary>
      <div className="dv-lines" aria-busy={loading}>
        {lines?.length ? (
          <>
            <small>测试改动节选 · 仅本地显示</small>
            {lines.map(([sign, line, code], n) => (
              <div data-mark={sign} key={n}>
                <span>{line}</span>
                <span>{sign}</span>
                <code>{code}</code>
              </div>
            ))}
          </>
        ) : (
          <small>
            {loading ? '正在读取节选…' : lines ? '没有可显示的短节选，请在项目内核对原文件。' :
              '未取得节选，请在当前操作结束后重新展开。'}
          </small>
        )}
      </div>
    </details>
  );
}

function TestChanges({ diff, excerpts, load, busy }) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('all');
  const [page, setPage] = useState(0);
  if (!diff?.count) return null;
  const historical = diff.tests.length < diff.count;
  const needle = query.trim().toLowerCase();
  const matching = diff.tests.filter((row) =>
    (scope === 'all' || (scope === 'attention' ? row.level !== 'added' : row.level === scope)) &&
    row.path.toLowerCase().includes(needle),
  );
  const pages = Math.max(1, Math.ceil(matching.length / pageSize));
  const current = Math.min(page, pages - 1);
  const start = current * pageSize;
  const counts = {};
  for (const row of diff.tests) counts[row.level] = (counts[row.level] || 0) + 1;
  return (
    <details className="dv-changes" open={diff.attention > 0}>
      <summary>
        <ChevronDown size={14} />
        {diff.count} 个测试文件有变化
        {diff.attention > 0 && <strong> · {diff.attention} 个需要核对</strong>}
      </summary>
      <div>
        {historical && (
          <p className="dv-notice">
            旧记录仅保存了 {diff.tests.length} 个文件。重新验收可查看当前版本的完整清单。
          </p>
        )}
        {diff.tests.length > pageSize && (
          <div className="dv-change-tools">
            <div className="dv-change-search">
              <Search size={15} />
              <input type="search" placeholder="查找测试文件" aria-label="查找测试文件" value={query}
                onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
            </div>
            <select aria-label="筛选测试变更" value={scope}
              onChange={(e) => { setScope(e.target.value); setPage(0); }}>
              <option value="all">{historical ? '已保存' : '全部文件'}（{diff.tests.length}）</option>
              <option value="attention">需要核对（{diff.tests.length - (counts.added || 0)}）</option>
              {Object.entries(changeLabels).map(([key, label]) =>
                counts[key] ? <option key={key} value={key}>{label}（{counts[key]}）</option> : null)}
            </select>
            <div className="dv-pagination" role="group" aria-label="测试变更分页">
              <span aria-live="polite">
                {matching.length ? start + 1 + '–' + Math.min(start + pageSize, matching.length) : '0'} / {matching.length}
              </span>
              <button aria-label="上一页" title="上一页" disabled={!current} onClick={() => setPage(current - 1)}>
                <ChevronLeft size={16} />
              </button>
              <button aria-label="下一页" title="下一页" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        )}
        {!matching.length && (
          <p className="dv-change-empty">
            没有匹配的测试文件
            <button className="dv-link" onClick={() => { setQuery(''); setScope('all'); setPage(0); }}>清除筛选</button>
          </p>
        )}
        {matching.slice(start, start + pageSize).map((item) => (
          <ChangedTest key={item.path} item={item} initial={excerpts?.[item.path]} load={load} busy={busy}
            expanded={diff.attention === 1 && item.level !== 'added'} />
        ))}
        <small>标记按文件名前缀、后缀和前 256 KiB 文本估算，请结合实际改动核对。</small>
      </div>
    </details>
  );
}


function Requirements({ plan }) {
  return (
    <div className="dv-criteria">
      {plan.criteria.map((item, i) => (
        <div key={item.key}>
          <span className="dv-index">{String(i + 1).padStart(2, '0')}</span>
          <CriterionInfo item={item} privateKey />
          <small>{kinds[item.kind]}</small>
          <span>{item.kind === 'manual' ? '待核对' : item.goal === 'fix' ? '验证修复' : '保持原行为'}</span>
        </div>
      ))}
    </div>
  );
}

export function Confirm({ preview, lock, run, excerpt, busy, progress, stop, stopping }) {
  const { plan, capture } = preview;
  const [note, setNote] = useState('');
  const executing = busy === 'run';
  const review = !capture && !!plan.diff.attention;
  const step = plan.criteria.find((item) => item.key === progress?.key);
  const runtime = capture?.runtime;
  const count = plan.criteria.filter((r) => r.kind !== 'manual').length;
  return (
    <>
      <section className="dv-body dv-confirm" tabIndex={0} aria-label="核对本次验收范围">
        <div className="dv-heading">
          <h3>{executing ? '正在验收' : capture ? '运行前核对' : '确认验收标准'}</h3>
          <span className="dv-fine">
            <LockKeyhole size={14} />第 {plan.number} 版
          </span>
        </div>
        <p>{plan.title}</p>
        <Versions
          before={plan.baseline}
          after={capture?.after || plan.initial}
          delta={(capture?.change || plan.diff).changed}
        />
        {capture && (
          <div className="dv-sandbox">
            <ShieldCheck size={18} />
            <div>
              <strong>临时只读副本 · 断网运行</strong>
              <p>执行下面列出的项目函数和测试，两个版本各运行 {runtime.repeats} 轮。请仅运行可信的项目代码。</p>
              <small>
                {Object.values(runtime.versions).join('　·　')}　·　{runtime.local?.guest && '常规检查'}单次 {runtime.seconds} 秒，整轮 {runtime.budget} 秒
              </small>
              <LocalSummary runtime={runtime} />
              <details className="dv-command">
                <summary>隔离环境中的启动命令</summary>
                {runtime.commands?.map((cmd) => (
                  <code key={cmd}>{cmd}</code>
                ))}
                <small>
                  通过标准输入传入目标和参数。候选版纳入 {capture.after.files} 个文件，排除 {capture.after.omitted}{' '}
                  个条目。
                </small>
              </details>
            </div>
          </div>
        )}
        {capture?.drift && (
          <p className="dv-notice">确认后测试有变动。本次将按封存标准运行，整单通过前需修订标准。</p>
        )}
        {capture?.overlaid.length > 0 && <p>替换为封存副本的测试　{capture.overlaid.join('、')}</p>}
        <Scope plan={plan} />
        {!executing && (
          <>
            <TestChanges diff={capture?.change || plan.diff} excerpts={preview.excerpts} load={excerpt} busy={busy} />
            {review && (
              <label>
                测试变更说明
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  maxLength={300}
                  placeholder="核对测试后，说明变动是否符合原要求"
                />
              </label>
            )}
          </>
        )}
        <Requirements plan={plan} />
        {!executing && (
          <>
            {plan.reason && <p>修订原因　{plan.reason}</p>}
            <p className="dv-hint">
              {capture
                ? '只读取允许的项目文件和本次选定的依赖，不安装软件。包含未提交改动，排除链接、敏感路径和其他忽略文件。'
                : '标准和所选测试保存在本机项目外。修改需建立新版本并填写原因，此步不会执行项目代码。'}
            </p>
          </>
        )}
      </section>
      {executing ? (
        <footer className="dv-progress" aria-live="polite">
          <div>
            <small>
              {step
                ? step.title +
                  ' · ' +
                  (progress.side === 'before' ? '旧版' : '候选版') +
                  ' 第 ' +
                  progress.repeat +
                  ' 轮'
                : '正在核对版本和运行环境…'}
            </small>
            <progress value={progress?.done || 0} max={progress?.total || count * 4} aria-label="验收进度" />
          </div>
          <span>
            {progress?.done || 0} / {progress?.total || count * 4}
          </span>
          <button className="act" disabled={stopping} onClick={stop}>
            <Square size={14} />
            {stopping ? '正在停止' : '停止验收'}
          </button>
        </footer>
      ) : (
        <footer>
          <span className="dv-fine">
            {capture ? '运行 ' + count + ' 项自动检查 · 共 ' + count * 4 + ' 次' : '下一步可核对运行计划'}
          </span>
          <span className="dv-push" />
          {capture ? (
            <button className="primary" disabled={!!busy} onClick={run}>
              <Play size={15} />
              确认并运行
            </button>
          ) : (
            <button className="primary" disabled={!!busy || (review && !note.trim())} onClick={() => lock(note)}>
              <LockKeyhole size={15} />
              确认并保存
            </button>
          )}
        </footer>
      )}
    </>
  );
}

function Observed({ cell, problems }) {
  if (!cell) return <span className="dv-fine">未自动检查</span>;
  return (
    <div className="dv-observed">
      {cell.actual !== undefined && <code title={cell.actual}>{cell.actual}</code>}
      {cell.total > 0 && (
        <b>
          {cell.total - cell.failed} / {cell.total} 用例
        </b>
      )}
      {cell.problem ? <small>{problems[cell.problem]}</small> : <Status value={cell.state} hideIcon />}
    </div>
  );
}

function Trials({ cell, problems, title }) {
  if (!cell?.trials?.length) return null;
  return (
    <div>
      <b>{title}</b>
      {!!cell.affected?.length && (
        <small className="dv-failures">相关用例（最多 5 项）　<code>{cell.affected.join('、')}</code></small>
      )}
      {cell.skipped > 0 && <small>跳过或待办　{cell.skipped} 项</small>}
      {cell.without_assertion > 0 && (
        <small>登记的 {cell.registered} 个用例中，有 {cell.without_assertion} 个未观察到标准断言。</small>
      )}
      {!!cell.failures?.length && (
        <small className="dv-failures">
          失败用例{cell.failed > cell.failures.length ? '（前 5 项）' : ''}　<code>{cell.failures.join('、')}</code>
        </small>
      )}
      {cell.trials.map((trial, i) => (
        <div className="dv-trial" key={i}>
          <span>第 {i + 1} 轮</span>
          <span>
            {trial.problem ? problems[trial.problem] : labels[trial.state]}
            {trial.actual !== undefined && <code> · {trial.actual}</code>}
            {trial.total > 0 &&
              ' · ' + (trial.total - trial.failed) + '/' + trial.total + ' 用例 · ' + trial.assertions + ' 次断言'}
            {trial.mock_checks > 0 && ' · Mock 断言 ' + trial.mock_checks + ' 次'}
            {trial.shared_checks > 0 && ' · 复用测试方法中的断言 ' + trial.shared_checks + ' 次'}
          </span>
          <span>
            {trial.ms} ms{trial.exit !== null && ' · 校验器退出码 ' + trial.exit}
          </span>
        </div>
      ))}
    </div>
  );
}

function Manual({ submit, busy }) {
  const [note, setNote] = useState('');
  return (
    <div className="dv-manual">
      <label>
        人工核对说明
        <input
          placeholder="说明你如何核实，以及观察到的实际行为"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={300}
        />
      </label>
      <button disabled={busy || !note.trim()} className="act btn--danger" onClick={() => submit('rejected', note)}>
        未通过
      </button>
      <button disabled={busy || !note.trim()} className="act" onClick={() => submit('approved', note)}>
        <Check size={14} />
        确认通过
      </button>
    </div>
  );
}

const reviewAdvice = {
  dependency: '核对两版所需模块。在「本机运行选项」中指定可信的项目依赖，或在项目原有环境中复核。',
  module: '核对该版本是否包含测试引用的本地模块，以及相对路径是否正确。',
  interface: '核对该版本的导出及函数名称。缺失接口无法证明原有行为已修复。',
  metadata: '请核对测试读取的提交。在「本机运行选项」中可只为指定测试提供一个只读历史版本。',
  history: '核对完整提交哈希和所选的顶层路径。副本只有该提交，不能回溯其他版本。',
  sandbox: '用例尝试启动内层隔离。依赖历史的 Python 测试可在「本机运行选项」里选用离线虚拟机。',
  machine: '请核对 KVM 权限、系统内核和 QEMU。没有改用本机直接执行。',
  resource: '可在「本机运行选项」中允许长测试。如仍超出资源上限，请在项目原有环境中复核。',
  timeout: '可在「本机运行选项」中允许长测试，或在原项目中定位耗时的用例。',
  budget: '将检查拆为几份标准，或在「本机运行选项」中允许长测试。',
  no_assert: '请核对相关用例中的断言。仅确认程序没有崩溃、自定义断言或子进程检查，可能无法计入。',
  skipped: '请到满足运行条件的项目环境复核跳过或待办的用例。',
  exit: '请在项目原有环境中复核退出原因。校验器未返回完整的运行结果。',
  error: '请在项目原有环境中复查错误日志，确认测试能运行到目标断言。',
};

function ResultRow({ item, row, problems, review, busy, change }) {
  const manual = item.kind === 'manual';
  return (
    <details className="dv-result-row">
      <summary>
        <ChevronDown size={15} />
        <CriterionInfo item={item} />
        <Observed cell={row.before} problems={problems} />
        <Observed cell={row.after} problems={problems} />
        <div>
          <Status value={row.state} />
          {change && <small>{change === 'broken' ? '上次通过，本次未通过' : '上次未通过，本次通过'}</small>}
          {row.problem && <small>{problems[row.problem]}</small>}
        </div>
      </summary>
      <div className="dv-result-detail">
        {manual ? (
          row.note ? (
            <p>
              {row.note}
              <small>　{when(row.at)}</small>
            </p>
          ) : review && row.state === 'pending' ? (
            <Manual busy={busy} submit={(decision, note) => review(row.key, decision, note)} />
          ) : (
            <p>此记录未完成人工核对。请在最新有效的验收记录中核对。</p>
          )
        ) : (
          <>
            <small>
              {item.goal === 'keep' ? '保持行为需两版均通过。' : '验证修复需旧版出现目标错误，候选版通过。'}
              {item.pin && (
                <>
                  　封存测试 <code title={item.pin}>{prefix(item.pin)}</code>
                </>
              )}
            </small>
            {reviewAdvice[row.problem] && <p>{reviewAdvice[row.problem]}</p>}
            <div className="dv-trials">
              <Trials cell={row.before} title="旧版" problems={problems} />
              <Trials cell={row.after} title="候选版" problems={problems} />
            </div>
          </>
        )}
      </div>
    </details>
  );
}

function Timeline({ view, open, busy }) {
  const { entry, plan, run } = view;
  const select = (event) => {
    const value = event.target.value;
    open(entry.id, value.startsWith('v-') ? { version: value.slice(2) } : { run: value });
  };
  return (
    <label className="dv-history">
      <History size={15} />
      <select value={run?.id || 'v-' + plan.sha} onChange={select} disabled={busy} aria-label="验收历史">
        {entry.revisions.map((version) => {
          const runs = entry.runs.filter((r) => r.plan === version.sha);
          return (
            <optgroup key={version.sha} label={'标准 v' + version.number + '　' + when(version.at)}>
              {!runs.length && <option value={'v-' + version.sha}>第 {version.number} 版 · 未运行</option>}
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  v{r.number}　{when(r.at)} · {labels[r.state]}
                </option>
              ))}
            </optgroup>
          );
        })}
      </select>
    </label>
  );
}

function LocalSummary({ runtime }) {
  const input = runtime.local;
  if (!input) return null;
  const history = input.options.history;
  return (
    <div className="dv-local-summary">
      {input.options.extended && <small>延长时限，单个文件最大 128 MiB，文件描述符上限 512。</small>}
      {input.options.python && <code>Python　{input.options.python}</code>}
      {input.options.node && <code>Node.js　{input.options.node}</code>}
      {input.files > 0 && (
        <small>
          两版共用 {input.files} 个只读依赖文件（{(input.bytes / 1048576).toFixed(1)} MiB）
          　摘要 <code title={input.sha}>{prefix(input.sha)}</code>
          {input.verified_modules > 0 && ' · 其中 ' + input.verified_modules + ' 个 SDK 模块已逐一核对源码摘要'}
        </small>
      )}
      {runtime.package_sources > 0 && <small>在隔离区预编译 Python 依赖，缓存仅用于本次验收。</small>}
      {history && (
        <div className="dv-git-summary">
          <strong>只读 Git 历史 · {input.history.files} 个文件，{input.history.objects} 个对象</strong>
          <code>{history.commit}</code>
          <span>顶层路径　{history.roots.join('、')}</span>
          <small>只提供这一条提交。所选测试也能读取作者、提交说明及根目录名称，不会获得原仓库配置或其他提交内容。</small>
          {history.tests.map((path) => (
            <code key={path}>{history.guest.includes(path) ? '离线虚拟机' : '常规隔离'}　{path}</code>
          ))}
          <small>历史副本摘要　<code title={input.history.sha}>{prefix(input.history.sha)}</code></small>
          {input.guest && (
            <small>
              每次启动独立的断网虚拟机，单次最多 {input.guest.seconds} 秒。内核 {input.guest.kernel}　
              环境摘要 <code title={input.guest.sha}>{prefix(input.guest.sha)}</code>
            </small>
          )}
        </div>
      )}
    </div>
  );
}

function HistoryOptions({ criteria, local, set, busy }) {
  const suites = new Map(criteria.filter((item) => item.kind === 'suite').map((item) => [item.path, item.engine]));
  if (!suites.size) return null;
  const h = local.history;
  function assign(path, mode) {
    const tests = h.tests.filter((p) => p !== path);
    const guest = h.guest.filter((p) => p !== path);
    if (mode !== 'off') tests.push(path);
    if (mode === 'guest') guest.push(path);
    set('history', { ...h, tests, guest });
  }
  return (
    <>
      <label className="dv-extended">
        <input type="checkbox" checked={!!h} disabled={busy} onChange={(e) =>
          set('history', e.target.checked && { commit: '', roots: [], tests: [], guest: [] })} />
        为指定测试提供只读 Git 历史
      </label>
      {h && (
        <div className="dv-git-options">
          <p>两版共用一个本地历史提交。这个选项不会修改验收基线，也不会联网获取历史。</p>
          <label>
            历史提交哈希
            <input className="mono" value={h.commit} disabled={busy} spellCheck={false} autoComplete="off"
              placeholder="完整的 40 或 64 位提交哈希"
              onChange={(e) => set('history', { ...h, commit: e.target.value.trim().toLowerCase() })} />
          </label>
          <label>
            提供哪些顶层文件或目录
            <textarea className="mono" rows={3} disabled={busy} value={h.roots.join('\n')} spellCheck={false}
              onChange={(e) => set('history', { ...h, roots: e.target.value.split('\n') })}
              placeholder="每行一个名称，最多 16 项" />
          </label>
          <small>所选文件、提交作者和说明、根目录名称对指定测试可见。原仓库配置、钩子和其他提交不会复制。</small>
          {Array.from(suites, ([path, engine]) => (
            <label key={path} className="dv-git-test">
              <code>{path}</code>
              <select disabled={busy} value={h.guest.includes(path) ? 'guest' : h.tests.includes(path) ? 'git' : 'off'}
                onChange={(e) => assign(path, e.target.value)}>
                <option value="off">不提供历史</option>
                <option value="git">只读历史</option>
                {engine === 'python' && <option value="guest" disabled={!local.extended}>历史 + 离线虚拟机</option>}
              </select>
            </label>
          ))}
          {Array.from(suites.values()).includes('python') && (
            <small>
              需要内层沙箱的 Python 测试可先允许长测试，再选用虚拟机。需要 Linux x86-64、KVM、QEMU 和本机内核。
              每次独立启动，分配 2 GiB 内存，单次最多 15 分钟。取消虚拟机后可关闭长测试。
            </small>
          )}
        </div>
      )}
    </>
  );
}

function RunOptions({ criteria, local, setLocal, busy }) {
  const engines = new Set(criteria.map((row) => row.engine));
  const set = (key, value) => {
    const next = { ...local };
    if (value) next[key] = value;
    else delete next[key];
    setLocal(next);
  };
  return (
    <details className="dv-meta dv-local">
      <summary>
        <ChevronDown size={14} /> 本机运行选项
        <small>
          {local.python || local.node ? '已选项目依赖' : local.history ? '本机隔离' : '默认隔离环境'}
          {local.history && ' · 只读历史 ' + local.history.tests.length + ' 份'}
          {local.history?.guest.length ? ' · 含离线虚拟机' : local.extended ? ' · 单次 90 秒' : ' · 单次 6 秒'}
        </small>
      </summary>
      <div>
        <p>只在需要时填写项目内的相对路径。两版使用同一份只读副本。目录不会随标准或报告分享。</p>
        {engines.has('python') && (
          <label>
            Python 依赖目录
            <input className="mono" value={local.python || ''} onChange={(e) => set('python', e.target.value)}
              disabled={busy} placeholder=".venv/lib/python3.14/site-packages" spellCheck={false} />
          </label>
        )}
        {engines.has('node') && (
          <label>
            Node.js 依赖目录
            <input className="mono" value={local.node || ''} onChange={(e) => set('node', e.target.value)}
              disabled={busy} placeholder="node_modules 或 node_modules/@scope" spellCheck={false} />
          </label>
        )}
        <small>仅选可信的包目录，合计最多 128 MiB。不会激活虚拟环境或执行安装脚本。</small>
        {local.python && <small>文件名涉及凭据的 SDK 源码须与内置清单逐字节匹配。拒绝读取的路径仍会排除。</small>}
        <label className="dv-extended">
          <input type="checkbox" checked={!!local.extended} disabled={busy || !!local.history?.guest.length}
            onChange={(e) => set('extended', e.target.checked)} />
          允许长测试　常规隔离单次 90 秒，合计 9 分钟
        </label>
        <small>同时提高 CPU、单文件和打开文件数上限，仍断网运行，可随时停止。</small>
        {local.extended && local.python && <small>选中的 Python 包会在隔离区临时预编译，验收结束后清除。</small>}
        <HistoryOptions criteria={criteria} local={local} set={set} busy={busy} />
      </div>
    </details>
  );
}

export function Evidence({ view, open, revise, prepare, manual, report, share, busy, local, setLocal }) {
  const { plan, entry, run, verdict, obsolete, problems, access } = view;
  const current = plan.sha === entry.current;
  const active = access.active && current;
  const canCheck = active && !obsolete && !run?.stopped && !run?.drift;
  const accepted = run?.rows.filter((r) => ['kept', 'fixed', 'approved'].includes(r.state)).length || 0;
  const comparison = run?.comparison;
  return (
    <>
      <section className="dv-body dv-evidence">
        <div className="dv-heading">
          <h3>{plan.title}</h3>
          <Timeline view={view} open={open} busy={busy} />
        </div>
        <div className="dv-verdict">
          <Status value={verdict} />
          <span>
            {run ? accepted + ' / ' + plan.original.length + ' 项符合标准' : plan.criteria.length + ' 项待检查'}
          </span>
          <span className="dv-push" />
          <small>
            标准文件　<code title={plan.standard_sha}>{prefix(plan.standard_sha)}</code>
          </small>
        </div>
        {!current && !run && <p className="dv-notice">标准已修订。可通过历史菜单查看最新版本。</p>}
        {obsolete && <p className="dv-notice">{obsolete}。以下为历史结果。</p>}
        {run?.drift && (
          <p className="dv-notice">测试已改变，需核对标准。选中的测试按已确认的副本运行，整单暂不能通过。</p>
        )}
        <Scope plan={plan} />
        <Versions
          before={plan.baseline}
          after={run?.after || plan.initial}
          delta={(run?.change || plan.diff).changed}
        />
        {active && <RunOptions criteria={plan.criteria} local={local} setLocal={setLocal} busy={busy} />}
        {run ? (
          <div className="dv-results">
            <div className="dv-table-head">
              <span />
              <span>要求与预期</span>
              <span>旧版</span>
              <span>候选版</span>
              <span>结论</span>
            </div>
            {plan.criteria.map((item, i) => (
              <ResultRow
                key={item.key}
                row={run.rows[i]}
                item={item}
                problems={problems}
                change={comparison?.changes[item.key]}
                review={canCheck ? manual : null}
                busy={busy}
              />
            ))}
          </div>
        ) : (
          <Requirements plan={plan} />
        )}
        {comparison && (
          <p className="dv-hint">
            <History size={15} />
            与上次相比，{Object.keys(comparison.changes).length} 项自动检查的结果有变化
            <button className="dv-link" disabled={busy} onClick={() => open(entry.id, { run: comparison.id })}>
              查看上次记录 · {when(comparison.at)}
            </button>
          </p>
        )}
        {canCheck && run?.rows.some((r) => r.state === 'pending') && (
          <p className="dv-hint">
            <UserRoundCheck size={15} />
            展开待人工确认的要求，填写实际观察结果。
          </p>
        )}
        {run && !run.stopped && (
          <p className="dv-hint">
            <Clock3 size={14} />
            用时 {Math.max(0, (run.ended - run.at) / 1000).toFixed(1)} 秒<span>·</span>每个版本计划运行{' '}
            {run.runtime.repeats} 轮<span>·</span>展开单项查看记录
          </p>
        )}
        <TestChanges key={run?.id || plan.sha} diff={run?.change || plan.diff} />
        <details className="dv-meta">
          <summary>
            <ChevronDown size={14} />
            标准与证据摘要
          </summary>
          <dl>
            <dt>确认时间</dt>
            <dd>{when(plan.at)}</dd>
            {plan.reason && (
              <>
                <dt>修订原因</dt>
                <dd>{plan.reason}</dd>
              </>
            )}
            {plan.review && (
              <>
                <dt>测试说明</dt>
                <dd>{plan.review}</dd>
              </>
            )}
            <dt>标准文件</dt>
            <dd>
              <code>{plan.standard_sha}</code>
            </dd>
            <dt>确认记录</dt>
            <dd>
              <code>{plan.sha}</code>
            </dd>
            <dt>旧版提交</dt>
            <dd>
              <code>{plan.baseline.commit}</code>
            </dd>
            {run && (
              <>
                <dt>候选版内容</dt>
                <dd>
                  <code>{run.after.sha}</code>
                </dd>
                <dt>验收记录</dt>
                <dd>
                  <code>{run.sha}</code>
                </dd>
                <dt>运行环境</dt>
                <dd>
                  {Object.values(run.runtime.versions).join('　·　')}　·　{run.runtime.local?.guest && '常规检查'}单次 {run.runtime.seconds} 秒
                  <LocalSummary runtime={run.runtime} />
                </dd>
                <dt>候选版范围</dt>
                <dd>
                  {run.after.files} 个文件，排除 {run.after.omitted} 个条目
                </dd>
              </>
            )}
          </dl>
        </details>
      </section>
      <footer>
        {active && (
          <button onClick={revise} disabled={busy}>
            <FilePenLine size={15} />
            修订标准
          </button>
        )}
        <button onClick={share} disabled={busy}>
          <FileCheck2 size={15} />
          共享标准
        </button>
        <span className="dv-push" />
        {run && (
          <button className="act" disabled={busy} onClick={report}>
            <FileText size={15} />
            预览报告
          </button>
        )}
        {active && (
          <button className="primary" disabled={busy} onClick={prepare}>
            {run ? <RotateCw size={15} /> : <Play size={15} />}
            {run ? '重新验收' : '运行前核对'}
          </button>
        )}
        {!current && (
          <button className="primary" disabled={busy} onClick={() => open(entry.id)}>
            最新标准
          </button>
        )}
      </footer>
    </>
  );
}
