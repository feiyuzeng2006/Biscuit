// Only the main process owns the save path. After the native dialog closes,
// obtain a fresh report from the current backend and compare to the preview.
import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';

const id = /^[0-9a-f]{32}$/;
const sha = /^[0-9a-f]{64}$/;
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value);

export class ReportWriter {
  #waiting = null;
  #saving = false;

  receive(event) {
    if (event?.kind !== 'delivery' || !this.#waiting || event.ticket !== this.#waiting.ticket) return false;
    if (event.error || event.action !== this.#waiting.action)
      this.#waiting.reject(new Error('无法复核内容，请重新预览。'));
    else this.#waiting.resolve(event.data);
    return true;
  }

  reset() {
    this.#waiting?.reject(new Error('项目已切换，请重新预览。'));
  }

  async #request(send, fields) {
    const ticket = 'export-' + randomUUID();
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        this.#waiting = { ticket, resolve, reject, action: fields.action };
        timer = setTimeout(() => reject(new Error('重新核对报告超时，请重试。')), 90000);
        Promise.resolve(send(JSON.stringify({ op: 'delivery', ticket, ...fields }))).catch(() =>
          reject(new Error('后端未连接，请稍后重试。')),
        );
      });
    } finally {
      clearTimeout(timer);
      this.#waiting = null;
    }
  }

  async save({ args, choose, current, send }) {
    if (this.#saving) throw new Error('已有报告正在保存。');
    const standard = args?.format === 'standard';
    const ext = standard ? 'json' : 'html';
    if (
      !valid(id, args?.id) ||
      !valid(sha, args.sha) ||
      (standard ? !valid(sha, args.version) : !valid(id, args.run) || !valid(sha, args.evidence))
    ) {
      throw new Error('报告标识无效，请重新预览。');
    }
    this.#saving = true;
    try {
      const target = await choose(
        standard
          ? 'biscuit-standard-' + args.sha.slice(0, 10) + '.json'
          : 'biscuit-review-' + args.run.slice(0, 10) + '.html',
        ext,
      );
      if (!target) return { canceled: true };
      if (!path.isAbsolute(target) || path.extname(target).toLowerCase() !== '.' + ext)
        throw new Error('请使用 .' + ext + ' 文件名。');
      if (!current()) throw new Error('项目已切换，请重新预览。');
      const fields = standard
        ? { action: 'standard', id: args.id, version: args.version }
        : {
            action: 'report',
            id: args.id,
            run: args.run,
            evidence: args.evidence,
            options: Object.fromEntries(
              ['titles', 'examples', 'targets'].map((k) => [k, args.options?.[k] === true]),
            ),
          };
      const report = await this.#request(send, fields);
      const content = standard ? report?.json : report?.html;
      if (
        !current() ||
        typeof content !== 'string' ||
        content.length > 2_000_000 ||
        report.sha !== args.sha ||
        createHash('sha256').update(content).digest('hex') !== args.sha
      ) {
        throw new Error('验收结论或报告内容已变化，请先刷新预览。');
      }
      let file;
      try {
        file = await open(target, 'wx', 0o600);
        await file.writeFile(content, 'utf8');
        await file.sync();
      } catch (error) {
        if (error.code === 'EEXIST') throw new Error('文件已存在，请另选文件名。');
        throw new Error('文件未能完整写入，请检查目录权限和可用空间。');
      } finally {
        await file?.close();
      }
      return { canceled: false, name: path.basename(target), path: target };
    } finally {
      this.#saving = false;
    }
  }
}
