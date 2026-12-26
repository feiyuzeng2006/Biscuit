import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronUp } from 'lucide-react';

const invoke = (command, args) => window.feiyuDesktop.core.invoke(command, args);
const key = 'biscuit.update.dismissed';
const readDismissed = () => { try { return localStorage.getItem(key); } catch { return null; } };

export function UpdateNotice() {
  const [update, setUpdate] = useState({ status: 'idle' });
  const [transfer, setTransfer] = useState({ phase: 'idle' });
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(false);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(true);
  const [freeMirror, setFreeMirror] = useState(false);
  const checking = useRef(false);
  const actionInFlight = useRef(false);
  const trigger = useRef(null);

  async function check(automatic = false) {
    if (checking.current) return;
    checking.current = true;
    setBusy(true);
    if (!automatic) {
      setManual(true);
      setExpanded(true);
      setDismissed(null);
      setError('');
      document.dispatchEvent(new Event('feiyu:show-updates'));
    }
    let result;
    try { result = await invoke('check_updates', { automatic }); }
    catch { result = { status: 'error', message: '暂时无法检查更新，请稍后重试' }; }
    finally { checking.current = false; setBusy(false); }
    setUpdate(previous => result.status === 'error' && automatic ? previous : result);
  }

  useEffect(() => {
    let live = true;
    let changed = false;
    const off = window.feiyuDesktop.event.listen('feiyu://update', ({ payload }) => {
      changed = true;
      setTransfer(payload);
    });
    invoke('update_state').then(state => { if (live && !changed) setTransfer(state); }).catch(() => {});
    void check(true);
    const timer = setInterval(() => void check(true), 6 * 60 * 60 * 1000);
    return () => { live = false; off(); clearInterval(timer); };
  }, []);

  async function run(command, args) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setError('');
    try { await invoke(command, args); }
    catch (err) {
      setError(command === 'open_url' ? '无法打开浏览器，请稍后重试' : err.message);
    } finally { actionInFlight.current = false; }
  }

  const active = ['downloading', 'ready', 'installing'].includes(transfer.phase);
  const available = update.status === 'available' && update.latest !== dismissed;
  const failed = error || transfer.message || (manual && update.status === 'error' ? update.message : '');
  const latest = transfer.latest || update.latest;
  const summary = failed ? '更新失败' : active ? {
    downloading: `正在下载 ${transfer.percent}%`, ready: '更新已就绪', installing: '正在安装更新',
  }[transfer.phase] : available ? '发现新版本' : manual ? {
    current: '当前已是最新版本', unavailable: '暂无适用的安装包',
  }[update.status] : '';
  const label = busy && manual ? '正在检查更新…' : summary;
  const panelOpen = !!label && expanded;

  useEffect(() => {
    document.body.toggleAttribute('data-update', !!label);
    function collapse(event) {
      if (!panelOpen || document.body.dataset.side === 'off') return;
      event.preventDefault();
      setExpanded(false);
      if (trigger.current?.closest('section')?.contains(document.activeElement)) trigger.current.focus();
    }
    function reveal() {
      setExpanded(true);
      requestAnimationFrame(() => trigger.current?.focus());
    }
    document.addEventListener('feiyu:collapse-update', collapse);
    document.addEventListener('feiyu:reveal-update', reveal);
    return () => {
      document.removeEventListener('feiyu:collapse-update', collapse);
      document.removeEventListener('feiyu:reveal-update', reveal);
    };
  }, [label, panelOpen]);

  function download() {
    if (update.inApp) void run('prepare_update', { latest: update.latest, freeMirror });
    else void run('open_url', { url: update.downloadUrl });
  }

  function later() {
    setDismissed(update.latest);
    setManual(false);
    try { localStorage.setItem(key, update.latest); } catch { /* Session only. */ }
    document.getElementById('side-status').focus();
  }

  return <>
    {createPortal(<button type="button" className="update-check" disabled={busy || active}
      onClick={() => void check()} title={update.current ? `当前版本 ${update.current}` : undefined}>检查更新</button>,
    document.getElementById('update-check-slot'))}
    {label && <section className="update-panel" aria-label="软件更新">
      <button type="button" className="nav update-entry" ref={trigger} aria-expanded={panelOpen}
        aria-controls="update-details" onClick={() => setExpanded(!expanded)}>
        <span>{label}</span><ChevronUp className="icon" aria-hidden="true" />
      </button>
      <div className="update-card" id="update-details" hidden={!panelOpen}>
        {failed ? <>
          {latest && <p>版本 <strong>{latest}</strong></p>}
          <p role="alert">{failed}</p>
        </> : <p role="status">{active && transfer.phase === 'downloading' ? `正在下载 ${latest} · ${transfer.percent}%` :
          active && transfer.phase === 'ready' ? `新版 ${latest} 已校验，可重启更新` :
          !active && available && !busy ? <>发现新版本 <strong>{update.latest}</strong></> :
          label + (update.status === 'unavailable' && latest ? ` · ${latest}` : '')}</p>}
        {active && transfer.phase === 'downloading' &&
          <progress aria-label="更新下载进度" value={transfer.percent} max={100} />}
        {active && transfer.phase === 'ready' &&
          <button className="update-download" type="button" onClick={() => void run('apply_update')}>重启并更新</button>}
        {!active && !busy && available && update.inApp && (update.downloadUrls?.length > 1 ?
          <p>使用已配置的镜像，按 GitHub 校验值核对。</p> :
          <label className="update-mirror" title="仅本次使用第三方镜像。按 GitHub 发布的大小和 SHA256 校验，失败时回退至官方源。">
            <input type="checkbox" checked={freeMirror} onChange={e => setFreeMirror(e.target.checked)}/>
            <span>免费镜像</span> <span>gh-proxy.com</span>
          </label>)}
        {!active && !busy && (available || failed) && <div className="update-actions">
          <button type="button" className="update-download" onClick={available ? download : () => void check()}>
            {failed ? '重试' : update.inApp ? '立即更新' : '下载更新'}
          </button>
          {available && !failed && <>
            <button type="button" onClick={() => void run('open_url', { url: update.url })}>更新说明</button>
            <button type="button" onClick={later}>稍后</button>
          </>}
        </div>}
      </div>
    </section>}
  </>;
}
