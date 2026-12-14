import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/index';
import type { UniAuthRpc, UniAuthUser } from '../../src/lib/uniauth';
import { webauthnVerifier } from '../../src/services/accounts/passkeys';
import { createUser, seedReference, sessionOf } from './helpers';

const au = (over: Partial<UniAuthUser> = {}): UniAuthUser => ({
  id: 'ua-books-1',
  email: 'books1@example.com',
  emailVerified: true,
  username: null,
  displayName: 'Books One',
  givenName: 'Books',
  familyName: 'One',
  avatarUrl: null,
  locale: 'en',
  tokenVersion: 0,
  profileVersion: 1,
  hasPassword: true,
  passkeyRequired: false,
  ...over,
});

function fake(result: unknown) {
  const sent: { method: string; input: unknown }[] = [];
  const answer = (method: string) => (input: unknown) => {
    sent.push({ method, input });
    return Promise.resolve(result);
  };
  const AUTH = {
    signInWithPassword: answer('signInWithPassword'),
    signInWithIdToken: answer('signInWithIdToken'),
  } as unknown as UniAuthRpc;
  return { sent, env: { ...env, AUTH_BACKEND: 'uniauth', AUTH } };
}

async function post(path: string, body: unknown, e: typeof env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.request(
    `http://x${path}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    e,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
const creds = { email: 'books1@example.com', password: 'whatever-pw', cf_turnstile_response: 'tok' };

describe('AUTH_BACKEND=uniauth', () => {
  it('password: UniAuth verifies (token forwarded), a row with the same id is made, a session starts', async () => {
    await seedReference();
    const f = fake({ ok: true, data: { user: au() } });
    const res = await post('/api/v1/auth/login', creds, f.env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ code: 'auth.loginSuccess', user_id: 'ua-books-1' });
    expect(f.sent[0]).toMatchObject({ method: 'signInWithPassword', input: { email: 'books1@example.com', turnstileToken: 'tok' } });
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-ub_at='))).toBe(true);
    const row = await env.DB.prepare("SELECT name, role, password_hash FROM users WHERE id = 'ua-books-1'").first();
    expect(row).toEqual({ name: 'Books One', role: 'user', password_hash: null });
  });

  it('refusals from UniAuth pass through with their status', async () => {
    const f = fake({ ok: false, code: 'auth.errInvalidCredentials', status: 401 });
    const res = await post('/api/v1/auth/login', creds, f.env);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'auth.errInvalidCredentials' } });
  });

  it('a ban kept in UniBooks still blocks a sign-in UniAuth accepted', async () => {
    const id = await createUser('banned@example.com');
    await env.DB.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').bind(id).run();
    const f = fake({ ok: true, data: { user: au({ id, email: 'banned@example.com' }) } });
    expect((await post('/api/v1/auth/login', { ...creds, email: 'banned@example.com' }, f.env)).status).toBe(403);
  });

  it('an account with the same e-mail but another id is a conflict, not a merge', async () => {
    await createUser('twin@example.com');
    const f = fake({ ok: true, data: { user: au({ id: 'ua-twin', email: 'twin@example.com' }) } });
    const res = await post('/api/v1/auth/login', { ...creds, email: 'twin@example.com' }, f.env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: 'auth.errAccountMergePending' } });
  });

  it('Google: forwards the credential and signs in', async () => {
    const f = fake({ ok: true, data: { user: au({ id: 'ua-books-g', email: 'g@example.com' }) } });
    const res = await post('/api/v1/auth/google', { credential: 'id-token', nonce: 'n' }, f.env);
    expect(res.status).toBe(200);
    expect(f.sent[0]).toMatchObject({ method: 'signInWithIdToken', input: { provider: 'google', credential: 'id-token', nonce: 'n' } });
  });

  it('default stays local: the binding is not called', async () => {
    const f = fake({ ok: true, data: { user: au() } });
    const res = await post('/api/v1/auth/login', creds, { ...f.env, AUTH_BACKEND: 'local' });
    expect(f.sent).toHaveLength(0);
    expect(res.status).toBe(401);
  });

  it('terms: a sign-in lists what is missing; the app reads and accepts them through /auth/terms', async () => {
    const getTerms = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        documents: [
          { document: 'cycleuni', version: 'v1' },
          { document: 'unibooks', version: 'v1' },
        ],
      },
    });
    const acceptConsents = vi.fn().mockResolvedValue({ ok: true, data: { missing: [] } });
    const checkSession = vi.fn().mockResolvedValue({ ok: true, data: { status: 'ok', tokenVersion: 0, consentsOutdated: true } });
    const f = fake({
      ok: true,
      data: { user: au({ id: 'ua-terms', email: 'terms@example.com' }), consentsRequired: ['cycleuni', 'unibooks'] },
    });
    const e = { ...f.env, AUTH: { ...f.env.AUTH, getTerms, acceptConsents, checkSession } as unknown as UniAuthRpc };
    const res = await post('/api/v1/auth/login', { ...creds, email: 'terms@example.com' }, e);
    expect(await res.json()).toEqual({ code: 'auth.loginSuccess', user_id: 'ua-terms', terms_required: ['cycleuni', 'unibooks'] });
    const { access } = sessionOf(res);

    const ctx = createExecutionContext();
    const auth = { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' };
    const read = await app.request('http://x/api/v1/auth/terms', { headers: auth }, e, ctx);
    expect(await read.json()).toMatchObject({
      outdated: true,
      documents: [
        { document: 'cycleuni', version: 'v1' },
        { document: 'unibooks', version: 'v1' },
      ],
    });
    const documents = [
      { document: 'cycleuni', version: 'v1' },
      { document: 'unibooks', version: 'v1' },
    ];
    const accept = await app.request(
      'http://x/api/v1/auth/terms',
      { method: 'POST', headers: auth, body: JSON.stringify({ documents }) },
      e,
      ctx,
    );
    expect(accept.status).toBe(200);
    expect(acceptConsents).toHaveBeenCalledWith({ userId: 'ua-terms', documents });
    await waitOnExecutionContext(ctx);
    const local = await app.request(
      'http://x/api/v1/auth/terms',
      { headers: auth },
      { ...env, AUTH_BACKEND: 'local' },
      createExecutionContext(),
    );
    expect(local.status).toBe(404);
  });
});

async function send(path: string, init: RequestInit, e: typeof env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.request(`http://x${path}`, init, e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** A UniAuth stand-in that signs `user` in and answers checkSession / rebind as given. */
function signedInEnv(user: UniAuthUser, rpc: Partial<Record<keyof UniAuthRpc, unknown>> = {}) {
  const ok = { ok: true, data: { user } };
  const AUTH = {
    signInWithPassword: vi.fn().mockResolvedValue(ok),
    signInWithIdToken: vi.fn().mockResolvedValue(ok),
    checkSession: vi.fn().mockResolvedValue({ ok: true, data: { status: 'ok', tokenVersion: user.tokenVersion, consentsOutdated: false } }),
    ...rpc,
  } as unknown as UniAuthRpc;
  return { ...env, AUTH_BACKEND: 'uniauth', AUTH, ACCOUNT_CENTER_URL: 'https://account.example.com/' };
}

async function signIn(e: typeof env, email: string) {
  const res = await post('/api/v1/auth/login', { ...creds, email }, e);
  expect(res.status).toBe(200);
  return sessionOf(res);
}

const json = (access: string, method: string, body?: unknown): RequestInit => ({
  method,
  headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe('AUTH_BACKEND=uniauth: the account itself lives in the account centre', () => {
  it.each([
    ['/api/v1/auth/register', { email: 'new@example.com', password: 'Str0ng-Pass-Phrase!' }],
    ['/api/v1/auth/register/resend', { email: 'new@example.com' }],
    ['/api/v1/auth/verify-registration', { token: 'x' }],
    ['/api/v1/auth/password/reset/request', { email: 'books1@example.com' }],
    ['/api/v1/auth/password/reset/confirm', { token: 'x', password: 'Str0ng-Pass-Phrase!' }],
    ['/api/v1/auth/email/change/confirm', { token: 'x' }],
    ['/api/v1/auth/passkeys/login/options', {}],
    ['/api/v1/auth/passkeys/login/verify', {}],
  ])('%s is refused with 409 auth.errManagedByAccountCenter', async (path, body) => {
    const res = await post(path, body, signedInEnv(au()));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: 'auth.errManagedByAccountCenter' } });
  });

  it('signed in: password change and removal, e-mail change cancel and account deletion are refused', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-own-1', email: 'own1@example.com' }));
    const { access } = await signIn(e, 'own1@example.com');
    for (const [path, method, body] of [
      ['/api/v1/auth/password', 'POST', { current_password: 'x', new_password: 'Str0ng-Pass-Phrase!' }],
      ['/api/v1/auth/password/remove', 'POST', {}],
      ['/api/v1/auth/email/change/cancel', 'POST', {}],
      ['/api/v1/auth/me', 'DELETE', undefined],
    ] as const) {
      const res = await send(path, json(access, method, body), e);
      expect([path, res.status]).toEqual([path, 409]);
    }
  });

  it('PATCH /me: a new name or e-mail is refused; the same name and the other fields still save', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-own-2', email: 'own2@example.com', givenName: 'Books', familyName: 'One' }));
    const { access } = await signIn(e, 'own2@example.com');
    const me = (await (await send('/api/v1/auth/me', json(access, 'GET'), e)).json()) as Record<string, unknown>;

    const rename = await send('/api/v1/auth/me', json(access, 'PATCH', { first_name: 'Someone' }), e);
    expect(rename.status).toBe(409);
    const move = await send('/api/v1/auth/me', json(access, 'PATCH', { email: 'other@example.com', current_password: 'x' }), e);
    expect(move.status).toBe(409);

    const same = await send(
      '/api/v1/auth/me',
      json(access, 'PATCH', { first_name: me.first_name, last_name: me.last_name, email: 'OWN2@example.com', show_avatar: false }),
      e,
    );
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ show_avatar: false });
  });

  it('local accounts are untouched by the guard', async () => {
    const res = await post('/api/v1/auth/password/reset/request', { email: 'nobody@example.com' }, { ...env, AUTH_BACKEND: 'local' });
    expect(res.status).not.toBe(409);
  });

  it('GET /auth/config names the account centre only with UniAuth', async () => {
    const shared = await (await send('/api/v1/auth/config', {}, signedInEnv(au()))).json();
    expect(shared).toMatchObject({
      account_managed: true,
      account_center_url: 'https://account.example.com/',
      register_url: 'https://account.example.com/register',
      password_reset_url: 'https://account.example.com/forgot-password',
    });
    const local = await (
      await send('/api/v1/auth/config', {}, { ...env, AUTH_BACKEND: 'local', ACCOUNT_CENTER_URL: 'https://account.example.com/' })
    ).json();
    expect(local).toMatchObject({ account_managed: false, account_center_url: '', register_url: '', password_reset_url: '' });
  });

  it('GET /auth/config names only an https account centre', async () => {
    for (const ACCOUNT_CENTER_URL of ['javascript:alert(1)//', 'http://account.example.com/']) {
      const res = await send('/api/v1/auth/config', {}, { ...signedInEnv(au()), ACCOUNT_CENTER_URL });
      expect(await res.json()).toMatchObject({ account_managed: true, account_center_url: '', register_url: '', password_reset_url: '' });
    }
  });
});

describe('AUTH_BACKEND=uniauth: a refresh asks UniAuth whether the session still stands', () => {
  const refresh = (e: typeof env, token: string) => post('/api/v1/auth/refresh', { refresh: token }, e);

  it('a standing account at the same token version refreshes', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-1', email: 'rf1@example.com', tokenVersion: 3 }));
    const s = await signIn(e, 'rf1@example.com');
    const res = await refresh(e, s.refresh);
    expect(res.status).toBe(200);
    expect(e.AUTH!.checkSession).toHaveBeenCalledWith({ userId: 'ua-rf-1' });
  });

  it('signed out everywhere at UniAuth (a newer token version): 401 auth.errTokenRevoked, and the chain is gone', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-2', email: 'rf2@example.com', tokenVersion: 3 }));
    const s = await signIn(e, 'rf2@example.com');
    const later = {
      ...e,
      AUTH: {
        ...e.AUTH,
        checkSession: vi.fn().mockResolvedValue({ ok: true, data: { status: 'ok', tokenVersion: 4, consentsOutdated: false } }),
      } as unknown as UniAuthRpc,
    };
    const res = await refresh(later, s.refresh);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'auth.errTokenRevoked' } });
    expect((await refresh(e, s.refresh)).status).toBe(401);
  });

  it.each([
    ['locked', 403, 'auth.errAccountDisabled'],
    ['deleted', 401, 'auth.errTokenRevoked'],
    ['not_found', 401, 'auth.errTokenRevoked'],
  ])('status %s: %i %s', async (status, http, code) => {
    await seedReference();
    const email = `rf-${status}@example.com`;
    const e = signedInEnv(au({ id: `ua-rf-${status}`, email }));
    const s = await signIn(e, email);
    const gone = {
      ...e,
      AUTH: {
        ...e.AUTH,
        checkSession: vi.fn().mockResolvedValue({ ok: true, data: { status, tokenVersion: 0, consentsOutdated: false } }),
      } as unknown as UniAuthRpc,
    };
    const res = await refresh(gone, s.refresh);
    expect(res.status).toBe(http);
    expect(await res.json()).toEqual({ error: { code } });
  });

  it('the token version rides through rotations: a bump after one refresh still ends the chain', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-5', email: 'rf5@example.com', tokenVersion: 2 }));
    const s = await signIn(e, 'rf5@example.com');
    const once = await refresh(e, s.refresh);
    expect(once.status).toBe(200);
    const bumped = {
      ...e,
      AUTH: {
        ...e.AUTH,
        checkSession: vi.fn().mockResolvedValue({ ok: true, data: { status: 'ok', tokenVersion: 3, consentsOutdated: false } }),
      } as unknown as UniAuthRpc,
    };
    expect((await refresh(bumped, sessionOf(once).refresh)).status).toBe(401);
  });

  it('a standing account brings its new name and e-mail from the account centre', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-6', email: 'rf6@example.com', displayName: 'Old Name' }));
    const s = await signIn(e, 'rf6@example.com');
    const renamed = au({ id: 'ua-rf-6', email: 'rf6-new@example.com', displayName: 'New Name' });
    const later = {
      ...e,
      AUTH: {
        ...e.AUTH,
        checkSession: vi
          .fn()
          .mockResolvedValue({ ok: true, data: { status: 'ok', tokenVersion: 0, consentsOutdated: false, user: renamed } }),
      } as unknown as UniAuthRpc,
    };
    expect((await refresh(later, s.refresh)).status).toBe(200);
    const row = await env.DB.prepare("SELECT name, email FROM users WHERE id = 'ua-rf-6'").first();
    expect(row).toEqual({ name: 'New Name', email: 'rf6-new@example.com' });
  });

  it('a mirror that cannot be updated does not block the refresh', async () => {
    await seedReference();
    await createUser('taken-rf7@example.com');
    const e = signedInEnv(au({ id: 'ua-rf-7', email: 'rf7@example.com' }));
    const s = await signIn(e, 'rf7@example.com');
    const clash = {
      ...e,
      AUTH: {
        ...e.AUTH,
        checkSession: vi.fn().mockResolvedValue({
          ok: true,
          data: { status: 'ok', tokenVersion: 0, consentsOutdated: false, user: au({ id: 'ua-rf-7', email: 'taken-rf7@example.com' }) },
        }),
      } as unknown as UniAuthRpc,
    };
    expect((await refresh(clash, s.refresh)).status).toBe(200);
  });

  it("a sign-in finished with UniBooks' passkey second step is checked like any other", async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-8', email: 'rf8@example.com', tokenVersion: 5 }));
    await signIn(e, 'rf8@example.com');
    await env.DB.prepare("UPDATE users SET passkey_2fa = 1 WHERE id = 'ua-rf-8'").run();
    await env.DB.prepare(
      `INSERT INTO passkeys (id, user_id, public_key, counter, device_type, backed_up, name, created_at)
       VALUES ('cred-rf8', 'ua-rf-8', 'pubkey', 0, 'singleDevice', 0, 'Key', datetime('now'))`,
    ).run();
    const pending = (await (await post('/api/v1/auth/login', { ...creds, email: 'rf8@example.com' }, e)).json()) as {
      challenge_id: string;
    };
    const original = webauthnVerifier.verifyAuthenticationResponse;
    webauthnVerifier.verifyAuthenticationResponse = async () =>
      ({
        verified: true,
        authenticationInfo: { newCounter: 1, credentialDeviceType: 'singleDevice', credentialBackedUp: false },
      }) as Awaited<ReturnType<typeof original>>;
    try {
      const done = await post('/api/v1/auth/passkeys/2fa/verify', { challenge_id: pending.challenge_id, response: { id: 'cred-rf8' } }, e);
      expect(done.status).toBe(200);
      const bumped = {
        ...e,
        AUTH: {
          ...e.AUTH,
          checkSession: vi.fn().mockResolvedValue({ ok: true, data: { status: 'ok', tokenVersion: 6, consentsOutdated: false } }),
        } as unknown as UniAuthRpc,
      };
      expect((await refresh(bumped, sessionOf(done).refresh)).status).toBe(401);
    } finally {
      webauthnVerifier.verifyAuthenticationResponse = original;
    }
  });

  it('UniAuth refusing the call: the refresh still goes through', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-9', email: 'rf9@example.com' }));
    const s = await signIn(e, 'rf9@example.com');
    const refusing = {
      ...e,
      AUTH: {
        ...e.AUTH,
        checkSession: vi.fn().mockResolvedValue({ ok: false, code: 'common.errInternal', status: 500 }),
      } as unknown as UniAuthRpc,
    };
    expect((await refresh(refusing, s.refresh)).status).toBe(200);
  });

  it('UniAuth unreachable: the refresh still goes through', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-3', email: 'rf3@example.com' }));
    const s = await signIn(e, 'rf3@example.com');
    const down = {
      ...e,
      AUTH: { ...e.AUTH, checkSession: vi.fn().mockRejectedValue(new Error('unreachable')) } as unknown as UniAuthRpc,
    };
    expect((await refresh(down, s.refresh)).status).toBe(200);
  });

  describe('an outage is carried for STANDING_GRACE_SECONDS after the last successful check, no longer', () => {
    const HOUR = 60 * 60 * 1000;
    afterEach(() => vi.useRealTimers());
    const down = (e: typeof env) => ({
      ...e,
      AUTH: { ...e.AUTH, checkSession: vi.fn().mockRejectedValue(new Error('unreachable')) } as unknown as UniAuthRpc,
    });
    const at = (t: number) => vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(t);

    it('within the grace the refresh goes on; beyond it, 401 auth.errTokenRevoked and the chain is gone', async () => {
      await seedReference();
      const t0 = Date.now();
      const e = signedInEnv(au({ id: 'ua-rf-g1', email: 'rfg1@example.com' }));
      at(t0);
      const s = await signIn(e, 'rfg1@example.com');
      at(t0 + 5 * HOUR);
      const within = await refresh(down(e), s.refresh);
      expect(within.status).toBe(200);
      at(t0 + 7 * HOUR);
      const beyond = await refresh(down(e), sessionOf(within).refresh);
      expect(beyond.status).toBe(401);
      expect(await beyond.json()).toEqual({ error: { code: 'auth.errTokenRevoked' } });
      expect((await refresh(e, sessionOf(within).refresh)).status).toBe(401);
    });

    it('a successful check resets the clock', async () => {
      await seedReference();
      const t0 = Date.now();
      const e = signedInEnv(au({ id: 'ua-rf-g2', email: 'rfg2@example.com' }));
      at(t0);
      const s = await signIn(e, 'rfg2@example.com');
      at(t0 + 5 * HOUR);
      const checked = await refresh(e, s.refresh);
      expect(checked.status).toBe(200);
      at(t0 + 10 * HOUR);
      expect((await refresh(down(e), sessionOf(checked).refresh)).status).toBe(200);
    });
  });

  it('local accounts do not call UniAuth on refresh', async () => {
    await seedReference();
    const e = signedInEnv(au({ id: 'ua-rf-4', email: 'rf4@example.com' }));
    const s = await signIn(e, 'rf4@example.com');
    expect((await refresh({ ...e, AUTH_BACKEND: 'local' }, s.refresh)).status).toBe(200);
    expect(e.AUTH!.checkSession).not.toHaveBeenCalled();
  });
});

describe('AUTH_BACKEND=uniauth: Google account mismatch', () => {
  it('POST /auth/google/rebind proves the password at UniAuth and signs in', async () => {
    await seedReference();
    const rebind = vi.fn().mockResolvedValue({ ok: true, data: { user: au({ id: 'ua-rb-1', email: 'rb1@example.com' }) } });
    const e = signedInEnv(au(), { rebind });
    const res = await post('/api/v1/auth/google/rebind', { rebind_token: 'rt-1', password: 'pw' }, e);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code: 'auth.loginSuccess', user_id: 'ua-rb-1' });
    expect(rebind).toHaveBeenCalledWith({ rebindToken: 'rt-1', proof: { type: 'password', password: 'pw' }, clientIp: undefined });
    expect(sessionOf(res).access).not.toBe('');
  });

  it('a refused rebind passes through; bad input is a 400; local accounts have no such route', async () => {
    const rebind = vi.fn().mockResolvedValue({ ok: false, code: 'auth.errRebindTokenInvalid', status: 400 });
    const e = signedInEnv(au(), { rebind });
    const refused = await post('/api/v1/auth/google/rebind', { rebind_token: 'rt-x', password: 'pw' }, e);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: { code: 'auth.errRebindTokenInvalid' } });
    expect((await post('/api/v1/auth/google/rebind', { rebind_token: 'rt-x' }, e)).status).toBe(400);
    expect(
      (await post('/api/v1/auth/google/rebind', { rebind_token: 'rt-x', password: 'pw' }, { ...e, AUTH_BACKEND: 'local' })).status,
    ).toBe(404);
  });
});
