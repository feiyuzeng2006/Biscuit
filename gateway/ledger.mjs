import { timingSafeEqual } from 'node:crypto';

export const SCALE = 1_000_000_000;
export const units = value => Math.round(value * SCALE);
export const statusOf = (row, now) => row.revoked ? 'revoked' :
  row.expires_at <= now ? 'expired' : row.used_units >= row.limit_units ? 'exhausted' : 'active';

export function quota(row, now) {
  const held = row.lease_until > now ? row.reserved_units : 0;
  const used = row.used_units - held;
  return {
    plan: row.plan,
    limit_usd: row.limit_units / SCALE,
    used_usd: used / SCALE,
    remaining_usd: Math.max(0, row.limit_units - row.used_units) / SCALE,
    expires_at: new Date(row.expires_at).toISOString(),
    status: statusOf({ ...row, used_units: used }, now),
  };
}

export async function adminAuthorized(request, secret) {
  const token = bearer(request);
  if (!secret || !token) return false;
  const [provided, expected] = await Promise.all([sha256(token), sha256(secret)]);
  return timingSafeEqual(new Uint8Array(provided), new Uint8Array(expected));
}

export function bearer(request) {
  return /^Bearer ([!-~]{1,4096})$/i.exec(request.headers.get('authorization') || '')?.[1];
}

function sha256(value) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
}

async function tokenHash(value) {
  const digest = await sha256(value);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function ledger(db) {
  const sql = (query, ...args) => db.prepare(query).bind(...args);
  return {
    async issue({ plan, models, limit, expires }) {
      const token = 'biscuit_' + crypto.randomUUID().replaceAll('-', '') +
        crypto.randomUUID().replaceAll('-', '');
      const id = crypto.randomUUID();
      await sql(`INSERT INTO subscriptions (id, token_hash, plan, models, limit_units, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`, id, await tokenHash(token), plan, models, limit, expires).run();
      return { id, token };
    },
    async find(token) {
      return token ? sql('SELECT * FROM subscriptions WHERE token_hash = ?', await tokenHash(token)).first() : null;
    },
    async list() {
      return (await sql('SELECT * FROM subscriptions ORDER BY rowid DESC').all()).results;
    },
    async revoke(id) {
      return (await sql('UPDATE subscriptions SET revoked = 1 WHERE id = ?', id).run()).meta.changes;
    },
    async reserve(id, lease, amount, now, deadline) {
      return sql(`UPDATE subscriptions SET used_units = used_units + ?, reserved_units = ?,
        lease = ?, lease_until = ? WHERE id = ? AND revoked = 0 AND expires_at > ?
        AND lease_until <= ? AND limit_units - used_units >= ? RETURNING id`,
      amount, amount, lease, deadline, id, now, now, amount).first();
    },
    async settle(id, lease, cost) {
      await sql(`UPDATE subscriptions SET used_units = used_units - reserved_units + ?,
        reserved_units = 0, lease = NULL, lease_until = 0 WHERE id = ? AND lease = ?`, cost, id, lease).run();
    },
  };
}
