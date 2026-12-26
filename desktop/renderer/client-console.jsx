import React, { useLayoutEffect, useRef, useState } from 'react';

// Each session owns a separate xterm instance. Keep it attached to a movable
// host while minimized, so control sequences and scrollback survive a reopen.
export function createClients(desktop, theme) {
  const invoke = (command, args) => desktop.core.invoke(command, args);
  const open = new Map();
  function update() {
    const badge = document.getElementById('client-count');
    const count = [...open.values()].filter(s => s.running).length;
    badge.hidden = count === 0;
    badge.textContent = count + ' 个终端';
  }
  function stop(id, notify = true) {
    const session = open.get(id);
    if (!session) return;
    if (notify && session.running) invoke('client_stop', { id }).catch(() => {});
    open.delete(id);
    session.terminal.dispose();
    session.host.remove();
    update();
  }
  desktop?.event.listen('feiyu://client', ({ payload }) => {
    const session = open.get(payload.id);
    if (!session) return;
    if (payload.ended) {
      session.running = false;
      session.status('已结束，退出码 ' + payload.exitCode);
      update();
    } else session.terminal.write(payload.data);
  });
  new MutationObserver(() => {
    for (const { terminal } of open.values()) terminal.options.theme = theme();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return {
    stop,
    reset() { for (const id of open.keys()) stop(id, false); },
    mount(node, workspace, id, status, inherit) {
      let entry = open.get(id);
      if (!entry) {
        const term = new window.Terminal({
          fontFamily: getComputedStyle(document.body).getPropertyValue('--font-mono'),
          fontSize: 13, lineHeight: 1.26, minimumContrastRatio: 4.5, scrollback: 5000, theme: theme(),
        });
        const fit = new window.FitAddon.FitAddon();
        term.loadAddon(fit);
        const host = document.createElement('div');
        node.append(host);
        term.open(host);
        fit.fit();
        entry = { terminal: term, fit, host, running: true, status };
        open.set(id, entry);
        term.onData(data => {
          if (entry.running) invoke('client_write', { id, data }).catch(() => {
            if (entry.running) entry.status('输入未送达，请检查客户端。');
          });
        });
        term.onResize(({ cols, rows }) => {
          if (entry.running) invoke('client_resize', { id, cols, rows }).catch(() => {});
        });
        invoke('client_start', { workspace, id, cols: term.cols, rows: term.rows, inherit })
          .catch(e => {
            if (open.get(id) !== entry) return;
            entry.running = false;
            entry.status(String(e.message || e).replace(/^.*?Error: /, ''));
            update();
          });
        update();
      } else {
        entry.status = status;
        node.append(entry.host);
        if (!entry.running) status('客户端已结束');
      }
      entry.terminal.focus();
      const observer = new ResizeObserver(() => {
        if (node.clientWidth && node.clientHeight && open.get(id) === entry) entry.fit.fit();
      });
      observer.observe(node);
      return () => { observer.disconnect(); entry.status = () => {}; entry.host.remove(); };
    },
  };
}

export function ClientConsole({ client, pool, workspace }) {
  const ref = useRef(null);
  const [message, status] = useState('');
  const [tick, retry] = useState(0);
  const [confirm, setConfirm] = useState(false);
  useLayoutEffect(() => pool.mount(ref.current, workspace, client.id, status, client.inherit),
    [client.id, client.inherit, tick, pool, workspace]);
  return <>
    <div className="client-console" ref={ref} />
    <footer>
      <span role="status">{message || (confirm ? '结束后无法恢复终端进程。' : '由官方客户端处理登录与权限。收起面板可保留此终端。')}</span>
      {message ? <button className="act" onClick={() => {
        pool.stop(client.id); status(''); retry(i => i + 1);
      }}>重新启动</button> : confirm ? <>
        <button className="act" onClick={() => setConfirm(false)}>取消</button>
        <button className="act btn--danger" onClick={() => {
          pool.stop(client.id); status('终端已关闭'); setConfirm(false);
        }}>确认结束</button>
      </> : <button className="act" onClick={() => setConfirm(true)}>结束</button>}
    </footer>
  </>;
}
