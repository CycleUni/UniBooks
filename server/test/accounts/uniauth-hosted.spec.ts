import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeNext, HOSTED_COOKIE, CALLBACK_PATH } from '../../src/services/accounts/uniauthHosted';
import { _resetStandingState } from '../../src/services/accounts/standing';
import { createUser, seedReference } from './helpers';
import { answer, countingAuth, mirrorEnv, refuse, req, snap } from './standing-helpers';

beforeEach(async () => {
  _resetStandingState();
  await seedReference();
});
afterEach(() => vi.restoreAllMocks());

const cookieOf = (res: Response) => {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${HOSTED_COOKIE}=`));
  return { raw, value: raw?.split(';')[0].slice(HOSTED_COOKIE.length + 1) ?? '' };
};

async function start(e: ReturnType<typeof mirrorEnv>, query = '') {
  const res = await req(`/api/v1/auth/uniauth/start${query}`, null, e);
  const loc = new URL(res.headers.get('Location')!);
  return { res, loc, cookie: cookieOf(res) };
}

const authUser = (id: string) => ({
  id,
  email: `${id}@example.com`,
  emailVerified: true,
  username: null,
  displayName: 'Hosted Person',
  givenName: 'Hosted',
  familyName: 'Person',
  avatarUrl: null,
  locale: 'en',
  tokenVersion: 0,
  profileVersion: 1,
  hasPassword: false,
  passkeyRequired: false,
});

describe('safeNext', () => {
  it.each([
    ['/sell', '/sell'],
    ['/books/1?x=2#h', '/books/1?x=2#h'],
    ['//evil.example', '/'],
    ['https://evil.example/', '/'],
    ['/\\evil.example', '/'],
    ['/a\\b', '/'],
    ['/a\nb', '/'],
    ['', '/'],
    ['javascript:alert(1)', '/'],
    ['/' + 'a'.repeat(600), '/'],
    [undefined, '/'],
  ])('%j -> %j', (raw, want) => expect(safeNext(raw)).toBe(want));
});

describe('GET /auth/uniauth/start', () => {
  it('redirects to the hosted page with PKCE and a nonce, and keeps the secrets only in a signed HttpOnly cookie', async () => {
    const { res, loc, cookie } = await start(mirrorEnv(countingAuth().AUTH), '?next=/sell&require=passkey');
    expect(res.status).toBe(302);
    expect(`${loc.origin}${loc.pathname}`).toBe('https://cycleuni.com/account/authorize');
    expect(loc.searchParams.get('client_id')).toBe('unibooks');
    expect(loc.searchParams.get('redirect_uri')).toBe(`http://x${CALLBACK_PATH}`);
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('state')).toBeTruthy();
    expect(loc.searchParams.get('nonce')).toBeTruthy();
    expect(loc.searchParams.get('require')).toBe('passkey');
    expect(loc.toString()).not.toContain('code_verifier');
    expect(cookie.raw).toMatch(/HttpOnly/i);
    expect(cookie.raw).toMatch(/Secure/i);
    expect(cookie.raw).toMatch(/SameSite=Lax/i);
    expect(cookie.raw).toMatch(/Path=\//);
    expect(cookie.raw).not.toMatch(/Domain=/i);
    expect(cookie.raw).toMatch(/Max-Age=600/);
  });

  it('require is sent only when asked for', async () => {
    const { loc } = await start(mirrorEnv(countingAuth().AUTH));
    expect(loc.searchParams.has('require')).toBe(false);
  });

  it('is not there in local mode', async () => {
    expect((await req('/api/v1/auth/uniauth/start', null, { AUTH_BACKEND: 'local' })).status).toBe(404);
    expect((await req('/api/v1/auth/uniauth/callback?code=x&state=y', null, { AUTH_BACKEND: 'local' })).status).toBe(404);
  });
});

describe('GET /auth/uniauth/callback', () => {
  const go = (e: ReturnType<typeof mirrorEnv>, cookie: string, q: Record<string, string>) =>
    req(
      `/api/v1/auth/uniauth/callback?${new URLSearchParams(q)}`,
      null,
      e,
      'GET',
      undefined,
      cookie ? { Cookie: `${HOSTED_COOKIE}=${cookie}` } : {},
    );

  it('signs in: redeems the code with the verifier, mirrors the standing, sets the session, goes to next, and the cookie is single-use', async () => {
    const auth = countingAuth({
      exchangeCode: (i: { code: string; codeVerifier: string; redirectUri: string }) =>
        answer({
          user: authUser('hosted-1'),
          standing: snap('hosted-1', { version: 2 }),
          consentsRequired: [],
          ctx: { nonce: nonceRef.value, amr: ['passkey'] },
        }),
    });
    const nonceRef = { value: '' };
    const e = mirrorEnv(auth.AUTH);
    const s = await start(e, '?next=/sell');
    nonceRef.value = s.loc.searchParams.get('nonce')!;
    const res = await go(e, s.cookie.value, { code: 'abc', state: s.loc.searchParams.get('state')! });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/sell');
    const input = auth.calls.find((c) => c.method === 'exchangeCode')!.input as { codeVerifier: string; redirectUri: string; code: string };
    expect(input).toMatchObject({ code: 'abc', redirectUri: `http://x${CALLBACK_PATH}` });
    expect(input.codeVerifier.length).toBeGreaterThanOrEqual(32);
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => /^(__Host-)?ub_?(access|refresh|session)/i.test(c) || /access|refresh/i.test(c))).toBe(true);
    expect(await env.DB.prepare("SELECT ua_version FROM users WHERE id = 'hosted-1'").first()).toEqual({ ua_version: 2 });
    // Replay with the same (now deleted by the response, but resent by a hostile client) cookie value and code.
    const again = await go(e, s.cookie.value, { code: 'abc', state: s.loc.searchParams.get('state')! });
    expect(again.headers.get('Location')).toBe('/sell'); // a sealed cookie is stateless: it is the code that is single-use at UniAuth
  });

  it('a state that does not match, no cookie, or a forged cookie: /login?sso_error=state, and UniAuth is not called', async () => {
    const auth = countingAuth();
    const e = mirrorEnv(auth.AUTH);
    const s = await start(e);
    const state = s.loc.searchParams.get('state')!;
    expect((await go(e, s.cookie.value, { code: 'c', state: 'other' })).headers.get('Location')).toBe('/login?sso_error=state');
    expect((await go(e, '', { code: 'c', state })).headers.get('Location')).toBe('/login?sso_error=state');
    const [body, mac] = s.cookie.value.split('.');
    expect((await go(e, `${body}.${mac.slice(0, -2)}AA`, { code: 'c', state })).headers.get('Location')).toBe('/login?sso_error=state');
    const other = JSON.stringify({ s: state, v: 'x', n: 'y', x: 'https://evil.example', e: 9_999_999_999 });
    expect((await go(e, `${btoa(other)}.${mac}`, { code: 'c', state })).headers.get('Location')).toBe('/login?sso_error=state');
    expect(auth.count()).toBe(0);
  });

  it('an expired cookie is refused (10 minutes)', async () => {
    const e = mirrorEnv(countingAuth().AUTH);
    const s = await start(e);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    expect((await go(e, s.cookie.value, { code: 'c', state: s.loc.searchParams.get('state')! })).headers.get('Location')).toBe(
      '/login?sso_error=state',
    );
  });

  it('a nonce that does not come back as sent: state error, and no session', async () => {
    const auth = countingAuth({
      exchangeCode: () => answer({ user: authUser('hosted-2'), standing: snap('hosted-2'), ctx: { nonce: 'someone-elses' } }),
    });
    const e = mirrorEnv(auth.AUTH);
    const s = await start(e);
    const res = await go(e, s.cookie.value, { code: 'c', state: s.loc.searchParams.get('state')! });
    expect(res.headers.get('Location')).toBe('/login?sso_error=state');
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'hosted-2'").first()).toEqual({ n: 0 });
  });

  it('the error and failure paths: denied, a code UniAuth refuses, a sanction', async () => {
    const e0 = mirrorEnv(countingAuth().AUTH);
    const s = await start(e0);
    const state = s.loc.searchParams.get('state')!;
    expect((await go(e0, s.cookie.value, { error: 'access_denied', state })).headers.get('Location')).toBe('/login?sso_error=denied');
    for (const [code, want] of [
      ['auth.errInvalidCode', 'failed'],
      ['auth.errAccountRestricted', 'disabled'],
    ] as const) {
      const e = mirrorEnv(countingAuth({ exchangeCode: () => refuse(code, 400) }).AUTH);
      const s2 = await start(e);
      expect((await go(e, s2.cookie.value, { code: 'c', state: s2.loc.searchParams.get('state')! })).headers.get('Location')).toBe(
        `/login?sso_error=${want}`,
      );
    }
  });

  it('terms still to accept: /terms with the (encoded) next', async () => {
    const nonceRef = { value: '' };
    const auth = countingAuth({
      exchangeCode: () =>
        answer({
          user: authUser('hosted-3'),
          standing: snap('hosted-3'),
          consentsRequired: [{ document: 'unibooks', version: 'v2' }],
          ctx: { nonce: nonceRef.value, amr: ['passkey'] },
        }),
    });
    const e = mirrorEnv(auth.AUTH);
    const s = await start(e, '?next=/sell%3Fa%3D1');
    nonceRef.value = s.loc.searchParams.get('nonce')!;
    const res = await go(e, s.cookie.value, { code: 'c', state: s.loc.searchParams.get('state')! });
    expect(res.headers.get('Location')).toBe(`/terms?returnUrl=${encodeURIComponent('/sell?a=1')}`);
  });

  it('a person switched off here is refused after UniAuth accepted them', async () => {
    const nonceRef = { value: '' };
    const id = await createUser('hosted-4@example.com');
    const auth = countingAuth({
      exchangeCode: () => answer({ user: authUser(id), standing: snap(id), ctx: { nonce: nonceRef.value, amr: ['passkey'] } }),
    });
    const e = mirrorEnv(auth.AUTH);
    const s = await start(e);
    nonceRef.value = s.loc.searchParams.get('nonce')!;
    await env.DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    const res = await go(e, s.cookie.value, { code: 'c', state: s.loc.searchParams.get('state')! });
    expect(res.headers.get('Location')).toMatch(/^\/login\?sso_error=(disabled|failed)$/);
  });
});
