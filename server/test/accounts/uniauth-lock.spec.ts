import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/index';
import type { UniAuthEvent, UniAuthEventMessage, UniAuthRpc } from '../../src/lib/uniauth';
import { _resetTermsCache } from '../../src/middleware/auth';
import { handleUniAuthEvents } from '../../src/queues/uniauthEvents';
import { createUser, login, seedReference } from './helpers';

/**
 * UniAuth's lock/deletion reaches UniBooks through checkSession as well as through events (docs/08 §C): access tokens,
 * refresh and the terms gate all read one cached answer; a local is_active/is_banned still denies on its own.
 */
type Check =
  { ok: true; data: { status: string; tokenVersion: number; consentsOutdated: boolean } } | { ok: false; code: string; status: number };
const answer = (status: string, consentsOutdated = false): Check => ({ ok: true, data: { status, tokenVersion: 0, consentsOutdated } });

function world(checkSession: ReturnType<typeof vi.fn>) {
  const e = { ...env, AUTH_BACKEND: 'uniauth', AUTH: { checkSession } as unknown as UniAuthRpc } as typeof env;
  const request = async (path: string, token: string, method = 'GET', body?: unknown) => {
    const ctx = createExecutionContext();
    const res = await app.request(
      `http://x/api/v1${path}`,
      {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      e,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  };
  const refresh = (refreshToken: string) => request('/auth/refresh', 'x', 'POST', { refresh: refreshToken });
  const event = async (ev: UniAuthEvent) => {
    const msg: UniAuthEventMessage = { eventId: crypto.randomUUID(), at: Date.now(), ...ev };
    const acked: string[] = [];
    const b = {
      queue: 'q',
      messages: [{ body: msg, ack: () => acked.push(msg.eventId), retry: () => {} }],
    } as unknown as MessageBatch<unknown>;
    await handleUniAuthEvents(b, e);
    expect(acked).toHaveLength(1);
  };
  return { e, request, refresh, event };
}

const liveRefreshTokens = async (id: string) =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ? AND rotated_at IS NULL')
    .bind(id)
    .first<{ n: number }>())!.n;
const idOf = async (email: string) =>
  (await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>())!.id;

describe('UniAuth lock awareness', () => {
  beforeEach(async () => {
    _resetTermsCache();
    await seedReference();
  });
  afterEach(() => vi.restoreAllMocks());

  for (const status of ['locked', 'deleted', 'not_found']) {
    it(`an access token of an account UniAuth reports as ${status} is refused and its refresh tokens end`, async () => {
      const email = `lock-${status}@example.com`;
      await createUser(email);
      const { access, refresh } = await login(email);
      const id = await idOf(email);
      const checkSession = vi.fn().mockResolvedValue(answer('ok'));
      const w = world(checkSession);
      expect((await w.request('/auth/me/notifications', access)).status).toBe(200);

      _resetTermsCache(); // another isolate, a minute later
      checkSession.mockResolvedValue(answer(status));
      const res = await w.request('/auth/me/notifications', access);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: { code: 'auth.errAccountDisabled' } });
      expect(await liveRefreshTokens(id)).toBe(0);
      expect((await w.refresh(refresh)).status).toBeGreaterThanOrEqual(401);
      // The profile route is exempt from the terms gate, not from the lock.
      expect((await w.request('/auth/me', access)).status).toBe(401);
    });
  }

  it('the RPC refusing with errAccountDisabled is a denial too; any other failure, or an exception, fails open', async () => {
    await createUser('open@example.com');
    const { access } = await login('open@example.com');
    const checkSession = vi.fn().mockResolvedValue({ ok: false, code: 'auth.errUnavailable', status: 503 });
    const w = world(checkSession);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await w.request('/auth/me/notifications', access)).status).toBe(200);
    checkSession.mockRejectedValue(new Error('rpc down'));
    expect((await w.request('/auth/me/notifications', access)).status).toBe(200);
    checkSession.mockResolvedValue({ ok: false, code: 'auth.errAccountDisabled', status: 403 });
    expect((await w.request('/auth/me/notifications', access)).status).toBe(401);
  });

  it('the answer is remembered for a minute (denial and approval alike), then UniAuth is asked again', async () => {
    await createUser('ttl@example.com');
    const { access } = await login('ttl@example.com');
    const checkSession = vi.fn().mockResolvedValue(answer('locked'));
    const w = world(checkSession);
    for (let i = 0; i < 3; i++) expect((await w.request('/auth/me/notifications', access)).status).toBe(401);
    expect(checkSession).toHaveBeenCalledTimes(1);
    checkSession.mockResolvedValue(answer('ok'));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    try {
      // The access token itself is still valid: unlocked at UniAuth means the local session works again.
      expect((await w.request('/auth/me/notifications', access)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(checkSession).toHaveBeenCalledTimes(2);
  });

  it('refresh asks UniAuth: a lock stops the rotation even though the account.locked event never came', async () => {
    await createUser('refresh@example.com');
    const { refresh } = await login('refresh@example.com');
    const id = await idOf('refresh@example.com');
    const checkSession = vi.fn().mockResolvedValue(answer('locked'));
    const w = world(checkSession);
    const res = await w.refresh(refresh);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'auth.errAccountDisabled' } });
    expect(await liveRefreshTokens(id)).toBe(0);
  });

  it('refresh goes through when UniAuth says ok, and when UniAuth cannot answer', async () => {
    await createUser('refresh-ok@example.com');
    const { refresh } = await login('refresh-ok@example.com');
    const checkSession = vi.fn().mockResolvedValue(answer('ok'));
    const w = world(checkSession);
    expect((await w.refresh(refresh)).status).toBe(200);
    _resetTermsCache();
    checkSession.mockRejectedValue(new Error('down'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const again = await login('refresh-ok@example.com');
    expect((await w.refresh(again.refresh)).status).toBe(200);
  });

  it('the terms gate still blocks outdated terms from the same answer', async () => {
    await createUser('terms@example.com');
    const { access } = await login('terms@example.com');
    const checkSession = vi.fn().mockResolvedValue(answer('ok', true));
    const w = world(checkSession);
    expect((await w.request('/auth/me/notifications', access)).status).toBe(403);
    expect((await w.request('/auth/me', access)).status).toBe(200);
  });

  it('a local switch-off or ban still denies while UniAuth says ok (UniAuth never carries product-level denial)', async () => {
    const w = world(vi.fn().mockResolvedValue(answer('ok')));
    for (const [email, column] of [
      ['off@example.com', 'is_active'],
      ['banned@example.com', 'is_banned'],
    ] as const) {
      await createUser(email);
      const { access, refresh } = await login(email);
      expect((await w.request('/auth/me/notifications', access)).status).toBe(200);
      await env.DB.prepare(`UPDATE users SET ${column} = ? WHERE email = ?`)
        .bind(column === 'is_active' ? 0 : 1, email)
        .run();
      expect((await w.request('/auth/me/notifications', access)).status).toBe(401);
      expect((await w.refresh(refresh)).status).toBe(403);
    }
  });

  describe('events', () => {
    it('account.locked ends the refresh tokens and drops the remembered answer, so the next request asks again', async () => {
      await createUser('ev-lock@example.com');
      const { access } = await login('ev-lock@example.com');
      const id = await idOf('ev-lock@example.com');
      const checkSession = vi.fn().mockResolvedValue(answer('ok'));
      const w = world(checkSession);
      expect((await w.request('/auth/me/notifications', access)).status).toBe(200);
      expect(await liveRefreshTokens(id)).toBeGreaterThan(0);

      checkSession.mockResolvedValue(answer('locked'));
      await w.event({ type: 'account.locked', userId: id });
      expect(await liveRefreshTokens(id)).toBe(0);
      expect((await w.request('/auth/me/notifications', access)).status).toBe(401);
      expect(checkSession).toHaveBeenCalledTimes(2);
    });

    it('account.deleted ends the refresh tokens and drops the remembered answer, also without a local row', async () => {
      await createUser('ev-del@example.com');
      await login('ev-del@example.com');
      const id = await idOf('ev-del@example.com');
      const w = world(vi.fn().mockResolvedValue(answer('ok')));
      await w.event({ type: 'account.deleted', userId: id });
      expect(await liveRefreshTokens(id)).toBe(0);
      // Never had a row here: nothing to delete, nothing fails.
      await w.event({ type: 'account.deleted', userId: 'never-here' });
    });
  });
});
