import { randomBytes, timingSafeEqual } from 'node:crypto';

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

export async function tokenHash(value) {
  const digest = await sha256(value);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

const newToken = () => 'biscuit_' + randomBytes(32).toString('hex');

export function ledger(db) {
  const sql = (query, ...args) => db.prepare(query).bind(...args);
  return {
    async issue({ plan, models, limit, expires }) {
      const token = newToken();
      const id = crypto.randomUUID();
      await sql(`INSERT INTO subscriptions (id, token_hash, plan, models, limit_units, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`, id, await tokenHash(token), plan, models, limit, expires).run();
      return { id, token };
    },
    async createOrder({ id, plan, claimSecret, provider, now, expires }) {
      await sql(`INSERT INTO orders (id, plan_key, plan_name, cny_fen, limit_units, days,
        claim_secret_hash, provider, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, plan.plan_key, plan.plan_name, plan.cny_fen, units(plan.limit_usd), plan.days,
      await tokenHash(claimSecret), provider, now, expires).run();
    },
    order(id) {
      return sql('SELECT * FROM orders WHERE id = ?', id).first();
    },
    async fulfillOrder(orderId, externalId, now) {
      const token = newToken();
      const id = crypto.randomUUID();
      // D1 batches are transactional. Only the order won by this batch can insert a subscription.
      const [updated] = await db.batch([
        sql(`UPDATE orders SET status = 'paid', external_order_id = ?, subscription_id = ?, issued_token = ?
          WHERE id = ? AND status = 'pending' AND expires_at > ?
          AND NOT EXISTS (SELECT 1 FROM orders WHERE external_order_id = ?)
          RETURNING subscription_id`, externalId, id, token, orderId, now, externalId),
        sql(`INSERT INTO subscriptions (id, token_hash, plan, limit_units, expires_at)
          SELECT subscription_id, ?, plan_name, limit_units, ? + days * 86400000
          FROM orders WHERE id = ? AND subscription_id = ?`, await tokenHash(token), now, orderId, id),
      ]);
      return updated.results.length > 0;
    },
    async claimOrder(orderId, secret, now) {
      const hash = await tokenHash(secret);
      const order = await sql(`SELECT orders.*, subscriptions.expires_at AS subscription_expires
        FROM orders LEFT JOIN subscriptions ON subscriptions.id = orders.subscription_id
        WHERE orders.id = ?`, orderId).first();
      if (!order || !timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(order.claim_secret_hash, 'hex'))) return null;
      if (order.status === 'claimed') return { status: 'claimed', token: null };
      if (order.expires_at <= now) return { status: 'expired' };
      if (order.status === 'pending') return { status: 'pending' };
      // RETURNING sees the updated row, so the compare-and-swap gates access to the previously read token.
      const claimed = await sql(`UPDATE orders SET status = 'claimed', issued_token = NULL
        WHERE id = ? AND status = 'paid' AND claim_secret_hash = ? AND expires_at > ?
        RETURNING plan_key, plan_name, limit_units`, orderId, hash, now).first();
      if (!claimed) return { status: 'claimed', token: null };
      return { status: 'claimed', token: order.issued_token, plan_key: claimed.plan_key,
        plan: claimed.plan_name, limit_usd: claimed.limit_units / SCALE,
        expires_at: new Date(order.subscription_expires).toISOString() };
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
