import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/index';
import type { UniAuthRpc, UniAuthUser } from '../../src/lib/uniauth';
import { createUser, seedReference } from './helpers';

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
});
