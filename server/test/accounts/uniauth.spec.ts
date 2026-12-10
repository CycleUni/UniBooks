import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../../src/index';
import type { UniAuthRpc, UniAuthUser } from '../../src/lib/uniauth';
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
});
