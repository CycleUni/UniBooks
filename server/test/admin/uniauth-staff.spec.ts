import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app as fullApp } from '../../src/index';
import type { Env } from '../../src/env';
import type { UniAuthPermissionScope, UniAuthRpc, UniAuthStaffScopes } from '../../src/lib/uniauth';
import { handleUniAuthEvents } from '../../src/queues/uniauthEvents';
import { _resetStaffCache, authorityFromScopes } from '../../src/services/accounts/staffAuthority';
import { createUser, seedReference } from '../accounts/helpers';
import { call, tokenFor } from '../ads/helpers';

const scope = (over: Partial<UniAuthPermissionScope> = {}): UniAuthPermissionScope => ({
  global: false,
  regions: [],
  schools: [],
  ...over,
});
const scopes = (permissions: Record<string, UniAuthPermissionScope>): { ok: true; data: UniAuthStaffScopes } => ({
  ok: true,
  data: { roles: [], permissions },
});
const NONE = scopes({});
const ADMIN = scopes({ 'unibooks.admin': scope({ global: true }), 'unibooks.staff': scope({ global: true }) });
const tw = scopes({ 'unibooks.staff': scope({ regions: ['TW'] }) });

/** A UniAuth binding that answers getStaffScopes with `answer` and nothing else of consequence. */
function fakeAuth(answer: (userId: string) => unknown) {
  const getStaffScopes = vi.fn((input: { userId: string }) => Promise.resolve(answer(input.userId)));
  const AUTH = {
    getStaffScopes,
    checkSession: vi.fn().mockResolvedValue({ ok: true, data: { status: 'ok', tokenVersion: 0, consentsOutdated: false } }),
    getSchoolStatus: vi.fn().mockResolvedValue({ ok: false, code: 'common.errNotFound', status: 404 }),
    getSchoolStatuses: vi.fn().mockResolvedValue({ ok: true, data: {} }),
  } as unknown as UniAuthRpc;
  return { getStaffScopes, env: { AUTH_BACKEND: 'uniauth', AUTH } as Partial<Env> };
}

async function viaApp(path: string, token: string, e: Partial<Env>, method = 'GET', body?: unknown): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await fullApp.request(
    `http://x${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${token}`, 'X-Region': 'TW', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    },
    { ...env, ...e },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function verifyIn(userId: string, region: string) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO region_verifications (user_id, region_code, is_manual_verification, verified_at, is_active, created_at) VALUES (?, ?, 1, ?, 1, ?)',
  )
    .bind(userId, region, now, now)
    .run();
}

beforeEach(async () => {
  _resetStaffCache();
  await seedReference();
});

describe('authorityFromScopes', () => {
  it('maps unibooks.admin to admin, unibooks.staff regions to a managed-region list, global staff to every region', () => {
    expect(authorityFromScopes(ADMIN.data)).toEqual({ role: 'admin', isStaff: true, isAdmin: true, managedRegions: null });
    expect(authorityFromScopes(tw.data)).toEqual({ role: 'staff', isStaff: true, isAdmin: false, managedRegions: ['TW'] });
    expect(authorityFromScopes(scopes({ 'unibooks.staff': scope({ regions: ['tw', 'HK', 'TW'] }) }).data).managedRegions).toEqual([
      'HK',
      'TW',
    ]);
    expect(authorityFromScopes(scopes({ 'unibooks.staff': scope({ global: true }) }).data).managedRegions).toBeNull();
  });

  it('grants nothing for no roles, an empty region list, a non-global admin or a foreign permission', () => {
    for (const d of [
      NONE.data,
      scopes({ 'unibooks.staff': scope() }).data,
      scopes({ 'unibooks.admin': scope({ regions: ['TW'] }) }).data,
      scopes({ 'unicou.admin': scope({ global: true }) }).data,
      undefined,
    ]) {
      expect(authorityFromScopes(d)).toMatchObject({ role: 'user', isStaff: false, isAdmin: false });
    }
  });
});

describe('staff authority from UniAuth (AUTH_BACKEND=uniauth)', () => {
  it('admin: a UniAuth admin with role "user" locally gets the admin API and /auth/me says admin', async () => {
    const id = await createUser('ua-admin@example.com');
    const token = await tokenFor(id);
    const f = fakeAuth(() => ADMIN);
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(200);
    expect((await call('/api/v1/admin/regions', { token, env: f.env })).status).toBe(200); // admin-only route
    const me = (await (await viaApp('/api/v1/auth/me', token, f.env)).json()) as { role: string; managed_regions: string[] };
    expect(me.role).toBe('admin');
    expect(f.getStaffScopes).toHaveBeenCalledWith({ userId: id });
  });

  it('the local role grants nothing: a local admin whom UniAuth knows no roles for is a normal user', async () => {
    const id = await createUser('local-admin@example.com', { role: 'admin' });
    await env.DB.prepare('INSERT INTO staff_managed_regions (user_id, region_code) VALUES (?, ?)').bind(id, 'TW').run();
    const token = await tokenFor(id);
    const f = fakeAuth(() => NONE);
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(403);
    const me = (await (await viaApp('/api/v1/auth/me', token, f.env)).json()) as { role: string; managed_regions: string[] };
    expect(me).toMatchObject({ role: 'user', managed_regions: [] });
  });

  it('region staff: sees only their regions, no admin-only routes, and /auth/me carries the regions', async () => {
    const id = await createUser('ua-tw@example.com');
    const token = await tokenFor(id);
    const inTw = await createUser('in-tw@example.com');
    const inHk = await createUser('in-hk@example.com');
    await verifyIn(inTw, 'TW');
    await verifyIn(inHk, 'HK');
    const f = fakeAuth(() => tw);
    expect((await call(`/api/v1/admin/users/${inTw}`, { token, env: f.env })).status).toBe(200);
    expect((await call(`/api/v1/admin/users/${inHk}`, { token, env: f.env })).status).toBe(404);
    expect((await call('/api/v1/admin/regions', { token, env: f.env })).status).toBe(403);
    const me = (await (await viaApp('/api/v1/auth/me', token, f.env)).json()) as { role: string; managed_regions: string[] };
    expect(me).toMatchObject({ role: 'staff', managed_regions: ['TW'] });
    // Their own staff_managed_regions rows (none here) are not consulted: a row for HK changes nothing.
    await env.DB.prepare('INSERT INTO staff_managed_regions (user_id, region_code) VALUES (?, ?)').bind(id, 'HK').run();
    expect((await call(`/api/v1/admin/users/${inHk}`, { token, env: f.env })).status).toBe(404);
  });

  it('other people in the admin views show UniAuth roles, not the local column', async () => {
    const root = await createUser('ua-root@example.com');
    const target = await createUser('ua-target@example.com', { role: 'admin' }); // stale local admin
    const staffer = await createUser('ua-staffer@example.com');
    const token = await tokenFor(root);
    const f = fakeAuth((uid) => (uid === root ? ADMIN : uid === staffer ? tw : NONE));
    const t = (await (await call(`/api/v1/admin/users/${target}`, { token, env: f.env })).json()) as {
      role: string;
      managed_regions: unknown;
    };
    expect(t).toMatchObject({ role: 'user', managed_regions: [] });
    const s = (await (await call(`/api/v1/admin/users/${staffer}`, { token, env: f.env })).json()) as {
      role: string;
      managed_regions: unknown;
    };
    expect(s).toMatchObject({ role: 'staff', managed_regions: ['TW'] });
  });

  it('a staff account cannot be switched off from here, and neither can one UniAuth cannot answer for', async () => {
    const root = await createUser('ua-root2@example.com');
    const staffer = await createUser('ua-staffer2@example.com');
    const plain = await createUser('ua-plain@example.com');
    const token = await tokenFor(root);
    const f = fakeAuth((uid) =>
      uid === root ? ADMIN : uid === staffer ? tw : uid === plain ? NONE : { ok: false, code: 'x', status: 500 },
    );
    const off = (id: string) => call(`/api/v1/admin/users/${id}`, { token, method: 'PATCH', body: { is_active: false }, env: f.env });
    expect((await off(staffer)).status).toBe(400);
    expect((await off(plain)).status).toBe(200);
  });

  it('UniAuth down: staff powers are denied (RPC refusal and thrown error alike) while normal functions keep working', async () => {
    const id = await createUser('ua-down@example.com', { role: 'admin' });
    const token = await tokenFor(id);
    for (const broken of [
      fakeAuth(() => ({ ok: false, code: 'common.errInternal', status: 500 })),
      (() => {
        const f = fakeAuth(() => NONE);
        f.getStaffScopes.mockRejectedValue(new Error('binding down'));
        return f;
      })(),
    ]) {
      _resetStaffCache();
      expect((await call('/api/v1/admin/users', { token, env: broken.env })).status).toBe(403);
      const me = await viaApp('/api/v1/auth/me', token, broken.env);
      expect(me.status).toBe(200);
      expect(((await me.json()) as { role: string }).role).toBe('user');
    }
  });

  it('an outage after a grant was cached does not extend it past the 60 s TTL', async () => {
    const id = await createUser('ua-ttl@example.com');
    const token = await tokenFor(id);
    const f = fakeAuth(() => ADMIN);
    const now = vi.spyOn(Date, 'now');
    const t0 = Date.now();
    now.mockReturnValue(t0);
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(200);
    f.getStaffScopes.mockRejectedValue(new Error('down'));
    now.mockReturnValue(t0 + 59_000);
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(200); // still within the TTL
    now.mockReturnValue(t0 + 61_000);
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(403);
    now.mockRestore();
  });

  it('caches only a grant: one RPC for repeated admin requests, a denial is asked again and a new grant works at once', async () => {
    const admin = await createUser('ua-cache-a@example.com');
    const plain = await createUser('ua-cache-b@example.com');
    const adminToken = await tokenFor(admin);
    const plainToken = await tokenFor(plain);
    let grant = false;
    const f = fakeAuth((uid) => (uid === admin || grant ? ADMIN : NONE));
    for (let i = 0; i < 3; i++) expect((await call('/api/v1/admin/regions', { token: adminToken, env: f.env })).status).toBe(200);
    expect(f.getStaffScopes.mock.calls.filter(([a]) => a.userId === admin)).toHaveLength(1);
    expect((await call('/api/v1/admin/users', { token: plainToken, env: f.env })).status).toBe(403);
    expect((await call('/api/v1/admin/users', { token: plainToken, env: f.env })).status).toBe(403);
    expect(f.getStaffScopes.mock.calls.filter(([a]) => a.userId === plain)).toHaveLength(2);
    grant = true;
    expect((await call('/api/v1/admin/users', { token: plainToken, env: f.env })).status).toBe(200);
  });

  it('staff.changed drops the cached grant, so a revocation applies on the next request (not after the TTL)', async () => {
    const id = await createUser('ua-event@example.com');
    const token = await tokenFor(id);
    let answer: unknown = ADMIN;
    const f = fakeAuth(() => answer);
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(200);
    answer = NONE;
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(200); // cached: still within the TTL
    const acked: string[] = [];
    const msg = {
      body: { eventId: 'e-staff-1', at: Date.now(), type: 'staff.changed', userId: id, product: 'unibooks' },
      ack: () => acked.push('a'),
      retry: () => acked.push('r'),
    };
    await handleUniAuthEvents({ queue: 'q', messages: [msg] } as unknown as MessageBatch<unknown>, { ...env, ...f.env } as Env);
    expect(acked).toEqual(['a']);
    expect((await call('/api/v1/admin/users', { token, env: f.env })).status).toBe(403);
  });

  it('role-edit endpoints are refused with 409 admin.errRolesAtUniauth; the managers list is empty with the pointer', async () => {
    const root = await createUser('ua-root3@example.com');
    const other = await createUser('ua-other@example.com');
    const token = await tokenFor(root);
    const f = fakeAuth(() => ADMIN);
    const res = await call(`/api/v1/admin/managers/${other}`, {
      token,
      method: 'PATCH',
      body: { role: 'staff', managed_regions: ['TW'] },
      env: f.env,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: 'admin.errRolesAtUniauth', admin_url: 'https://cycleuni.com/account/admin' } });
    expect(await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(other).first()).toEqual({ role: 'user' });
    const list = (await (await call('/api/v1/admin/users?role=managers', { token, env: f.env })).json()) as Record<string, unknown>;
    expect(list).toMatchObject({ count: 0, results: [], managed_by: 'uniauth', admin_url: 'https://cycleuni.com/account/admin' });
  });

  it('student-ID review notice points at the admin app', async () => {
    const root = await createUser('ua-root4@example.com');
    const token = await tokenFor(root);
    const f = fakeAuth(() => ADMIN);
    const body = (await (await call('/api/v1/admin/student-id-verifications', { token, env: f.env })).json()) as { review_url: string };
    expect(body.review_url).toBe('https://cycleuni.com/account/admin');
  });
});

describe('local mode is untouched', () => {
  it('never calls AUTH: the users.role column and staff_managed_regions decide, and role edits still work', async () => {
    const f = fakeAuth(() => ADMIN);
    const admin = await createUser('loc-admin@example.com', { role: 'admin' });
    const plain = await createUser('loc-plain@example.com');
    const target = await createUser('loc-target@example.com');
    const e = { AUTH_BACKEND: 'local', AUTH: f.env.AUTH } as Partial<Env>;
    expect((await call('/api/v1/admin/users', { token: await tokenFor(admin), env: e })).status).toBe(200);
    expect((await call('/api/v1/admin/users', { token: await tokenFor(plain), env: e })).status).toBe(403);
    const edit = await call(`/api/v1/admin/managers/${target}`, {
      token: await tokenFor(admin),
      method: 'PATCH',
      body: { role: 'staff', managed_regions: ['TW'] },
      env: e,
    });
    expect(edit.status).toBe(200);
    expect(await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(target).first()).toEqual({ role: 'staff' });
    const me = (await (await viaApp('/api/v1/auth/me', await tokenFor(target), e)).json()) as { role: string; managed_regions: string[] };
    expect(me).toMatchObject({ role: 'staff', managed_regions: ['TW'] });
    expect(f.getStaffScopes).not.toHaveBeenCalled();
  });
});
