import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../../src/index';
import { signToken } from '../../src/lib/jwt';
import type { UniAuthRpc, UniAuthUser } from '../../src/lib/uniauth';
import { _resetTermsCache } from '../../src/middleware/auth';
import { createUser, login, seedReference, sessionOf } from './helpers';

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
    register: answer('register'),
    requestPasswordReset: answer('requestPasswordReset'),
    changePassword: answer('changePassword'),
    passkeyLoginOptions: answer('passkeyLoginOptions'),
    signInWithPasskey: answer('signInWithPasskey'),
    listPasskeys: answer('listPasskeys'),
    passkeyRegistrationOptions: answer('passkeyRegistrationOptions'),
    verifyPasskeyRegistration: answer('verifyPasskeyRegistration'),
    renamePasskey: answer('renamePasskey'),
    deletePasskey: answer('deletePasskey'),
  } as unknown as UniAuthRpc;
  return { sent, env: { ...env, AUTH_BACKEND: 'uniauth', AUTH } };
}

async function post(path: string, body: unknown, e: typeof env, headers: Record<string, string> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.request(
    `http://x${path}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) },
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

  it('an account switched off in UniBooks still blocks a sign-in UniAuth accepted', async () => {
    const id = await createUser('banned@example.com');
    await env.DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    const f = fake({ ok: true, data: { user: au({ id, email: 'banned@example.com' }) } });
    expect((await post('/api/v1/auth/login', { ...creds, email: 'banned@example.com' }, f.env)).status).toBe(403);
  });

  it('an account with the same e-mail but another id is a conflict, not a merge', async () => {
    await createUser('twin@example.com');
    const f = fake({ ok: true, data: { user: au({ id: 'ua-twin', email: 'twin@example.com' }) } });
    expect((await post('/api/v1/auth/login', { ...creds, email: 'twin@example.com' }, f.env)).status).toBe(409);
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

  describe('terms gate (consents outdated at UniAuth)', () => {
    async function setup(id: string, checkSession: ReturnType<typeof vi.fn>) {
      _resetTermsCache();
      const acceptConsents = vi.fn().mockResolvedValue({ ok: true, data: { missing: [] } });
      const getTerms = vi.fn().mockResolvedValue({ ok: true, data: { documents: [{ document: 'unibooks', version: 'v2' }] } });
      const f = fake({ ok: true, data: { user: au({ id, email: `${id}@example.com` }) } });
      const e = { ...f.env, AUTH: { ...f.env.AUTH, getTerms, acceptConsents, checkSession } as unknown as UniAuthRpc };
      const login = await post('/api/v1/auth/login', { ...creds, email: `${id}@example.com` }, e);
      const { access } = sessionOf(login);
      const headers = { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' };
      const call = async (path: string, method = 'GET', body?: unknown, over: typeof env = e as typeof env) => {
        const ctx = createExecutionContext();
        const res = await app.request(
          `http://x/api/v1${path}`,
          { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
          over,
          ctx,
        );
        await waitOnExecutionContext(ctx);
        return res;
      };
      return { e, call, acceptConsents, checkSession };
    }
    const check = (consentsOutdated: boolean) => ({ ok: true, data: { status: 'ok', tokenVersion: 0, consentsOutdated } });

    it('blocks a normal authenticated route with 403, but not the allow-list; accepting unblocks at once', async () => {
      const checkSession = vi.fn().mockResolvedValue(check(true));
      const t = await setup('ua-gate-1', checkSession);
      const blocked = await t.call('/auth/me/notifications');
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toEqual({ error: { code: 'auth.errTermsRequired' } });
      expect((await t.call('/auth/me', 'PATCH', { name: 'x' })).status).toBe(403);
      expect((await t.call('/auth/me')).status).toBe(200);
      expect((await t.call('/auth/terms')).status).toBe(200);
      expect((await t.call('/auth/config')).status).toBe(200);
      expect((await t.call('/auth/logout', 'POST', {})).status).toBe(200);
      // Outdated is never cached: once UniAuth says accepted, the next request passes.
      const documents = [{ document: 'unibooks', version: 'v2' }];
      checkSession.mockResolvedValue(check(false));
      const accept = await t.call('/auth/terms', 'POST', { documents });
      expect(accept.status).toBe(200);
      expect((await t.call('/auth/me/notifications')).status).toBe(200);
    });

    it('remembers "accepted" briefly: one RPC for repeated requests', async () => {
      const checkSession = vi.fn().mockResolvedValue(check(false));
      const t = await setup('ua-gate-2', checkSession);
      for (let i = 0; i < 3; i++) expect((await t.call('/auth/me/notifications')).status).toBe(200);
      expect(checkSession).toHaveBeenCalledTimes(1);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
      try {
        expect((await t.call('/auth/me/notifications')).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
      expect(checkSession).toHaveBeenCalledTimes(2);
    });

    it('a UniAuth failure fails open and is not cached', async () => {
      const checkSession = vi.fn().mockResolvedValue({ ok: false, code: 'auth.errUnavailable', status: 503 });
      const t = await setup('ua-gate-3', checkSession);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect((await t.call('/auth/me/notifications')).status).toBe(200);
      checkSession.mockRejectedValue(new Error('rpc down'));
      expect((await t.call('/auth/me/notifications')).status).toBe(200);
      expect(checkSession).toHaveBeenCalledTimes(2);
      checkSession.mockResolvedValue(check(true));
      expect((await t.call('/auth/me/notifications')).status).toBe(403);
      warn.mockRestore();
    });

    it('local mode never asks UniAuth', async () => {
      const checkSession = vi.fn().mockResolvedValue(check(true));
      const t = await setup('ua-gate-4', checkSession);
      checkSession.mockClear();
      const local = { ...t.e, AUTH_BACKEND: 'local' } as typeof env;
      expect((await t.call('/auth/me/notifications', 'GET', undefined, local)).status).toBe(200);
      expect(checkSession).not.toHaveBeenCalled();
    });
  });

  it('register, resend and reset requests go to UniAuth; no local row is made and the local link routes are closed', async () => {
    const f = fake({ ok: true, data: { status: 'pending' } });
    const reg = await post(
      '/api/v1/auth/register',
      { email: 'Fresh@Example.com', password: 'a-long-password', first_name: 'Fresh', last_name: 'User', cf_turnstile_response: 'tok' },
      f.env,
    );
    expect(reg.status).toBe(201);
    expect(await reg.json()).toEqual({ code: 'auth.registerSuccess' });
    expect(f.sent[0]).toMatchObject({
      method: 'register',
      input: { email: 'Fresh@Example.com', displayName: 'Fresh User', turnstileToken: 'tok' },
    });
    expect(await env.DB.prepare("SELECT 1 AS x FROM users WHERE email = 'fresh@example.com'").first()).toBeNull();

    const resend = await post('/api/v1/auth/register/resend', { email: 'fresh@example.com', password: 'a-long-password' }, f.env);
    expect(await resend.json()).toEqual({ code: 'auth.activationResent' });
    expect(f.sent[1]).toMatchObject({ method: 'register', input: { displayName: 'fresh' } });

    const reset = await post('/api/v1/auth/password/reset/request', { email: 'fresh@example.com', cf_turnstile_response: 'tok' }, f.env);
    expect(await reset.json()).toEqual({ code: 'acct.passwordResetSent' });
    expect(f.sent[2]).toMatchObject({ method: 'requestPasswordReset', input: { email: 'fresh@example.com', turnstileToken: 'tok' } });

    expect((await post('/api/v1/auth/verify-registration', { token: 't' }, f.env)).status).toBe(404);
    expect((await post('/api/v1/auth/password/reset/confirm', { token: 't', new_password: 'a-long-password' }, f.env)).status).toBe(404);
  });

  it('the request language goes to UniAuth as locale on every RPC that can mail; absent or unknown -> none', async () => {
    const f = fake({ ok: true, data: { status: 'pending' } });
    const body = { email: 'lang@example.com', password: 'a-long-password', cf_turnstile_response: 'tok' };
    await post('/api/v1/auth/register?lang=zh-TW', body, f.env);
    await post('/api/v1/auth/register/resend', body, f.env, { 'Accept-Language': 'zh-Hant-HK,zh;q=0.8' });
    await post('/api/v1/auth/password/reset/request', body, f.env, { 'Accept-Language': 'en-GB,en;q=0.9' });
    await post('/api/v1/auth/register', body, f.env);
    await post('/api/v1/auth/register?lang=ja', body, f.env);
    await post('/api/v1/auth/register?lang=zh-CN', body, f.env);
    const locales = f.sent.map((s) => (s.input as { locale?: string }).locale);
    expect(locales).toEqual(['zh-TW', 'zh-HK', 'en', undefined, undefined, 'zh-TW']);
  });

  it('password change and passkey registration forward the language too', async () => {
    await seedReference();
    await createUser('lpw@example.com');
    const { access } = await login('lpw@example.com');
    const calls: { method: string; input: { locale?: string } }[] = [];
    const rpc = (method: string, data: unknown) => (input: { locale?: string }) => {
      calls.push({ method, input });
      return Promise.resolve({ ok: true, data });
    };
    const e = {
      ...env,
      AUTH_BACKEND: 'uniauth',
      AUTH: {
        changePassword: rpc('changePassword', { status: 'changed' }),
        verifyPasskeyRegistration: rpc('verifyPasskeyRegistration', { id: 'p', name: 'P' }),
      } as unknown as UniAuthRpc,
    } as typeof env;
    const call = async (path: string, body: unknown, query: string, extra: Record<string, string> = {}) => {
      const ctx = createExecutionContext();
      const r = await app.request(
        `http://x/api/v1/auth${path}${query}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access}`, ...extra },
          body: JSON.stringify(body),
        },
        e,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return r;
    };
    const pw = { old_password: 'old-pass-1', new_password: 'new-pass-2' };
    const pk = { challenge_id: 'c', response: { id: 'x' } };
    expect((await call('/password', pw, '?lang=zh-HK')).status).toBe(200);
    expect((await call('/passkeys/register/verify', pk, '?lang=zh-TW', { Origin: 'http://x' })).status).toBe(201);
    expect(calls.map((x) => x.input.locale)).toEqual(['zh-HK', 'zh-TW']);
  });

  it('a registration UniAuth refuses passes its error through', async () => {
    const f = fake({ ok: false, code: 'common.errValidation', status: 400 });
    const res = await post('/api/v1/auth/register', { email: 'x@example.com', password: 'short', cf_turnstile_response: 'tok' }, f.env);
    expect(res.status).toBe(400);
  });

  it('password change is checked by UniAuth; a wrong current password is a field error', async () => {
    await seedReference();
    const f = fake({ ok: true, data: { status: 'changed' } });
    const userId = await createUser('pw1@example.com');
    const { access } = await login('pw1@example.com');
    const call = async (e: typeof env) => {
      const ctx = createExecutionContext();
      const r = await app.request(
        'http://x/api/v1/auth/password',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access}` },
          body: JSON.stringify({ old_password: 'old-pass-1', new_password: 'new-pass-2' }),
        },
        e,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return r;
    };
    const ok = await call(f.env);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ code: 'acct.passwordUpdated' });
    expect(f.sent[0]).toMatchObject({
      method: 'changePassword',
      input: { userId, currentPassword: 'old-pass-1', newPassword: 'new-pass-2' },
    });

    const wrong = fake({ ok: false, code: 'auth.errInvalidCredentials', status: 401 });
    const bad = await call(wrong.env);
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toContain('old_password');
  });

  describe('passkeys (UniAuth, RP ID cycleuni.com over Related Origin Requests)', () => {
    const origin = { Origin: 'http://x' };

    it('login options: the browser origin and IP are forwarded; the shape is the local one', async () => {
      const f = fake({ ok: true, data: { challengeId: 'ch-1', options: { rpId: 'cycleuni.com', challenge: 'c' } } });
      const res = await post('/api/v1/auth/passkeys/login/options', {}, f.env, { ...origin, 'CF-Connecting-IP': '1.2.3.4' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ challenge_id: 'ch-1', options: { rpId: 'cycleuni.com', challenge: 'c' } });
      expect(f.sent[0]).toEqual({ method: 'passkeyLoginOptions', input: { origin: 'http://x', clientIp: '1.2.3.4' } });
    });

    it("an Origin that is not the app's own (or none) is refused before UniAuth is asked", async () => {
      const f = fake({ ok: true, data: { challengeId: 'ch-1', options: {} } });
      for (const headers of [{ Origin: 'https://evil.example' }, {}] as Record<string, string>[]) {
        const r = await app.request(
          'http://x/api/v1/auth/passkeys/login/options',
          { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' },
          f.env,
          createExecutionContext(),
        );
        expect(r.status).toBe(403);
        expect(await r.json()).toMatchObject({ error: { code: expect.stringMatching(/errForbiddenOrigin|errCrossSite/) } });
      }
      expect(f.sent).toHaveLength(0);
    });

    it('login verify: signs in like the other paths (mirror row, session, terms) and asks for no second step', async () => {
      await seedReference();
      const f = fake({ ok: true, data: { user: au({ id: 'ua-pk-1', email: 'pk1@example.com' }), consentsRequired: ['unibooks'] } });
      // A leftover local two-step setting must not ask for another passkey after a passkey.
      await env.DB.prepare(
        "INSERT INTO users (id, email, name, first_name, last_name, role, is_active, passkey_2fa, created_at, updated_at) VALUES ('ua-pk-1','pk1@example.com','x','x','x','user',1,1,'2020-01-01','2020-01-01')",
      ).run();
      await env.DB.prepare(
        "INSERT INTO passkeys (id, user_id, public_key, counter, device_type, backed_up, name, created_at) VALUES ('legacy', 'ua-pk-1', 'k', 0, 'singleDevice', 0, 'old', '2020-01-01')",
      ).run();
      const res = await post(
        '/api/v1/auth/passkeys/login/verify',
        { challenge_id: 'ch-1', response: { id: 'cred', rawId: 'cred' }, cf_turnstile_response: 'tok' },
        f.env,
        origin,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ code: 'auth.loginSuccess', user_id: 'ua-pk-1', terms_required: ['unibooks'] });
      expect(f.sent[0]).toMatchObject({
        method: 'signInWithPasskey',
        input: { challengeId: 'ch-1', response: { id: 'cred' }, origin: 'http://x', turnstileToken: 'tok' },
      });
      expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-ub_at='))).toBe(true);
    });

    it('login verify: an account switched off in UniBooks blocks it, a refusal from UniAuth passes through, a missing challenge is a 400', async () => {
      const id = await createUser('pkban@example.com');
      await env.DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
      const banned = fake({ ok: true, data: { user: au({ id, email: 'pkban@example.com' }) } });
      const body = { challenge_id: 'ch', response: { id: 'cred' } };
      expect((await post('/api/v1/auth/passkeys/login/verify', body, banned.env, origin)).status).toBe(403);
      const refused = fake({ ok: false, code: 'auth.errPasskeyFailed', status: 401 });
      const r = await post('/api/v1/auth/passkeys/login/verify', body, refused.env, origin);
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: { code: 'auth.errPasskeyFailed' } });
      expect((await post('/api/v1/auth/passkeys/login/verify', {}, refused.env, origin)).status).toBe(400);
    });

    it('management: list, register, rename and delete go to UniAuth for the signed-in user, recent sign-in first', async () => {
      await seedReference();
      const userId = await createUser('pkm@example.com');
      const { access } = await login('pkm@example.com');
      const calls: { method: string; input: unknown }[] = [];
      const rpc = (method: string, data: unknown) => (input: unknown) => {
        calls.push({ method, input });
        return Promise.resolve(typeof data === 'function' ? data() : { ok: true, data });
      };
      const e = {
        ...env,
        AUTH_BACKEND: 'uniauth',
        AUTH: {
          listPasskeys: rpc('listPasskeys', {
            passkeys: [
              { id: 'a', name: 'Old', deviceType: 'multiDevice', backedUp: true, createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null },
              {
                id: 'b',
                name: 'New',
                deviceType: 'singleDevice',
                backedUp: false,
                createdAt: '2026-02-01T00:00:00Z',
                lastUsedAt: '2026-03-01T00:00:00Z',
              },
            ],
          }),
          passkeyRegistrationOptions: rpc('passkeyRegistrationOptions', { challengeId: 'reg-1', options: { rpId: 'cycleuni.com' } }),
          verifyPasskeyRegistration: rpc('verifyPasskeyRegistration', { id: 'new', name: 'Laptop' }),
          renamePasskey: rpc('renamePasskey', { id: 'a', name: 'Phone' }),
          deletePasskey: rpc('deletePasskey', { status: 'deleted' }),
        } as unknown as UniAuthRpc,
      } as typeof env;
      const call = async (method: string, path: string, body?: unknown, who = access) => {
        const ctx = createExecutionContext();
        const r = await app.request(
          `http://x/api/v1/auth${path}`,
          {
            method,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${who}`, ...origin },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
          e,
          ctx,
        );
        await waitOnExecutionContext(ctx);
        return r;
      };

      const list = await call('GET', '/passkeys');
      expect(await list.json()).toEqual([
        expect.objectContaining({
          id: 'b',
          name: 'New',
          device_type: 'singleDevice',
          backed_up: false,
          last_used_at: '2026-03-01T00:00:00Z',
          provider: null,
        }),
        expect.objectContaining({ id: 'a', name: 'Old', device_type: 'multiDevice', backed_up: true, last_used_at: null }),
      ]);
      expect(calls[0]).toEqual({ method: 'listPasskeys', input: { userId } });

      const opts = await call('POST', '/passkeys/register/options', {});
      expect(await opts.json()).toEqual({ challenge_id: 'reg-1', options: { rpId: 'cycleuni.com' } });
      expect(calls[1]).toEqual({ method: 'passkeyRegistrationOptions', input: { userId, origin: 'http://x' } });

      const verify = await call('POST', '/passkeys/register/verify', { challenge_id: 'reg-1', response: { id: 'new' }, name: ' Laptop ' });
      expect(verify.status).toBe(201);
      expect(await verify.json()).toEqual({ id: 'new', name: 'Laptop' });
      expect(calls[2]).toEqual({
        method: 'verifyPasskeyRegistration',
        input: { userId, challengeId: 'reg-1', response: { id: 'new' }, origin: 'http://x', name: 'Laptop' },
      });

      const rename = await call('PATCH', '/passkeys/a', { name: 'Phone' });
      expect(await rename.json()).toEqual({ id: 'a', name: 'Phone' });
      expect(calls[3]).toEqual({ method: 'renamePasskey', input: { userId, id: 'a', name: 'Phone' } });

      const del = await call('DELETE', '/passkeys/a');
      expect(del.status).toBe(204);
      expect(calls[4]).toEqual({ method: 'deletePasskey', input: { userId, id: 'a' } });

      // Not a recent sign-in: UniAuth does not check, so UniBooks does before asking it.
      const stale = await signToken('access', { user_id: userId, auth_time: Math.floor(Date.now() / 1000) - 3600 }, env);
      const before = calls.length;
      for (const [m, path, body] of [
        ['POST', '/passkeys/register/options', {}],
        ['POST', '/passkeys/register/verify', { challenge_id: 'x', response: { id: 'y' } }],
        ['DELETE', '/passkeys/a', undefined],
      ] as const) {
        const r = await call(m, path, body, stale);
        expect(r.status).toBe(403);
        expect(await r.json()).toEqual({ error: { code: 'auth.errReauthRequired' } });
      }
      expect(calls).toHaveLength(before);
    });

    it('delete: the last-sign-in-method refusal from UniAuth passes through', async () => {
      const userId = await createUser('pkdel@example.com');
      const { access } = await login('pkdel@example.com');
      const f = fake({ ok: false, code: 'auth.errLastSignInMethod', status: 409 });
      const ctx = createExecutionContext();
      const r = await app.request(
        'http://x/api/v1/auth/passkeys/a',
        { method: 'DELETE', headers: { Authorization: `Bearer ${access}`, ...origin } },
        f.env,
        ctx,
      );
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: { code: 'auth.errLastSignInMethod' } });
      expect(f.sent[0]).toMatchObject({ method: 'deletePasskey', input: { userId, id: 'a' } });
    });

    it('two-step with a UniBooks passkey: can be switched off, not on (404); /auth/config says where passkeys live', async () => {
      const userId = await createUser('pk2fa@example.com');
      const { access } = await login('pk2fa@example.com');
      const f = fake({ ok: true, data: {} });
      const put = (enabled: boolean, e: typeof env) =>
        app.request(
          'http://x/api/v1/auth/passkeys/2fa',
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access}` },
            body: JSON.stringify({ enabled }),
          },
          e,
          createExecutionContext(),
        );
      expect((await put(true, f.env)).status).toBe(404);
      expect((await put(false, f.env)).status).toBe(200);
      expect(userId).toBeTruthy();

      const cfg = (e: typeof env) => app.request('http://x/api/v1/auth/config', {}, e, createExecutionContext());
      expect((await (await cfg(f.env)).json()) as object).toMatchObject({
        passkeys: { provider: 'uniauth', rp_id: 'cycleuni.com', manage_url: 'https://cycleuni.com/account' },
      });
      expect((await (await cfg({ ...env, AUTH_BACKEND: 'local' })).json()) as object).toMatchObject({ passkeys: { provider: 'local' } });
    });

    it('local mode: the passkey routes do not call UniAuth', async () => {
      const f = fake({ ok: true, data: { challengeId: 'x', options: {} } });
      const res = await post('/api/v1/auth/passkeys/login/options', {}, { ...f.env, AUTH_BACKEND: 'local' }, origin);
      expect(res.status).toBe(200);
      expect(f.sent).toHaveLength(0);
      expect(((await res.json()) as { challenge_id: string }).challenge_id).not.toBe('x');
    });
  });
});
