import { app, BrowserWindow, ipcMain, dialog, shell, Notification, Menu, nativeTheme, net, protocol, screen } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { constraints, dialogWidth, compactHeight, fitDialog, workArea } from './dialog-bounds.mjs';
import { AgentProcess, resolveBackend } from './agent.mjs';
import { ReportWriter } from './reports.mjs';
import { ClientSessions } from './clients.mjs';
import { underRoot, readBounded, listFiles, previewFile, uploadFile, MAX_IMAGE } from './files.mjs';
import { pickWorkspace, readLast, writeLast } from './workspace.mjs';
import { installTarget, downloadPackage, installPackage } from './install-update.mjs';
import { createUpdateChecker, downloadPreference } from './updates.mjs';

// Preserve Chromium workspace/localStorage identity across the display-name change.
app.setPath('userData', path.join(app.getPath('appData'), 'feiyu-desktop'));
app.setName('Biscuit');
const checkUpdates = createUpdateChecker({ current: app.getVersion(), platform: process.platform,
  linuxDeb: process.platform === 'linux' && !process.env.APPIMAGE && process.execPath === '/opt/Biscuit/feiyu-desktop',
  arch: process.arch, request: (...args) => net.fetch(...args), now: () => Date.now() });

const target = installTarget({ packaged: app.isPackaged, platform: process.platform,
  executable: process.execPath, env: process.env, current: app.getVersion() });
let updateState = { phase: 'idle' };
let prepared, staging;
const updateCache = path.join(app.getPath('userData'), 'updates');
async function clearOldUpdates() {
  for (const entry of await fsp.readdir(updateCache, {withFileTypes:true}).catch(()=>[])) {
    const match = /^stage-(\d+\.\d+\.\d+)-[a-zA-Z0-9]+$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const dir = path.join(updateCache, entry.name);
    const stat = await fsp.stat(dir).catch(()=>null);
    if (match[1] === app.getVersion() || (stat && Date.now()-stat.mtimeMs > 2*86400_000))
      await fsp.rm(dir,{recursive:true,force:true}).catch(()=>{});
  }
}
function updatePhase(phase, details = {}) {
  updateState = { phase, ...details };
  emit('feiyu://update', updateState);
}
async function prepareUpdate(latest, freeMirror) {
  if (!target || !['idle', 'error'].includes(updateState.phase)) return;
  updatePhase('downloading', { percent: 0, latest });
  try {
    const release = downloadPreference(await checkUpdates(), freeMirror);
    if (release.status !== 'available' || release.latest !== latest) throw Error('版本信息已变化，请重新检查');
    await fsp.mkdir(updateCache, {recursive:true, mode:0o700});
    staging = await fsp.mkdtemp(path.join(updateCache, 'stage-' + release.latest + '-'));
    const file = path.join(staging, path.basename(release.downloadUrl));
    await downloadPackage(release, file, (...args) => net.fetch(...args),
      percent => updatePhase('downloading', { percent, latest }));
    prepared = { file, release };
    updatePhase('ready', { latest });
  } catch (error) {
    if (staging) await fsp.rm(staging, {recursive:true,force:true}).catch(()=>{});
    staging = null; prepared = null;
    updatePhase('error', { message: error.message, latest });
  }
}
async function applyUpdate() {
  if (!target || !prepared || updateState.phase !== 'ready') return;
  const { file, release } = prepared;
  updatePhase('installing', { latest: release.latest });
  try {
    await installPackage(target, file, release.digest, process.resourcesPath, workspace ? ['-w',workspace] : []);
  } catch (error) {
    await fsp.rm(staging, {recursive:true,force:true}).catch(()=>{});
    prepared = null; staging = null;
    updatePhase('error', { latest: release.latest, message: '更新失败：' + error.message });
    return;
  }
  if (target.kind !== 'nsis') await fsp.rm(staging, {recursive:true,force:true}).catch(()=>{});
  staging = null;
  app.quit();
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const rendererURL = pathToFileURL(path.resolve(here, '../dist/index.html')).href;
const visualHost = 'biscuit-widget://host/';
protocol.registerSchemesAsPrivileged([{ scheme: 'biscuit-widget', privileges: { standard: true, secure: true } }]);
const require = createRequire(import.meta.url);
const clients = new ClientSessions((...args) => require('node-pty').spawn(...args),
  event => emit('feiyu://client', event));
const reports = new ReportWriter();
const options = { workspace: null, resume: false, model: null };
const argv = process.argv.slice(app.isPackaged ? 1 : 2);
for (let i = 0; i < argv.length; i++) {
  if (['-w', '--workspace'].includes(argv[i])) options.workspace = argv[++i] || options.workspace;
  else if (['-m', '--model'].includes(argv[i])) options.model = argv[++i];
  else if (['-r', '--resume'].includes(argv[i])) options.resume = true;
}
let lastFile;
let win, agent, terminal, workspace, transition, shown;
let terminalGeneration = 0;
let state = { state: 'starting' };
let quitting = false;
const logDir = process.platform === 'win32' && !process.env.XDG_STATE_HOME
  ? path.join(app.getPath('userData'), 'logs')
  : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'feiyu');
try { fs.mkdirSync(logDir, { recursive: true, mode: 0o700 }); } catch { /* Logging is optional. */ }
const logPath = path.join(logDir, 'desktop.log');
function log(data) {
  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 4 * 1024 * 1024) fs.truncateSync(logPath);
    fs.appendFileSync(logPath, data, { mode: 0o600 });
    fs.chmodSync(logPath, 0o600);
  } catch { /* Logging must not prevent a desktop launch. */ }
  if (process.env.FEIYU_DESKTOP_STDERR) process.stderr.write(data);
}
function emit(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }
function setState(next) { state = next; emit('feiyu://state', next); }
function trusted(event) {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== rendererURL) {
    throw new Error('不允许的桌面调用来源');
  }
}
function stopTerminal() {
  ++terminalGeneration;
  const old = terminal;
  terminal = null;
  try { old?.kill(); } catch {}
}
function dimensions(args) {
  return { cols: Math.trunc(Math.max(2, Math.min(500, Number(args.cols) || 80))),
    rows: Math.trunc(Math.max(2, Math.min(300, Number(args.rows) || 24))) };
}
async function startAgent(next, resume = false) {
  if (transition) throw new Error('工作台正在切换，请稍后再试');
  let validated = false;
  transition = (async () => {
    if (process.platform === 'win32' && /^[a-z]:(?![\\/])/i.test(next))
      throw new Error('请使用带盘符的完整路径，例如 C:\\Projects');
    const target = await fsp.realpath(next);
    if (!(await fsp.stat(target)).isDirectory()) throw new Error('请选择文件夹');
    validated = true;
    reports.reset();
    clients.close();
    stopTerminal();
    if (!agent) agent = new AgentProcess({
      backend: resolveBackend({ packaged: app.isPackaged, resources: process.resourcesPath, root }),
      onEvent: (line, event) => { if (!reports.receive(event)) emit('feiyu://event', line); },
      onState: setState, onLog: log,
    });
    await agent.start(target, { model: options.model, resume });
    workspace = target;
    writeLast(lastFile, target);
    return workspace;
  })();
  try { return await transition; }
  catch (error) {
    if (validated || !workspace) setState({ state: 'error', message: error.message });
    throw error;
  }
  finally { transition = null; }
}
ipcMain.handle('feiyu:directory', async event => {
  trusted(event);
  const result = await dialog.showOpenDialog(win, { title: '选择工作台', properties: ['openDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});
const windowsOverlay = false;
let overlayDark, overlayStyle;
function titleOverlay(dark, height) {
  return { color: dark ? '#141517' : '#FFFFFF', symbolColor: dark ? '#F5F5F7' : '#191A1D', height };
}
function refreshTitleOverlay() {
  if (windowsOverlay && win && !win.isDestroyed()) {
    const dark = overlayDark ?? nativeTheme.shouldUseDarkColors;
    const height = win.getContentBounds().height <= 730 ? 40 : 44;
    const style = dark + '/' + height;
    if (style === overlayStyle) return;
    overlayStyle = style;
    win.setTitleBarOverlay(titleOverlay(dark, height));
  }
}
let dialogDir;
let requestedSize;
let lastApplied;
let moveTimer;

function fitWindow(request, reposition = false) {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
  const current = win.getBounds();
  const wide = current.width > dialogWidth + 48;
  if (wide && !request?.force && !reposition) return;
  const area = workArea(screen.getDisplayMatching(current)) || workArea(screen.getPrimaryDisplay());
  if (!area) {
    if (request && Number.isFinite(request.width) && Number.isFinite(request.height)) {
      win.setContentSize(Math.round(request.width), Math.round(request.height));
    }
    return;
  }
  const { minWidth, minHeight } = constraints(area);
  const [oldWidth, oldHeight] = win.getMinimumSize();
  if (oldWidth !== minWidth || oldHeight !== minHeight) win.setMinimumSize(minWidth, minHeight);

  if (request) requestedSize = { width: Number(request.width), height: Number(request.height), force: request.force === true };
  const size = reposition && wide ? { ...current, force: true } : requestedSize || current;
  const compact = current.height <= compactHeight + 28;
  const { dir, ...bounds } = fitDialog(current, size, area, compact ? undefined : dialogDir);
  if (Object.keys(bounds).some(key => current[key] !== bounds[key])) {
    lastApplied = bounds;
    win.setBounds(bounds, false);
    lastApplied = win.getBounds();
  }
  if (dir !== dialogDir) emit('feiyu://dialog-dir', dir);
  dialogDir = dir;
  return { ...win.getBounds(), dir };
}

ipcMain.handle('feiyu:window', (event, action) => {
  trusted(event);
  if (action === 'minimize') win.minimize();
  else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (action === 'close') win.close();
});
ipcMain.handle('feiyu:command', async (event, command, args = {}) => {
  trusted(event);
  switch (command) {
    case 'title_theme':
      if (typeof args.dark === 'boolean') { overlayDark = args.dark; refreshTitleOverlay(); }
      return;
    case 'resize_dialog': return fitWindow(args || {}) || { dir: dialogDir };
    case 'update_state': return updateState;
    case 'prepare_update': return prepareUpdate(args.latest, args.freeMirror);
    case 'apply_update': return applyUpdate();
    case 'check_updates':
      if (args.automatic === true && process.env.FEIYU_DISABLE_UPDATE_CHECK === '1') {
        return { status: 'idle', current: app.getVersion() };
      }
      return { ...await checkUpdates({ automatic: args.automatic === true }), inApp: !!target };
    case 'connect':
      if (agent?.child && !transition) { emit('feiyu://state', state); return workspace; }
      return startAgent(workspace || options.workspace, options.resume);
    case 'send': return agent?.send(args.line) ?? Promise.reject(new Error('Agent 未连接'));
    case 'save_delivery': {
      const generation = agent?.generation;
      const current = () => agent?.child && agent.generation === generation && !transition && !quitting;
      if (!current()) throw Error('请等项目连接完成后再保存。');
      return reports.save({args, current, send: line => agent.send(line), choose: async (filename,ext) => {
        const result = await dialog.showSaveDialog(win, { title: ext==='json' ? '导出验收标准' : '导出交付验收报告',
          defaultPath: path.join(app.getPath('downloads'), filename),
          filters: [{ name: ext==='json' ? 'Biscuit 验收标准' : '离线 HTML 报告', extensions: [ext] }] });
        return result.canceled ? null : result.filePath;
      }});
    }
    case 'where_am_i': return workspace || options.workspace;
    case 'switch': return startAgent(args.dir);
    case 'upload': return uploadFile(workspace, args.name, args.data);
    case 'read_image': return new Uint8Array(await readBounded(workspace, args.path, MAX_IMAGE)).buffer;
    case 'list_files': return listFiles(workspace, args.path);
    case 'preview_file': return previewFile(workspace, args.path);
    case 'client_list': return clients.list(workspace);
    case 'client_start':
      if (transition || !workspace || args.workspace !== workspace) throw Error('当前项目已改变，请重新打开。');
      return clients.start(args.id, workspace, dimensions(args), args.inherit === true);
    case 'client_write': return clients.write(args.id, args.data);
    case 'client_resize': return clients.resize(args.id, dimensions(args));
    case 'client_stop': return clients.stop(args.id);
    case 'open_url': {
      const url = typeof args.url === 'string' && args.url.length <= 8192 ? URL.parse(args.url) : null;
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('只允许打开不含登录凭据的 http/https 链接');
      }
      return shell.openExternal(url.href);
    }
    case 'notify':
      if (Notification.isSupported()) {
        const notification = new Notification({ title: String(args.title).slice(0, 80), body: String(args.body).slice(0, 240), icon: path.join(here, '../dist/icon.png') });
        notification.on('click', () => { win.show(); win.focus(); });
        notification.show();
      }
      return;
    case 'term_start': {
      if (transition) throw new Error('工作台正在切换，请稍后再试');
      stopTerminal();
      const generation = terminalGeneration;
      const rootDir = workspace;
      const cwd = await underRoot(rootDir, args.cwd || '.');
      if (!(await fsp.stat(cwd)).isDirectory()) throw new Error('终端起始位置必须是文件夹');
      if (generation !== terminalGeneration || rootDir !== workspace) return;
      const pty = require('node-pty');
      const windows = process.platform === 'win32';
      const command = windows ? (process.env.ComSpec ||
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')) : (process.env.SHELL || '/bin/sh');
      const child = pty.spawn(command, windows ? [] : ['-i'], {
        ...dimensions(args), cwd, name: 'xterm-256color', env: { ...process.env, TERM: 'xterm-256color' },
      });
      terminal = child;
      child.onData(data => { if (terminal === child) emit('feiyu://term', data); });
      child.onExit(() => { if (terminal === child) { terminal = null; emit('feiyu://term', '\r\n（shell 已结束）\r\n'); } });
      return;
    }
    case 'term_write':
      if (!terminal) throw new Error('终端未启动');
      if (typeof args.data !== 'string' || args.data.length > 1_000_000) throw new Error('无效终端输入');
      terminal.write(args.data); return;
    case 'term_resize': { const size = dimensions(args); terminal?.resize(size.cols, size.rows); return; }
    case 'term_stop': stopTerminal(); return;
    case 'shown': return shown;
    default: throw new Error('未知桌面能力');
  }
});

app.whenReady().then(async () => {
await clearOldUpdates();
const visualDocument = await fsp.readFile(path.join(here, 'visual-host.html'));
protocol.handle('biscuit-widget', request => request.url === visualHost && request.method === 'GET'
  ? new Response(visualDocument, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'X-DNS-Prefetch-Control': 'off',
  } })
  : new Response(null, { status: 404 }));
lastFile = path.join(app.getPath('userData'), 'workspace.json');
options.workspace = pickWorkspace({ given: options.workspace, cwd: process.cwd(), home: os.homedir(), last: readLast(lastFile) });
Menu.setApplicationMenu(null);
const primary = screen.getPrimaryDisplay();
const work = workArea(primary) || { x: 0, y: 0, width: dialogWidth + 24, height: compactHeight + 24 };
const { minWidth, minHeight } = constraints(work);
const start = fitDialog({
  x: work.x + (work.width - dialogWidth) / 2,
  y: work.y + work.height * 0.66 - compactHeight / 2,
  width: dialogWidth, height: compactHeight,
}, {}, work);
dialogDir = start.dir;
win = new BrowserWindow({
  title: 'Biscuit',
  x: start.x, y: start.y, width: start.width, height: start.height,
  minWidth, minHeight,
  frame: false,
  transparent: true,
  hasShadow: false,
  backgroundColor: '#00000000',
  show: false,
  icon: path.join(here, '../dist/icon.png'),
  webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
});
if (!workArea(primary)) win.setContentSize(start.width, start.height);
function refitAfterMove() {
  clearTimeout(moveTimer);
  moveTimer = setTimeout(() => fitWindow(null, true), 140);
}
function onBoundsChanged() {
  const current = win.getBounds();
  if (lastApplied && ['x', 'y', 'width', 'height'].every(k => Math.abs(current[k] - lastApplied[k]) <= 1)) return;
  lastApplied = null;
  refitAfterMove();
}
win.on('move', onBoundsChanged);
win.on('resized', onBoundsChanged);
const displayEvents = ['display-added', 'display-removed', 'display-metrics-changed'];
for (const event of displayEvents) screen.on(event, refitAfterMove);
for (const event of ['restore', 'unmaximize', 'leave-full-screen']) win.on(event, refitAfterMove);
win.once('closed', () => {
  clearTimeout(moveTimer);
  for (const event of displayEvents) screen.off(event, refitAfterMove);
});
win.webContents.on('did-finish-load', () => emit('feiyu://dialog-dir', dialogDir));
for (const [event, visible] of [['hide', false], ['minimize', false], ['show', true], ['restore', true]]) {
  win.on(event, () => emit('feiyu://window-visible', visible));
}
win.on('resize', refreshTitleOverlay);
win.on('maximize', () => emit('feiyu://window-maximized', true));
win.on('unmaximize', () => emit('feiyu://window-maximized', false));
win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
win.webContents.on('will-frame-navigate', event => {
  const { frame, initiator, url, isMainFrame } = event;
  const main = win.webContents.mainFrame;
  if (!isMainFrame && frame?.parent === main && initiator === main && url === visualHost) return;
  if (!isMainFrame && frame?.parent?.url === visualHost && initiator === frame.parent && url === 'about:srcdoc') return;
  event.preventDefault();
});
win.webContents.on('will-redirect', event => event.preventDefault());
win.webContents.on('will-attach-webview', event => event.preventDefault());
// The workbench uses IPC for network operations. Block any Chromium renderer egress as well.
const rendererId = win.webContents.id;
win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
  (details, callback) => callback({ cancel: details.webContentsId === rendererId }));
win.webContents.session.on('will-download', (event, _item, contents) => {
  if (contents?.id === rendererId) event.preventDefault();
});
win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
win.webContents.session.setPermissionCheckHandler(() => false);
// The page paints before the window is mapped (ready-to-show waits for that), and
// visibilityState already reads "visible" then; the startup animation waits for this instead.
shown = new Promise(resolve => win.once('show', () => resolve(true)));
win.once('ready-to-show', () => win.show());
win.webContents.on('render-process-gone', () => { clients.close(); stopTerminal(); void agent?.stop(); });
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  clients.close();
  stopTerminal();
  Promise.allSettled([agent?.stop(), staging && updateState.phase !== 'installing' ? fsp.rm(staging,{recursive:true,force:true}) : null]).finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());
await win.loadURL(rendererURL);

}).catch(error => { log(error.stack + "\n"); dialog.showErrorBox("Biscuit 启动失败", error.message); app.quit(); });
