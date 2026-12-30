import { createServer } from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.mjs';
import { hasUpstreamKey } from './upstreams.mjs';

export function sqliteLedger(filename = ':memory:') {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout = 5000;');
  const migrations = new URL('./migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  return {
    close: () => db.close(),
    prepare(query) {
      const stmt = db.prepare(query);
      return { bind: (...args) => ({
        first: async () => stmt.get(...args),
        all: async () => ({ results: stmt.all(...args) }),
        run: async () => ({ meta: { changes: stmt.run(...args).changes } }),
        execute: () => stmt.columns().length ? { results: stmt.all(...args) }
          : { meta: { changes: stmt.run(...args).changes } },
      }) };
    },
    async batch(statements) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(stmt => stmt.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  if (!process.env.ADMIN_SECRET || !hasUpstreamKey(process.env)) {
    throw Error('Set ADMIN_SECRET and at least one provider key: DEEPSEEK_API_KEY, MOONSHOT_API_KEY, ZHIPU_API_KEY, DASHSCOPE_API_KEY, MINIMAX_API_KEY, or OPENROUTER_API_KEY.');
  }
  const env = { ...process.env, DB: sqliteLedger(process.env.LEDGER_PATH || 'subscriptions.sqlite') };
  createServer(async (incoming, outgoing) => {
    try {
      const body = ['GET', 'HEAD'].includes(incoming.method) ? undefined : Readable.toWeb(incoming);
      const url = new URL('http://127.0.0.1');
      const target = new URL(incoming.url, url);
      if (target.origin !== url.origin) { outgoing.writeHead(400).end(); return; }
      const request = new Request(target, { method: incoming.method, headers: incoming.headers, body, duplex: 'half' });
      const response = await worker.fetch(request, env, {
        waitUntil: promise => promise.catch(() => console.error('Biscuit gateway settlement failed')),
      });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
      else outgoing.end();
    } catch {
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  }).listen(Number(env.PORT || 8787), '127.0.0.1', () => console.log('Biscuit gateway listening on localhost'));
}
