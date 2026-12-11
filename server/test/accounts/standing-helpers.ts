import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { vi } from 'vitest';
import { app } from '../../src/index';
import type { Env } from '../../src/env';
import type { UniAuthEvent, UniAuthEventMessage, UniAuthRpc, UniAuthStanding } from '../../src/lib/uniauth';
import { handleUniAuthEvents } from '../../src/queues/uniauthEvents';
import { signToken } from '../../src/lib/jwt';

/** A standing snapshot as UniAuth sends it, with the parts a test cares about overridden. */
export function snap(userId: string, over: Partial<UniAuthStanding> = {}): UniAuthStanding {
  return {
    userId,
    version: 1,
    readAt: Date.now(),
    status: 'ok',
    tokenVersion: 0,
    restriction: null,
    staff: { roles: [], permissions: {}, dormant: false },
    terms: {
      accepted: { cycleuni: 'v1', unibooks: 'v1' },
      current: { cycleuni: { version: 'v1', publishedAt: 1000 }, unibooks: { version: 'v1', publishedAt: 1000 } },
    },
    school: { promptedAt: null, declared: [], verifications: [] },
    ...over,
  };
}

export const LOCK = {
  kind: 'ban',
  reasonCode: 'spam',
  publicNote: 'Selling spam.',
  expiresAt: null,
  appealUrl: 'https://cycleuni.com/appeal',
} as const;

export const ADMIN_STAFF = {
  roles: [{ role: 'unibooks_admin', scopeType: 'global' as const, scopeValue: '*' }],
  permissions: {
    'unibooks.admin': { global: true, regions: [], schools: [] },
    'unibooks.staff': { global: true, regions: [], schools: [] },
  },
  dormant: false,
};
export const TW_STAFF = {
  roles: [{ role: 'unibooks_staff', scopeType: 'region' as const, scopeValue: 'TW' }],
  permissions: { 'unibooks.staff': { global: false, regions: ['TW'], schools: [] } },
  dormant: false,
};

type Impl = Record<string, (input: any) => unknown>;

/**
 * A UniAuth binding that counts every call, whatever the method. A method with no implementation is an error (a rejected
 * promise), so a test that does not expect a call notices it.
 */
export function countingAuth(impl: Impl = {}) {
  const calls: { method: string; input: unknown }[] = [];
  const AUTH = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (typeof prop !== 'string') return undefined;
        return (input: unknown) => {
          calls.push({ method: prop, input });
          const f = impl[prop];
          return f ? Promise.resolve(f(input)) : Promise.reject(new Error(`unexpected UniAuth call: ${prop}`));
        };
      },
    },
  ) as unknown as UniAuthRpc;
  return { AUTH, calls, count: (m?: string) => calls.filter((c) => !m || c.method === m).length, reset: () => (calls.length = 0) };
}

export const answer = <T>(data: T) => ({ ok: true as const, data });
export const refuse = (code = 'common.errInternal', status = 500) => ({ ok: false as const, code, status });

export const mirrorEnv = (AUTH: UniAuthRpc, over: Partial<Env> = {}): Partial<Env> => ({
  AUTH_BACKEND: 'uniauth',
  UA_STANDING: 'mirror',
  AUTH,
  ...over,
});
export const legacyEnv = (AUTH: UniAuthRpc, over: Partial<Env> = {}): Partial<Env> => ({ AUTH_BACKEND: 'uniauth', AUTH, ...over });

/** One request through the whole app. */
export async function req(
  path: string,
  token: string | null,
  e: Partial<Env>,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const ctx = createExecutionContext();
  const res = await app.request(
    `http://x${path}`,
    {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'X-Region': 'TW',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    { ...env, ...e },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

export const accessFor = (userId: string) => signToken('access', { user_id: userId }, env);

/** Deliver events to the consumer the way the queue does; returns what was acked and retried. */
export async function deliver(e: Partial<Env>, ...events: (UniAuthEvent & { eventId?: string })[]) {
  const acked: string[] = [];
  const retried: string[] = [];
  const messages = events.map((ev) => {
    const body: UniAuthEventMessage = { eventId: crypto.randomUUID(), at: Date.now(), ...ev };
    return { body, ack: () => acked.push(body.eventId), retry: () => retried.push(body.eventId) };
  });
  await handleUniAuthEvents({ queue: 'q', messages } as unknown as MessageBatch<unknown>, { ...env, ...e } as Env);
  return { acked, retried };
}

export const mirrorRow = (id: string) =>
  env.DB.prepare(
    'SELECT ua_version, ua_checked_at, ua_status, ua_restricted_until, ua_restriction, ua_staff, ua_terms, ua_token_version FROM users WHERE id = ?',
  )
    .bind(id)
    .first<Record<string, unknown>>();

/** Make a user's row look as if UniAuth confirmed `s` at `checkedAt` (default now), without going through the code under test. */
export async function seedMirror(id: string, s: UniAuthStanding, checkedAt = Date.now()) {
  await env.DB.prepare(
    `UPDATE users SET ua_version = ?2, ua_checked_at = ?3, ua_status = ?4, ua_restricted_until = ?5, ua_restriction = ?6, ua_staff = ?7,
       ua_terms = ?8, ua_token_version = ?9 WHERE id = ?1`,
  )
    .bind(
      id,
      s.version,
      checkedAt,
      s.status,
      s.restriction?.expiresAt ?? null,
      s.restriction ? JSON.stringify(s.restriction) : null,
      JSON.stringify(s.staff),
      JSON.stringify(s.terms.accepted),
      s.tokenVersion,
    )
    .run();
  const known = await env.DB.prepare("SELECT value FROM ua_state WHERE key = 'terms'").first();
  if (!known) {
    await env.DB.prepare("INSERT INTO ua_state (key, value, updated_at) VALUES ('terms', ?, ?)")
      .bind(JSON.stringify(s.terms.current), Date.now())
      .run();
  }
}

export const spyNow = (t: number) => vi.spyOn(Date, 'now').mockReturnValue(t);

/** Run `fn` with an env whose DB reports how many rows its batches changed (a duplicate must write nothing). */
export async function countWrites(fn: (e: Env) => Promise<unknown>): Promise<number> {
  let total = 0;
  const orig = env.DB;
  const wrapped = new Proxy(orig, {
    get: (t, p) => {
      if (p === 'batch') {
        return async (st: D1PreparedStatement[]) => {
          const r = await t.batch(st);
          for (const x of r) total += x.meta.changes ?? 0;
          return r;
        };
      }
      const v = (t as never)[p] as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  await fn({ ...env, DB: wrapped } as Env);
  return total;
}
