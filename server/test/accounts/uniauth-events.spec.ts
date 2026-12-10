import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { handleUniAuthEvents } from '../../src/queues/uniauthEvents';
import type { UniAuthEvent, UniAuthEventMessage, UniAuthRpc } from '../../src/lib/uniauth';
import { call, createUser, login, seedReference } from './helpers';

function batch(...bodies: UniAuthEventMessage[]) {
  const acked: string[] = [];
  const retried: string[] = [];
  const messages = bodies.map((body) => ({ body, ack: () => acked.push(body.eventId), retry: () => retried.push(body.eventId) }));
  return { b: { queue: 'uniauth-events-unibooks', messages } as unknown as MessageBatch<unknown>, acked, retried };
}
const ev = (e: UniAuthEvent): UniAuthEventMessage => ({ eventId: crypto.randomUUID(), at: Date.now(), ...e });

describe('UniAuth events', () => {
  it('account.locked ends every session of that user', async () => {
    await createUser('lock@example.com');
    const { refresh } = await login('lock@example.com');
    const id = (await env.DB.prepare("SELECT id FROM users WHERE email = 'lock@example.com'").first<{ id: string }>())!.id;
    const { b, acked } = batch(ev({ type: 'account.locked', userId: id }));
    await handleUniAuthEvents(b, env);
    expect(acked).toHaveLength(1);
    expect((await call('/api/v1/auth/refresh', { body: { refresh_token: refresh } })).status).toBe(401);
  });

  it('account.deleted empties the account once, even when the event arrives twice', async () => {
    const id = await createUser('gone@example.com');
    const e = ev({ type: 'account.deleted', userId: id });
    const first = batch(e);
    await handleUniAuthEvents(first.b, env);
    const again = batch(e);
    await handleUniAuthEvents(again.b, env);
    expect(first.acked).toHaveLength(1);
    expect(again.acked).toHaveLength(1);
    expect(await env.DB.prepare('SELECT id FROM users WHERE id = ? AND email = ?').bind(id, 'gone@example.com').first()).toBeNull();
  });

  it('a failing handler retries instead of acknowledging', async () => {
    const ackMerge = vi.fn().mockRejectedValue(new Error('down'));
    const { b, acked, retried } = batch(ev({ type: 'account.merged', requestId: 'r2', fromUserId: 'a', toUserId: 'b' }));
    await handleUniAuthEvents(b, { ...env, AUTH: { ackMerge } as unknown as UniAuthRpc });
    expect(acked).toHaveLength(0);
    expect(retried).toHaveLength(1);
  });

  describe('account.merged', () => {
    const NOW = new Date().toISOString();
    const BOOK = crypto.randomUUID();
    async function seedBook() {
      await seedReference();
      await env.DB.prepare(
        `INSERT OR IGNORE INTO books (id, region_code, title, source, created_at) VALUES (?, 'TW', 'Calculus', 'manual', ?)`,
      )
        .bind(BOOK, NOW)
        .run();
    }
    async function listing(seller: string) {
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO listings (id, region_code, currency_code, book_id, seller_id, price, condition, created_at, updated_at)
         VALUES (?, 'TW', 'TWD', ?, ?, 100, 'new', ?, ?)`,
      )
        .bind(id, BOOK, seller, NOW, NOW)
        .run();
      return id;
    }
    async function order(listingId: string, buyer: string, seller: string, status = 'pending') {
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO orders (id, region_code, currency_code, listing_id, buyer_id, seller_id, status, total_amount, created_at, updated_at)
         VALUES (?, 'TW', 'TWD', ?, ?, ?, ?, 100, ?, ?)`,
      )
        .bind(id, listingId, buyer, seller, status, NOW, NOW)
        .run();
      return id;
    }
    const merge = async (from: string, to: string) => {
      const ackMerge = vi.fn().mockResolvedValue({ ok: true, data: { status: 'done' } });
      const { b, acked } = batch(ev({ type: 'account.merged', requestId: crypto.randomUUID(), fromUserId: from, toUserId: to }));
      await handleUniAuthEvents(b, { ...env, AUTH: { ackMerge } as unknown as UniAuthRpc });
      expect(acked).toHaveLength(1);
      return ackMerge.mock.calls[0]![0] as { ok: boolean; reason?: string };
    };
    const owner = (table: string, col: string, id: string) =>
      env.DB.prepare(`SELECT ${col} AS v FROM ${table} WHERE id = ?`)
        .bind(id)
        .first<{ v: string }>()
        .then((r) => r?.v);

    it('moves listings, orders and per-user rows, retires the source and is idempotent', async () => {
      await seedBook();
      const from = await createUser('mfrom@example.com', { role: 'user' });
      const to = await createUser('mto@example.com');
      const other = await createUser('mother@example.com');
      const l = await listing(from);
      const l2 = await listing(other);
      const o = await order(l2, from, other);
      await env.DB.prepare("INSERT INTO push_devices (user_id, token, platform, created_at, updated_at) VALUES (?, 'tok-m', 'web', ?, ?)")
        .bind(from, NOW, NOW)
        .run();
      await env.DB.prepare(
        'INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, ?, 1, ?, ?), (?, ?, 1, ?, ?)',
      )
        .bind(from, 'TW', NOW, NOW, to, 'TW', NOW, NOW)
        .run();
      const { refresh } = await login('mfrom@example.com');

      expect(await merge(from, to)).toEqual({ requestId: expect.any(String), ok: true });
      expect(await owner('listings', 'seller_id', l)).toBe(to);
      expect(await owner('orders', 'buyer_id', o)).toBe(to);
      expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM push_devices WHERE user_id = ?').bind(from).first<{ n: number }>())!.n).toBe(
        0,
      );
      expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM user_schools WHERE user_id = ?').bind(to).first<{ n: number }>())!.n).toBe(1);
      const row = (await env.DB.prepare('SELECT email, is_active, password_hash FROM users WHERE id = ?')
        .bind(from)
        .first<Record<string, unknown>>())!;
      expect(row).toEqual({ email: `merged+${from}@invalid.unibooks`, is_active: 0, password_hash: null });
      expect((await call('/api/v1/auth/refresh', { body: { refresh_token: refresh } })).status).toBe(401);

      // A second delivery changes nothing and still answers ok.
      expect((await merge(from, to)).ok).toBe(true);
      expect(await owner('listings', 'seller_id', l)).toBe(to);
    });

    it('creates the target row when it has none yet', async () => {
      await seedBook();
      const from = await createUser('mfrom2@example.com', { role: 'staff', first: 'Ann', last: 'Lee' });
      const to = crypto.randomUUID();
      const l = await listing(from);
      expect((await merge(from, to)).ok).toBe(true);
      const t = await env.DB.prepare('SELECT email, name, role, is_active FROM users WHERE id = ?')
        .bind(to)
        .first<Record<string, unknown>>();
      expect(t).toEqual({ email: `merged-target+${to}@invalid.unibooks`, name: 'Ann Lee', role: 'staff', is_active: 1 });
      expect(await owner('listings', 'seller_id', l)).toBe(to);
    });

    it('refuses, and moves nothing, when an order exists between the two accounts', async () => {
      await seedBook();
      const from = await createUser('mfrom3@example.com');
      const to = await createUser('mto3@example.com');
      const l = await listing(from);
      await order(l, to, from);
      const r = await merge(from, to);
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/between/);
      expect(await owner('listings', 'seller_id', l)).toBe(from);
      expect((await env.DB.prepare('SELECT is_active FROM users WHERE id = ?').bind(from).first<{ is_active: number }>())!.is_active).toBe(
        1,
      );
    });

    it('refuses when the source has a higher role than the target', async () => {
      const from = await createUser('mfrom4@example.com', { role: 'admin' });
      const to = await createUser('mto4@example.com');
      expect((await merge(from, to)).ok).toBe(false);
    });
  });
});
