import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetStaffCache } from '../../src/services/accounts/staffAuthority';
import { _resetStandingCache } from '../../src/services/accounts/uniauthStanding';
import { _resetStandingState } from '../../src/services/accounts/standing';
import { sellerShownSql } from '../../src/services/accounts/restriction';
import { loadPerson, isUsable } from '../../src/services/messaging/people';
import { createUser, seedReference } from './helpers';
import { countingAuth, deliver, legacyEnv, LOCK, mirrorEnv, req, seedMirror, snap } from './standing-helpers';

const BOOK = '11111111-1111-4111-8111-111111111111';
let n = 0;

beforeEach(async () => {
  _resetStaffCache();
  _resetStandingCache();
  _resetStandingState();
  await seedReference();
  await env.DB.prepare('DELETE FROM ua_state').run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO books (id, region_code, title, source, created_at) VALUES (?, 'TW', 'Calculus', 'manual', '2026-01-01T00:00:00.000Z')",
  )
    .bind(BOOK)
    .run();
});
afterEach(() => vi.restoreAllMocks());

async function seller(email: string, over: Parameters<typeof snap>[1] = {}, course = 'Calculus') {
  const id = await createUser(email);
  await seedMirror(id, snap(id, { version: 1, ...over }));
  await env.DB.prepare(
    `INSERT INTO listings (id, region_code, currency_code, book_id, seller_id, school_id, price, condition, course_name, created_at, updated_at)
     VALUES (?, 'TW', 'TWD', ?, ?, 1, 300, 'noted', ?, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
  )
    .bind(crypto.randomUUID(), BOOK, id, course)
    .run();
  return id;
}

/** The ids of the sellers whose listings the public feed shows (the query string differs per call so the edge cache never answers). */
async function feed(e: Parameters<typeof req>[2], sellerId: string): Promise<number> {
  const res = await req(`/api/v1/listings?seller_id=${sellerId}&nocache=${++n}`, null, e);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { results?: unknown[]; count?: number };
  return body.count ?? body.results?.length ?? 0;
}

describe("a platform restriction hides the seller's listings (decision C4), and unlocking or its end brings them back", () => {
  const e = () => mirrorEnv(countingAuth().AUTH);

  it('a ban, a suspension or a security lock hides them; an unlock event restores them, with no write to the listings', async () => {
    const id = await seller('hide@example.com');
    expect(await feed(e(), id)).toBe(1);
    const before = await env.DB.prepare('SELECT updated_at, status FROM listings WHERE seller_id = ?').bind(id).first();
    await deliver(e(), {
      type: 'account.locked',
      userId: id,
      standing: snap(id, { version: 2, status: 'locked', restriction: LOCK, tokenVersion: 1 }),
    });
    expect(await feed(e(), id)).toBe(0);
    await deliver(e(), { type: 'account.unlocked', userId: id, standing: snap(id, { version: 3, tokenVersion: 1 }) });
    expect(await feed(e(), id)).toBe(1);
    expect(await env.DB.prepare('SELECT updated_at, status FROM listings WHERE seller_id = ?').bind(id).first()).toEqual(before);
    for (const kind of ['suspension', 'security_lock'] as const) {
      await seedMirror(
        id,
        snap(id, {
          version: 9,
          status: 'locked',
          restriction: { ...LOCK, kind, expiresAt: kind === 'suspension' ? Date.now() + 60_000 : null },
        }),
      );
      expect(await feed(e(), id)).toBe(0);
    }
  });

  it('a suspension ends by the clock: the listings return with no event and no job', async () => {
    const until = Date.now() + 5 * 60_000;
    const id = await seller('expire@example.com', { status: 'locked', restriction: { ...LOCK, kind: 'suspension', expiresAt: until } });
    expect(await feed(e(), id)).toBe(0);
    vi.spyOn(Date, 'now').mockReturnValue(until + 1);
    expect(await feed(e(), id)).toBe(1);
  });

  it('a seller banned or switched off here is hidden as well (the union), and the other sellers are untouched', async () => {
    const banned = await seller('banned-local@example.com');
    const fine = await seller('fine@example.com');
    await env.DB.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').bind(banned).run();
    expect(await feed(e(), banned)).toBe(0);
    expect(await feed(e(), fine)).toBe(1);
  });

  it('the search browse by course uses the same predicate in raw SQL', async () => {
    const id = await seller('search@example.com', {}, 'Topology');
    const courseCount = async () => {
      const res = await req(`/api/v1/search/books?course=Topology&nocache=${++n}`, null, e());
      expect(res.status).toBe(200);
      const body = (await res.json()) as { results?: unknown[] } | unknown[];
      return Array.isArray(body) ? body.length : (body.results?.length ?? 0);
    };
    expect(await courseCount()).toBe(1);
    await seedMirror(id, snap(id, { version: 9, status: 'locked', restriction: LOCK }));
    expect(await courseCount()).toBe(0);
  });

  it('the SQL is valid, a literal-time predicate on the mirror columns, and `1` outside mirror mode', async () => {
    const sql = sellerShownSql(env as never as Parameters<typeof sellerShownSql>[0], 'l.seller_id', 1_000);
    expect(sql).toBe('1');
    const on = sellerShownSql({ ...env, AUTH_BACKEND: 'uniauth', UA_STANDING: 'mirror' } as never, 'l.seller_id', 1_000);
    expect(on).toContain("sv.ua_status = 'locked' AND (sv.ua_restricted_until IS NULL OR sv.ua_restricted_until > 1000)");
    await env.DB.prepare(`SELECT count(*) FROM listings l WHERE ${on}`).first();
  });

  it('legacy mode and local mode show every listing as before: the flag decides', async () => {
    const id = await seller('flag@example.com', { status: 'locked', restriction: LOCK });
    expect(await feed(legacyEnv(countingAuth().AUTH), id)).toBe(1);
    expect(await feed({ AUTH_BACKEND: 'local' }, id)).toBe(1);
  });

  it('chat, push and mail treat a restricted person as unreachable; an ended restriction does not', async () => {
    const id = await createUser('person@example.com');
    await seedMirror(id, snap(id, { version: 2, status: 'locked', restriction: LOCK }));
    const mirror = mirrorEnv(countingAuth().AUTH);
    expect(isUsable(await loadPerson({ ...env, ...mirror } as never, id))).toBe(false);
    expect(isUsable(await loadPerson({ ...env, ...legacyEnv(countingAuth().AUTH) } as never, id))).toBe(true);
    await seedMirror(id, snap(id, { version: 3 }));
    expect(isUsable(await loadPerson({ ...env, ...mirror } as never, id))).toBe(true);
  });

  it('the public profile of a restricted person is not found (staff still see it)', async () => {
    const id = await seller('profile@example.com', { status: 'locked', restriction: LOCK });
    expect((await req(`/api/v1/auth/users/${id}`, null, e())).status).toBe(404);
    await seedMirror(id, snap(id, { version: 5 }));
    expect((await req(`/api/v1/auth/users/${id}`, null, e())).status).toBe(200);
  });
});
