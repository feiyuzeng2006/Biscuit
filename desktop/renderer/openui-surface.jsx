import React, { Component, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@openuidev/react-ui/components.css';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Callout,
  Input,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tag,
  ThemeProvider,
  createTheme,
} from '@openuidev/react-ui';
import { openuiChatLibrary } from '@openuidev/react-ui/genui-lib';
import { Renderer } from '@openuidev/react-lang';
import './openui-bridge.css';

const roots = new WeakMap();

// Harmonize OpenUI tokens with Biscuit's warm-paper Light and obsidian-charcoal Dark surfaces
const biscuitLightTheme = createTheme({
  background: '#ffffff',
  foreground: '#f6f5f1',
  elevated: '#ffffff',
  sunk: '#f6f5f1',
  textNeutralPrimary: '#1a1a1a',
  textNeutralSecondary: '#4a4a4a',
  textNeutralTertiary: '#6b6b6b',
  borderDefault: '#e5e5e5',
  borderInteractive: '#d4d4d4',
  interactiveAccentDefault: '#1a1a1a',
  interactiveAccentHover: '#333333',
  textAccentPrimary: '#ffffff',
  fontBody: 'var(--font-sans)',
  fontHeading: 'var(--font-serif)',
  fontMono: 'var(--font-mono)',
});

const biscuitDarkTheme = createTheme({
  background: '#1c1c1c',
  foreground: '#242424',
  elevated: '#242424',
  sunk: '#171717',
  textNeutralPrimary: '#e8e8e8',
  textNeutralSecondary: '#b8b8b8',
  textNeutralTertiary: '#9a9a9a',
  borderDefault: '#303030',
  borderInteractive: '#444444',
  interactiveAccentDefault: '#e8e8e8',
  interactiveAccentHover: '#ffffff',
  textAccentPrimary: '#171717',
  fontBody: 'var(--font-sans)',
  fontHeading: 'var(--font-serif)',
  fontMono: 'var(--font-mono)',
});

function useBiscuitThemeMode() {
  const read = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const [mode, setMode] = useState(read);
  useEffect(() => {
    const sync = () => setMode(read());
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  return mode;
}

class OpenUIBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidUpdate(prevProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }
  render() {
    if (this.state.error) {
      return (
        <Callout
          variant="warning"
          title="可视化视图已降级为摘要"
          description={this.props.fallbackText || String(this.state.error?.message || '渲染异常')}
        />
      );
    }
    return this.props.children;
  }
}

function BiscuitOpenUIScope({ children }) {
  const mode = useBiscuitThemeMode();
  return (
    <div className="biscuit-openui-scope" data-openui-mode={mode}>
      <ThemeProvider
        mode={mode}
        lightTheme={biscuitLightTheme}
        darkTheme={biscuitDarkTheme}
        cssSelector=".biscuit-openui-scope"
      >
        {children}
      </ThemeProvider>
    </div>
  );
}

function renderInto(container, element) {
  let root = roots.get(container);
  if (!root) {
    root = createRoot(container);
    roots.set(container, root);
  }
  root.render(element);
  return () => {
    const active = roots.get(container);
    if (active === root) {
      roots.delete(container);
      root.unmount();
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Generative UI: Streaming OpenUI Lang Renderer
// ---------------------------------------------------------------------------

function OpenUIAnswerView({ code, isStreaming, summary, onDraft }) {
  const handleAction = (event) => {
    if (!event || typeof onDraft !== 'function') return;
    // Never auto-open external URLs from model-generated actions; route follow-ups to composer draft.
    if (event.type === 'open_url') return;
    const text =
      event.humanFriendlyMessage ||
      event.params?.message ||
      event.params?.prompt ||
      event.params?.text ||
      (typeof event.params === 'string' ? event.params : '');
    if (text && String(text).trim()) {
      onDraft(String(text).trim());
    }
  };
  return (
    <BiscuitOpenUIScope>
      <OpenUIBoundary resetKey={code} fallbackText={summary}>
        <div className="biscuit-openui-gen">
          <Renderer
            response={code}
            library={openuiChatLibrary}
            isStreaming={Boolean(isStreaming)}
            onAction={handleAction}
          />
        </div>
      </OpenUIBoundary>
    </BiscuitOpenUIScope>
  );
}

// ---------------------------------------------------------------------------
// 2. Built-in Locked Auto-Verifier Minimalist OpenUI Strip
// ---------------------------------------------------------------------------

function AutoVerifyView({ ev }) {
  const state = ev.state || (ev.passed ? 'passed' : 'failed');
  const round = ev.round || 1;
  const maxRounds = ev.max_rounds || 2;
  const headline = ev.headline || '';
  const tiers = Array.isArray(ev.tiers) ? ev.tiers : [];

  if (state === 'running') {
    return (
      <BiscuitOpenUIScope>
        <div className="biscuit-av-openui" role="status">
          <Callout
            variant="info"
            title="正在验证结果"
          />
        </div>
      </BiscuitOpenUIScope>
    );
  }

  const isPass = state === 'passed';
  const isRepair = state === 'repairing';
  const isUnverified = state === 'unverified';
  const statusTagVariant = isPass ? 'success' : (isRepair || isUnverified) ? 'warning' : 'danger';
  const statusLabel = isPass ? '✓ 已验证' : isRepair ? `↻ 自动修复中 ${round}/${maxRounds}` : isUnverified ? '◌ 未完整验证' : '! 验证未完全通过';

  return (
    <BiscuitOpenUIScope>
      <div className="biscuit-av-openui" data-av-state={state}>
        <Accordion
          type="single"
          collapsible
          variant="card"
        >
          <AccordionItem value="evidence">
            <AccordionTrigger
              text={
                <span className="biscuit-av-head">
                  <Tag text={statusLabel} size="sm" variant={statusTagVariant} />
                  <span className="biscuit-av-headline">{headline}</span>
                </span>
              }
            />
            <AccordionContent>
              <div className="biscuit-av-tiers">
                {tiers.map((t) => {
                  const tierVariant = t.passed
                    ? 'success'
                    : (t.status === 'failed' || t.status === 'blocked_by_hard_check')
                      ? 'danger'
                      : 'warning';
                  const tierMeta = t.summary || (
                    t.status === 'not_applicable'
                      ? '自动跳过'
                      : t.passed
                        ? '通过'
                        : t.status === 'unverified'
                          ? '未完整验证'
                          : '未过'
                  );
                  return (
                  <div className="biscuit-av-tier" key={t.tier}>
                    <div className="biscuit-av-tier__top">
                      <Tag
                        text={`Tier ${t.tier} · ${t.label}`}
                        size="sm"
                        variant={tierVariant}
                      />
                      <span className="biscuit-av-tier__meta mono">
                        {tierMeta}
                      </span>
                    </div>
                    {Array.isArray(t.checks) && t.checks.length > 0 && (
                      <ul className="biscuit-av-checks">
                        {t.checks.map((c, idx) => (
                          <li key={idx}>
                            {t.tier === 3
                              ? `${c.met ? '✓' : '✕'} ${c.requirement}${c.evidence ? ' — ' + c.evidence : ''}`
                              : `${c.ok === true ? '✓' : c.ok === false ? '✕' : '◌'} ${c.name}${c.detail ? ' — ' + c.detail : ''}`}
                          </li>
                        ))}
                      </ul>
                    )}
                    {Array.isArray(t.gaps) && t.gaps.length > 0 && (
                      <p className="biscuit-av-gaps">待补缺口：{t.gaps.join('；')}</p>
                    )}
                  </div>
                  );
                })}
              </div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </div>
    </BiscuitOpenUIScope>
  );
}

// ---------------------------------------------------------------------------
// 3. /evolve 3-Layer RSI Inline Dashboard (Built with OpenUI Components)
// ---------------------------------------------------------------------------

const CODE_STATUS_LABELS = {
  worktree_ready: ['已建隔离区', 'info'],
  needs_verification: ['待校验', 'warning'],
  verify_failed: ['校验未过', 'danger'],
  verified_no_changes: ['通过（无改动）', 'neutral'],
  blocked_security: ['安全红线拦截', 'danger'],
  ready_to_apply: ['门控通过 · 可应用', 'success'],
  applied: ['已应用', 'success'],
  rolled_back: ['已回滚', 'neutral'],
};

function EvolveView({ state, defaultVerify, actions }) {
  const [noteInput, setNoteInput] = useState('');
  const [goalInput, setGoalInput] = useState('');
  const [verifyInput, setVerifyInput] = useState(defaultVerify || '');
  const [evalTitle, setEvalTitle] = useState('');
  const [evalCmd, setEvalCmd] = useState('');

  const d = state.data;
  const tab = state.tab || 'skills';
  const tel = d?.telemetry || { total_turns: 0, recent_pass_rate: null, error_turns: 0, correction_turns: 0 };
  const pendingSkills = (d?.skill_proposals || []).filter((p) => p.status === 'pending');
  const codeProps = (d?.code_proposals || []).filter((p) => p.status !== 'discarded');
  const passText = tel.recent_pass_rate == null ? '—' : `${Math.round(tel.recent_pass_rate * 100)}%`;

  return (
    <BiscuitOpenUIScope>
      <div className="rsi-panel biscuit-evolve-openui">
        <div className="rsi-metrics">
          <span><b>{tel.total_turns}</b><small>已记录轮次</small></span>
          <span><b>{passText}</b><small>近期通过率</small></span>
          <span><b>{pendingSkills.length}</b><small>待审提案</small></span>
          <span><b>{(d?.immutable_core || []).length}</b><small>安全红线锁定</small></span>
        </div>

        <Tabs
          value={tab}
          onValueChange={(val) => actions.setTab(val)}
          variant="clear"
          className="rsi-tabs"
        >
          <TabsList aria-label="自我进化层级">
            <TabsTrigger value="skills" text="L1 行为与技能" />
            <TabsTrigger value="code" text="L2 代码自改" />
            <TabsTrigger value="evals" text="L3 评测闭环" />
          </TabsList>

          {state.error && (
            <div className="biscuit-openui-alert">
              <Callout variant="danger" title="操作提示" description={state.error} />
            </div>
          )}
          {state.note && (
            <div className="biscuit-openui-alert" role="status">
              <Callout variant="info" title={state.note} />
            </div>
          )}

          {!d ? (
            <p className="icard__empty">正在读取自我进化状态…</p>
          ) : (
            <>
              <TabsContent value="skills" className="rsi-pane">
                <div className="rsi-form-row">
                  <Input
                    size="small"
                    aria-label="自进化经验或避坑规则"
                    placeholder="可选：写一条想让 Biscuit 永远记住的做法或避坑规则…"
                    value={noteInput}
                    onChange={(e) => setNoteInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        actions.send('reflect', { note: noteInput.trim() });
                        setNoteInput('');
                      }
                    }}
                  />
                  <Button
                    variant="primary"
                    size="small"
                    disabled={state.busy}
                    onClick={() => {
                      actions.send('reflect', { note: noteInput.trim() });
                      setNoteInput('');
                    }}
                  >
                    {state.busy ? '反思中…' : '反思生成提案'}
                  </Button>
                </div>

                <h3 className="rsi-subhead">待审技能提案（{pendingSkills.length}）</h3>
                {!pendingSkills.length ? (
                  <p className="icard__empty">暂无待审提案。日常纠错或工具重复报错后点「反思生成提案」自动提炼。</p>
                ) : (
                  <div className="icard__rows">
                    {pendingSkills.map((p) => (
                      <div className="icard__row rsi-item" key={p.id}>
                        <div className="rsi-item__info">
                          <strong>{p.name}</strong>
                          <small>{p.description} · 证据 {p.evidence_count || 1} 次</small>
                        </div>
                        <div className="rsi-item__acts">
                          <Button
                            variant="primary"
                            size="extra-small"
                            disabled={state.busy}
                            onClick={() => actions.send('approve_skill', { id: p.id })}
                          >
                            批准启用
                          </Button>
                          <Button
                            variant="secondary"
                            size="extra-small"
                            disabled={state.busy}
                            onClick={() => actions.send('dismiss_skill', { id: p.id })}
                          >
                            忽略
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <Separator />

                <h3 className="rsi-subhead">已安装技能适应度（{(d.skills || []).length}）</h3>
                {!(d.skills || []).length ? (
                  <p className="icard__empty">当前还没有已安装技能。</p>
                ) : (
                  <div className="icard__rows">
                    {(d.skills || []).slice(0, 16).map((sk) => {
                      const fitStr =
                        sk.fitness == null
                          ? '未触发'
                          : `${Math.round(sk.fitness * 100)}%（${sk.successes}/${sk.invocations}）`;
                      return (
                        <div className="icard__row rsi-item" key={sk.name}>
                          <div className="rsi-item__info">
                            <strong>{sk.name}{sk.enabled ? '' : '（已停用）'}</strong>
                            <small>适应度 {fitStr} · {sk.description || ''}</small>
                          </div>
                          <div className="rsi-item__acts">
                            {sk.enabled && sk.flag_retire && (
                              <Button
                                variant="secondary"
                                size="extra-small"
                                disabled={state.busy}
                                onClick={() => actions.send('retire_skill', { name: sk.name })}
                              >
                                建议停用
                              </Button>
                            )}
                            <Tag
                              text={sk.enabled ? '启用中' : '已停用'}
                              size="sm"
                              variant={sk.enabled ? 'success' : 'neutral'}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </TabsContent>

              <TabsContent value="code" className="rsi-pane">
                <details className="rsi-core">
                  <summary>
                    不可变安全内核已锁定（{(d.immutable_core || []).length} 条路径，自改永远无法触碰）
                  </summary>
                  <div className="rsi-core__list mono">{(d.immutable_core || []).join(' · ')}</div>
                </details>

                {!d.git_ready ? (
                  <Callout
                    variant="neutral"
                    title="需要 Git 仓库"
                    description="当前工作区不是 Git 仓库。切到 Git 项目（/workspace）后即可创建隔离 worktree 执行代码自改。"
                  />
                ) : (
                  <div className="rsi-stack">
                    <Input
                      size="small"
                      aria-label="自我改进目标"
                      placeholder="自我改进目标（例如：优化代码检索排序并补单元测试）"
                      value={goalInput}
                      onChange={(e) => setGoalInput(e.target.value)}
                    />
                    <div className="rsi-form-row">
                      <Input
                        size="small"
                        aria-label="确定性校验命令"
                        placeholder="确定性校验命令（留空则沿用 /verify，例如 npm test）"
                        value={verifyInput}
                        onChange={(e) => setVerifyInput(e.target.value)}
                      />
                      <Button
                        variant="primary"
                        size="small"
                        disabled={state.busy}
                        onClick={() => {
                          actions.send('propose_code', {
                            goal: goalInput.trim(),
                            verify_cmd: verifyInput.trim(),
                          });
                          setGoalInput('');
                        }}
                      >
                        创建隔离 Worktree
                      </Button>
                    </div>
                  </div>
                )}

                <h3 className="rsi-subhead">隔离分支提案（{codeProps.length}）</h3>
                {!codeProps.length ? (
                  <p className="icard__empty">
                    暂无隔离代码提案。所有代码自改都在独立 worktree 跑完校验后再由你决定是否应用。
                  </p>
                ) : (
                  <div className="icard__rows">
                    {codeProps.map((p) => {
                      const [stText, stVariant] = CODE_STATUS_LABELS[p.status] || [p.status, 'neutral'];
                      return (
                        <div className="icard__row rsi-code-row" key={p.id}>
                          <div className="rsi-item">
                            <div className="rsi-item__info">
                              <div className="biscuit-inline-title">
                                <strong>{p.goal}</strong>
                                <Tag text={stText} size="sm" variant={stVariant} />
                              </div>
                              <small className="mono">
                                {p.branch} · 改动 {(p.files_changed || []).length} 个文件
                              </small>
                            </div>
                            <div className="rsi-item__acts">
                              {!['applied', 'rolled_back'].includes(p.status) && (
                                <>
                                  <Button
                                    variant="secondary"
                                    size="extra-small"
                                    onClick={() =>
                                      actions.insertDraft(
                                        `请在隔离 worktree 目录 ${p.worktree} 中完成自我改进目标：「${p.goal}」。严禁修改不可变安全内核文件，完成后运行校验命令。`
                                      )
                                    }
                                  >
                                    派发执行
                                  </Button>
                                  <Button
                                    variant="secondary"
                                    size="extra-small"
                                    disabled={state.busy}
                                    onClick={() => actions.send('verify_code', { id: p.id })}
                                  >
                                    校验门控
                                  </Button>
                                </>
                              )}
                              {p.status === 'ready_to_apply' && (
                                <Button
                                  variant="primary"
                                  size="extra-small"
                                  disabled={state.busy}
                                  onClick={() => actions.send('apply_code', { id: p.id })}
                                >
                                  应用到当前分支
                                </Button>
                              )}
                              {p.status === 'applied' && (
                                <Button
                                  variant="secondary"
                                  size="extra-small"
                                  disabled={state.busy}
                                  onClick={() => actions.send('rollback_code', { id: p.id })}
                                >
                                  一键回滚
                                </Button>
                              )}
                              <Button
                                variant="tertiary"
                                size="extra-small"
                                disabled={state.busy}
                                onClick={() => actions.send('discard_code', { id: p.id })}
                              >
                                清理
                              </Button>
                            </div>
                          </div>
                          {p.verify_output && (
                            <pre className="rsi-out mono">{p.verify_output.slice(0, 600)}</pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </TabsContent>

              <TabsContent value="evals" className="rsi-pane">
                <div className="rsi-item__acts">
                  <Button
                    variant="secondary"
                    size="small"
                    disabled={state.busy}
                    onClick={() => actions.send('harvest_evals')}
                  >
                    从失败轨迹收集用例
                  </Button>
                  <Button
                    variant="primary"
                    size="small"
                    disabled={state.busy}
                    onClick={() => actions.send('run_eval')}
                  >
                    {state.busy ? '评测中…' : '运行 A/B 评测'}
                  </Button>
                </div>

                {state.report && (
                  <div className="rsi-report" data-promoted={state.report.promoted ? '1' : '0'}>
                    <Callout
                      variant={state.report.promoted ? 'success' : 'neutral'}
                      title={
                        state.report.promoted
                          ? '晋级门控通过（严格提升且零回归）'
                          : '未触发晋级（需严格高于基线且零回归）'
                      }
                      description={`基线 ${state.report.baseline_passed}/${state.report.total} → 候选 ${state.report.candidate_passed}/${state.report.total} · Δ ${state.report.delta * 100 >= 0 ? '+' : ''}${Math.round(state.report.delta * 100)}% · 回归 ${state.report.regressions.length}`}
                    />
                  </div>
                )}

                <div className="rsi-form-row">
                  <Input
                    size="small"
                    aria-label="新增评测名称"
                    placeholder="新增评测名称（如：单测全绿）"
                    value={evalTitle}
                    onChange={(e) => setEvalTitle(e.target.value)}
                  />
                  <Input
                    size="small"
                    aria-label="确定性校验命令"
                    placeholder="确定性校验命令（如：python3 -m unittest）"
                    value={evalCmd}
                    onChange={(e) => setEvalCmd(e.target.value)}
                  />
                  <Button
                    variant="secondary"
                    size="small"
                    disabled={state.busy}
                    onClick={() => {
                      if (!evalTitle.trim() || !evalCmd.trim()) return;
                      actions.send('add_eval', { title: evalTitle.trim(), check_cmd: evalCmd.trim() });
                      setEvalTitle('');
                      setEvalCmd('');
                    }}
                  >
                    添加
                  </Button>
                </div>

                <h3 className="rsi-subhead">离线评测用例（{(d.evals || []).length}）</h3>
                {!(d.evals || []).length ? (
                  <p className="icard__empty">还没有评测用例。可从历史报错/纠错自动收集，或手动添加确定性校验命令。</p>
                ) : (
                  <div className="icard__rows">
                    {(d.evals || []).slice(0, 20).map((c) => (
                      <div className="icard__row rsi-item" key={c.id}>
                        <div className="rsi-item__info">
                          <strong>{c.title}</strong>
                          <small className="mono">
                            {c.category} · {c.last_candidate == null ? '未运行' : c.last_candidate ? '候选通过' : '候选未过'}
                            {c.check_cmd ? ' · ' + c.check_cmd : ''}
                          </small>
                        </div>
                        <Button
                          variant="tertiary"
                          size="extra-small"
                          disabled={state.busy}
                          onClick={() => actions.send('delete_eval', { id: c.id })}
                        >
                          删除
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </TabsContent>
            </>
          )}
        </Tabs>
      </div>
    </BiscuitOpenUIScope>
  );
}

// ---------------------------------------------------------------------------
// 4. /verify Locked Inline Card (OpenUI Callout + Input + Button)
// ---------------------------------------------------------------------------

function VerifyCardView({ value, onSave }) {
  const [cmd, setCmd] = useState(value || '');
  useEffect(() => { setCmd(value || ''); }, [value]);
  return (
    <BiscuitOpenUIScope>
      <div className="rsi-stack">
        <Callout
          variant="success"
          title="内置三层自动验证器 · 锁定开启"
          description="静态构建与测试 · 运行时与页面冒烟 · 独立意图盲审默认锁定开启，不可关闭。下方可叠加项目专属附加校验命令："
        />
        <div className="rsi-form-row">
          <Input
            size="small"
            aria-label="附加校验命令"
            placeholder="例如 npm test 或 .venv/bin/python -m unittest discover"
            value={cmd}
            onChange={(e) => setCmd(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onSave(cmd.trim());
              }
            }}
          />
          <Button variant="primary" size="small" onClick={() => onSave(cmd.trim())}>
            保存
          </Button>
          {value && (
            <Button variant="secondary" size="small" onClick={() => { setCmd(''); onSave(''); }}>
              清空附加
            </Button>
          )}
        </div>
      </div>
    </BiscuitOpenUIScope>
  );
}

// ---------------------------------------------------------------------------
// 5. Inline Option Choice Card (/theme, /mode, /style, /visual, /helper, /sandbox)
// ---------------------------------------------------------------------------

function ChoiceCardView({ options, active, note, onPick }) {
  return (
    <BiscuitOpenUIScope>
      <div className="biscuit-openui-choices">
        {(options || []).map((opt) => {
          const selected = opt.key === active;
          return (
            <button
              key={opt.key}
              type="button"
              className="biscuit-openui-choice icard__choice"
              aria-pressed={selected}
              data-selected={selected ? '1' : '0'}
              onClick={() => onPick(opt.key)}
            >
              <span className="biscuit-openui-choice__body">
                <strong className="icard__label">{opt.label}</strong>
                {opt.about && <small className="icard__desc">{opt.about}</small>}
              </span>
              {selected && <Tag text="当前" size="sm" variant="info" />}
            </button>
          );
        })}
        {note && <Callout variant="warning" title={note} />}
      </div>
    </BiscuitOpenUIScope>
  );
}

window.BiscuitOpenUI = {
  mountOpenUIAnswer(container, props) {
    return renderInto(container, <OpenUIAnswerView {...props} />);
  },
  mountAutoVerify(container, ev) {
    return renderInto(container, <AutoVerifyView ev={ev} />);
  },
  mountEvolve(container, props) {
    return renderInto(container, <EvolveView {...props} />);
  },
  mountVerifyCard(container, props) {
    return renderInto(container, <VerifyCardView {...props} />);
  },
  mountChoiceCard(container, props) {
    return renderInto(container, <ChoiceCardView {...props} />);
  },
};
