// Launch the user's unmodified official CLI in its own interactive PTY.
// No arbitrary arguments, login files, token reuse, or writes into a user shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const clients = [
  { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', docs: 'https://code.claude.com/docs/en/quickstart' },
  { id: 'agy', name: 'Antigravity CLI', vendor: 'Google', docs: 'https://antigravity.google/docs/install/?tab=cli' },
  { id: 'copilot', name: 'GitHub Copilot CLI', vendor: 'GitHub', docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started' },
  { id: 'codex', name: 'Codex CLI', vendor: 'OpenAI', docs: 'https://developers.openai.com/codex/cli/' },
  { id: 'vibe', name: 'Vibe CLI', vendor: 'Mistral AI', docs: 'https://docs.mistral.ai/vibe/code/cli/' },
];

// The account selected by an official client can change when the desktop
// was started from a development shell. Pass only a boolean to the renderer.
// This does not change the client's own config, keychain or subprocess rules.
const overrides = new Map([
  ['claude', ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']],
  ['agy', ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS']],
  ['codex', ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID']],
  ['copilot', ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']],
  ['vibe', ['MISTRAL_API_KEY', 'MISTRAL_BASE_URL']],
]);
const known = new Set([...overrides.values()].flat());

export function clientEnvironment(id, inherit, source = process.env) {
  const allowed = overrides.get(id);
  if (!allowed) throw Error('未知客户端');
  const env = { ...source, TERM: 'xterm-256color' };
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (known.has(name) && !(inherit === true && allowed.includes(name))) delete env[key];
  }
  return env;
}

function under(file, dir) {
  const relative = path.relative(dir, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

export function resolveClient(id, workspace, env = process.env, home = os.homedir()) {
  if (!clients.some(c => c.id === id)) throw Error('未知客户端');
  const windows = process.platform === 'win32';
  const folders = (env.PATH || '').split(path.delimiter).filter(p => path.isAbsolute(p));
  folders.push(path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'));
  if (windows && env.APPDATA) folders.push(path.join(env.APPDATA, 'npm'));
  const root = fs.realpathSync(workspace);
  for (const dir of new Set(folders)) {
    for (const ext of windows ? ['.exe', '.cmd'] : ['']) {
      try {
        const file = path.join(dir, id + ext);
        const target = fs.realpathSync(file);
        // npm injects the current project's node_modules/.bin in PATH.
        if ((root !== home && (under(file, root) || under(target, root))) ||
            file.split(path.sep).includes('node_modules') || !fs.statSync(file).isFile()) continue;
        fs.accessSync(file, fs.constants.X_OK);
        if (ext === '.cmd') {
          if (/[%!&|^<>"]/.test(file)) continue;
          return { file: path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
            args: ['/d', '/c', file] };
        }
        return { file, args: [] };
      } catch { /* keep searching absolute PATH entries */ }
    }
  }
  return null;
}

export class ClientSessions {
  constructor(spawn, emit) {
    this.spawn = spawn;
    this.emit = emit;
    this.active = new Map();
  }
  list(workspace) {
    const names = new Set(Object.keys(process.env).filter(key => process.env[key]).map(key => key.toUpperCase()));
    return clients.map(c => ({ ...c, installed: !!resolveClient(c.id, workspace),
      hasOverrides: overrides.get(c.id).some(key => names.has(key)),
      running: this.active.has(c.id) }));
  }
  start(id, cwd, size, inherit = false) {
    if (this.active.has(id)) return;
    const launch = resolveClient(id, cwd);
    if (!launch) throw Error('未找到该客户端，请先按官方说明安装。');
    const child = this.spawn(launch.file, launch.args, { ...size, cwd, name: 'xterm-256color',
      env: clientEnvironment(id, inherit) });
    this.active.set(id, child);
    child.onData(data => {
      if (this.active.get(id) === child) this.emit({ id, data });
    });
    child.onExit(({ exitCode }) => {
      if (this.active.get(id) !== child) return;
      this.active.delete(id);
      this.emit({ id, exitCode, ended: true });
    });
  }
  write(id, data) {
    if (!this.active.has(id) || typeof data !== 'string' || data.length > 1_000_000)
      throw Error('客户端未启动或输入无效');
    this.active.get(id).write(data);
  }
  resize(id, { cols, rows }) { this.active.get(id)?.resize(cols, rows); }
  stop(id) {
    const child = this.active.get(id);
    this.active.delete(id);
    try { child?.kill(); } catch { /* process has already exited */ }
  }
  close() { for (const id of this.active.keys()) this.stop(id); }
}
