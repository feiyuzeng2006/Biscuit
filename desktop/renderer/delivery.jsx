import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckSquare2,
  ChevronRight,
  CircleAlert,
  FileStack,
  FileKey2,
  FolderOpen,
  GitBranch,
  History,
  LockKeyhole,
  Plus,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import { Compose, Edit, newDraft } from './delivery-editor.jsx';
import { Confirm, Evidence, Status, when } from './delivery-evidence.jsx';
import { Report, Share } from './delivery-report.jsx';

const entries = {
  compose: '新建验收',
  edit: '编辑标准',
  confirm: '核对标准',
  prepare: '执行计划',
  evidence: '验收记录',
  share: '共享标准',
  report: '报告预览',
};

function Sample() {
  return (
    <div className="dv-sample">
      <div className="dv-heading">
        <strong>日程时长</strong>
        <small>示例</small>
      </div>
      <p>两场活动，合计应为 90 分钟</p>
      <svg viewBox="0 0 322 130" role="img" aria-label="日程时长示例，旧版 60 分钟，候选版 90 分钟，预期 90 分钟">
        <g className="dv-guide">
          <path d="M2 14H320M2 64H320M2 114H320" />
          <path d="M34 2V128M161 2V128M288 2V128" />
        </g>
        <path d="M34 85 C108 85 107 85 161 55 S211 25 288 25" className="dv-route" />
        <circle cx="34" cy="85" r="7" className="dv-old-dot" />
        <circle cx="288" cy="25" r="12" className="dv-new-dot" />
        <path d="m283 25 3 3 6-6" className="dv-check" />
        <text x="34" y="64" textAnchor="middle">
          60
        </text>
        <text x="288" y="72" textAnchor="middle">
          90
        </text>
        <text className="dv-caption" x="34" y="113" textAnchor="middle">
          旧版
        </text>
        <text className="dv-caption" x="288" y="94" textAnchor="middle">
          候选版
        </text>
      </svg>
      <div className="dv-heading">
        <code>30 + 60 → 90</code>
        <Status value="fixed" />
      </div>
    </div>
  );
}

const utc = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

function TeamAccess({ access, request, refresh, busy, error, blocked }) {
  const [pending, setPending] = useState(null);
  async function inspect(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setPending(null);
    if (file.size > 8192 || !file.name.endsWith('.license'))
      return error('请选择 8 KiB 以内的 .license 授权文件。');
    try {
      const license = await file.text();
      const info = await request('inspect_license', { license });
      if (info) setPending(info);
    } catch {
      error('无法读取团队授权文件。');
    }
  }
  async function activate() {
    const data = await request('activate', { token: pending.token, approved: true });
    setPending(null);
    if (data) refresh();
  }
  return (
    <div className="dv-license">
      <div className="dv-heading">
        <div>
          <strong>{access.active ? '团队版有效至 ' + utc(access.end) : '激活团队版后可新建和运行验收'}</strong>
          <p>本机离线验证。到期后仍可查看记录、导出报告和标准。</p>
        </div>
        {!pending && (
          <label className="dv-file-picker">
            <FileKey2 size={16} />
            {access.active ? '更新授权' : '选择授权文件'}
            <input type="file" aria-label="团队授权文件" accept=".license" disabled={busy} onChange={inspect} />
          </label>
        )}
      </div>
      {pending && (
        <div className="dv-heading dv-activation">
          <div>
            <strong>{pending.team}</strong>
            <p>
              {utc(pending.start)} 至 {utc(pending.end)}
            </p>
            <p>
              {pending.replacing ? '确认后替换本机原有团队授权。' : '确认后保存至本机个人配置目录。'}不会产生扣款。
            </p>
          </div>
          <div className="dv-flex">
            <button disabled={busy} onClick={() => setPending(null)}>
              取消
            </button>
            <button className="primary" disabled={busy || blocked} onClick={activate}>
              {pending.replacing ? '确认替换' : '确认激活'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Home({ home, draft, resume, start, open, discard, pick, busy, children }) {
  const issue = home.issue;
  const enabled = !busy && home.access?.active && !issue;
  const cta = draft ? (
    <button className="primary" onClick={resume} disabled={!enabled}>
      <RotateCcw size={16} />
      继续草稿
    </button>
  ) : (
    <button className="primary" onClick={start} disabled={!enabled}>
      <Plus size={17} />
      新建验收
    </button>
  );
  const badge = draft && (
    <button disabled={busy} onClick={discard}>
      放弃草稿
    </button>
  );
  return (
    <>
      <section className="dv-body dv-home">
        {children}
        {issue && (
          <div className="dv-notice dv-heading">
            <span>{issue}</span>
            <button onClick={pick} className="act">
              <FolderOpen size={15} />
              打开项目
            </button>
          </div>
        )}
        {!home.entries.length ? (
          <div className="dv-welcome">
            <div>
              <div className="dv-overline">
                <GitBranch size={17} />
                版本对照
              </div>
              <h3>
                这次修复，
                <br />
                可以交付了吗？
              </h3>
              <p>用同一套要求检查旧版和候选版。看清修好的问题、保留的行为，以及还需要人来确认的细节。</p>
              <div className="dv-flex">
                {cta}
                {badge}
              </div>
            </div>
            <Sample />
          </div>
        ) : (
          <div className="dv-list">
            <div className="dv-heading">
              <h3>验收记录</h3>
              <div className="dv-flex">
                {badge}
                {cta}
              </div>
            </div>
            {draft && <p>草稿　{draft.title || '未命名'}　·　仅保留在当前窗口</p>}
            <div className="dv-ledger">
              <div>
                <span>验收名称</span>
                <span>上次结果</span>
                <span>记录数</span>
                <span>最后更新</span>
                <span />
              </div>
              {home.entries.map((item) => (
                <button key={item.id} disabled={busy} onClick={() => open(item.id)}>
                  <span>
                    <strong>{item.title}</strong>
                    <small>v{item.number}</small>
                  </span>
                  <Status value={item.last?.state} />
                  <span>{item.count} 次</span>
                  <span>{when(item.updated)}</span>
                  <ChevronRight size={16} />
                </button>
              ))}
            </div>
            <p className="dv-hint">
              <History size={14} />
              打开记录时重新核对当前工作区、运行环境和标准。
            </p>
          </div>
        )}
      </section>
      <footer>
        <span className="dv-fine">
          <LockKeyhole size={14} />
          仅在本机保存
        </span>
        <span className="dv-push" />
        <span>Linux · Python / Node.js · Git 项目</span>
      </footer>
    </>
  );
}

export function Delivery({ Sheet, api, workspace, needDesk, status, close }) {
  const [page, setPage] = useState('home');
  const [home, setHome] = useState(null);
  const [draft, setDraft] = useState(api.deliveryDraft || null);
  const [index, setIndex] = useState(0);
  const [view, setView] = useState(null);
  const [local, setLocal] = useState({});
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState(null);
  const [stopping, setStopping] = useState(false);
  const [report, setReport] = useState(null);
  const [standard, setStandard] = useState(null);
  const [options, setOptions] = useState({});
  const [notice, setNotice] = useState('');
  const current = useRef(null);
  const body = useRef(null);
  const running = busy === 'run';
  const locked = !!busy;
  const blocked = status.mode === 'readonly' || status.mode === 'plan';
  const record = view ? { id: view.entry.id, run: view.run?.id, evidence: view.run?.sha } : {};

  async function request(action, fields = {}) {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setError('');
    setBusy(action);
    setNotice('');
    try {
      // Only a reviewed run may extend the UI wait. Do not send a client
      // timeout to the executor or take one from an imported standard.
      const budget = action === 'run' ? preview?.capture?.runtime?.budget : undefined;
      const result = await api.request('delivery', { ...fields, action }, controller.signal, setProgress, budget);
      if (controller.signal.aborted) return;
      if (result.error || !result.data) throw Error(result.error || '没有收到完整的验收记录。');
      return result.data;
    } catch (err) {
      if (action === 'review') {
        const match = err.message?.match(/^第 (\d+) 项/);
        if (match && +match[1] <= fields.draft.criteria.length) setIndex(+match[1] - 1);
      }
      if (!controller.signal.aborted) {
        // A rejected re-check must not leave a previous pass presented as current.
        if (['prepare', 'run', 'manual', 'open', 'report'].includes(action)) {
          setView((current) =>
            current?.run ? { ...current, verdict: 'stale', obsolete: '未能复核当前版本，请刷新记录' } : current,
          );
        }
        setError(err.message || '暂时无法连接到验收服务。');
      }
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy('');
      }
    }
  }

  function updateDraft(value) {
    api.deliveryDraft = value;
    setDraft(value);
    setError('');
  }
  const patch = (change) => updateDraft({ ...draft, ...change });
  const edit = (value, i) => {
    updateDraft(value);
    setIndex(i);
    setPage('edit');
  };
  const display = (data) => {
    if (data) {
      if (data.entry.id !== view?.entry.id || data.plan.sha !== view?.plan.sha || data.run?.id !== view?.run?.id) {
        setLocal(data.run?.runtime?.local?.options || {});
      }
      setView(data);
      setPage('evidence');
    }
  };
  async function list() {
    setPage('home');
    setView(null);
    if (needDesk) {
      setHome({ entries: [], issue: '请选择项目根目录，再检查这次交付。' });
      return;
    }
    const data = await request('list');
    if (data) setHome(data);
  }
  const open = async (id, which = {}) => display(await request('open', { id, ...which }));
  const refresh = () =>
    page === 'evidence'
      ? open(view.entry.id, view.run ? { run: view.run.id } : { version: view.plan.sha })
      : list();
  useEffect(() => {
    list();
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, []);
  useEffect(() => {
    if (page !== 'evidence') return;
    const onFocus = () => {
      if (!current.current) refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [page, view]);
  useLayoutEffect(() => {
    const host = body.current;
    const area = host?.querySelector('.dv-body');
    if (area) area.scrollTop = 0;
    if (page !== 'home') (host?.querySelector('[data-focus="title"]') || host?.querySelector('header h2'))?.focus();
  }, [page]);

  async function start(revision) {
    const setup = await request('setup');
    if (!setup) return;
    const value = newDraft(setup, revision);
    if (revision) edit(value, 0);
    else {
      updateDraft(value);
      setPage('compose');
    }
  }
  async function review() {
    const { title, base, criteria, reason, id, version, original } = draft;
    const data = await request('review', { id, version, draft: { title, base, criteria, reason, original } });
    if (data) {
      setPreview(data);
      setPage('confirm');
    }
  }
  async function lock(review) {
    const data = await request('confirm', { token: preview.token, approved: true, review });
    if (data) {
      updateDraft(null);
      setPreview(null);
      display(data);
    } else setPage('edit');
  }
  async function prepare() {
    const options = { ...local };
    if (local.history) {
      const roots = local.history.roots.map((p) => p.trim()).filter(Boolean);
      options.history = { ...local.history, roots, commit: local.history.commit.trim() };
    }
    const data = await request('prepare', { id: view.entry.id, version: view.entry.current, local: options });
    if (data) {
      setPreview(data);
      setPage('prepare');
    }
  }
  async function run() {
    setProgress(null);
    setStopping(false);
    const data = await request('run', { token: preview.token, approved: true });
    setPage('evidence');
    setPreview(null);
    setProgress(null);
    setStopping(false);
    display(data);
  }
  function stop() {
    if (stopping) return;
    setStopping(true);
    if (progress?.ticket) api.send({ op: 'delivery_cancel', ticket: progress.ticket });
    else current.current?.abort();
  }
  async function manual(key, decision, note) {
    display(await request('manual', { ...record, key, decision, note, approved: true }));
  }
  async function previewReport(next = {}) {
    const prior = options;
    setOptions(next);
    const data = await request('report', { ...record, options: next });
    if (data) {
      setReport(data);
      setPage('report');
    } else setOptions(prior);
  }
  async function shareStandard() {
    const data = await request('standard', { id: view.entry.id, version: view.plan.sha });
    if (data) {
      setStandard(data);
      setPage('share');
    }
  }
  async function save() {
    setError('');
    setNotice('');
    try {
      const output = await api.invoke(
        'save_delivery',
        page === 'share'
          ? { id: view.entry.id, version: view.plan.sha, sha: standard.sha, format: 'standard' }
          : { ...record, sha: report.sha, options },
      );
      if (!output.canceled) setNotice('已保存至 ' + output.path);
    } catch (err) {
      setError(err.message?.split('Error: ').at(-1) || '报告保存失败。');
    }
  }
  function back() {
    if (locked) return;
    setError('');
    if (page === 'confirm') setPage('edit');
    else if (['prepare', 'share', 'report'].includes(page) || (page === 'edit' && draft.id && view)) {
      setPage('evidence');
      if (page === 'report') open(view.entry.id, { run: view.run.id });
    } else list();
  }
  function dismiss() {
    if (running) return stop();
    if (!['confirm', 'manual', 'activate'].includes(busy)) close();
  }
  const pick = () => {
    close();
    requestAnimationFrame(api.pickDesk);
  };
  const project = home?.workspace || workspace?.split(/[\\/]/).filter(Boolean).at(-1);
  const access = view?.access || home?.access;
  return (
    <Sheet kind="delivery-dialog" label="交付验收" close={dismiss}>
      <div className={'dv-root dv-page-' + page} ref={body}>
        <header>
          {page === 'home' ? (
            <CheckSquare2 className="dv-brand" size={19} />
          ) : (
            <button className="chip" onClick={back} disabled={locked} aria-label="返回">
              <ArrowLeft size={18} />
            </button>
          )}
          <h2 tabIndex={-1}>交付验收</h2>
          {project && !needDesk && (
            <span className="dv-project" title={project}>
              {project}
            </span>
          )}
          {entries[page] && (
            <span className="dv-location">
              <ChevronRight size={13} />
              {entries[page]}
            </span>
          )}
          <span className="dv-push" />
          <small className="dv-access">{access?.label}</small>
          {['home', 'evidence'].includes(page) && (
            <button className="chip" disabled={locked} title="重新核对" aria-label="重新核对" onClick={refresh}>
              <RefreshCw size={15} />
            </button>
          )}
          <button
            data-initial
            className="chip"
            title={running ? '停止验收' : '关闭'}
            aria-label={running ? '停止并返回' : '关闭'}
            onClick={dismiss}
          >
            <X size={18} />
          </button>
        </header>
        {error && (
          <div className="dv-error" role="alert">
            <CircleAlert size={16} />
            {error}
            <button className="chip" aria-label="关闭提示" onClick={() => setError('')}>
              <X size={15} />
            </button>
          </div>
        )}
        {!error && blocked && (
          <div className="dv-error">
            <CircleAlert size={16} />
            当前为只读或规划模式，可查看记录，确认和运行前请切换模式。
          </div>
        )}
        {locked && !running && <div role="status" className="dv-loading" aria-label="正在核对项目" />}
        {page === 'home' &&
          (home ? (
            <Home
              home={home}
              draft={draft}
              resume={() => (draft.criteria.length ? edit(draft, 0) : setPage('compose'))}
              start={() => start(null)}
              open={open}
              discard={() => updateDraft(null)}
              pick={pick}
              busy={locked}
            >
              {home.access && home.access.kind !== 'preview' && (
                <TeamAccess
                  access={home.access}
                  request={request}
                  refresh={list}
                  busy={locked}
                  error={setError}
                  blocked={blocked}
                />
              )}
            </Home>
          ) : (
            <div className="dv-body dv-blank">
              <FileStack size={26} />
              {error ? '请核对项目后重试。' : '正在读取验收记录…'}
            </div>
          ))}
        {page === 'compose' && (
          <Compose draft={draft} patch={patch} edit={edit} request={request} error={setError} busy={locked} />
        )}
        {page === 'edit' && (
          <Edit draft={draft} index={index} select={setIndex} patch={patch} review={review} busy={locked} />
        )}
        {['confirm', 'prepare'].includes(page) && (
          <Confirm
            preview={preview}
            excerpt={(path) => request('excerpt', { token: preview.token, path })}
            lock={lock}
            run={run}
            busy={busy}
            progress={progress}
            stopping={stopping}
            stop={stop}
          />
        )}
        {page === 'evidence' && (
          <Evidence
            view={view}
            local={local}
            setLocal={setLocal}
            open={open}
            revise={() => start(view)}
            prepare={prepare}
            manual={manual}
            report={() => previewReport()}
            share={shareStandard}
            busy={locked}
          />
        )}
        {page === 'share' && <Share plan={view.plan} source={standard.json} save={save} notice={notice} />}
        {page === 'report' && (
          <Report
            report={report}
            options={options}
            preview={previewReport}
            save={save}
            notice={notice}
            busy={locked}
          />
        )}
      </div>
    </Sheet>
  );
}
