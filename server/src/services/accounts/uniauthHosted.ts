/**
 * Sign-in through UniAuth's hosted page (UniAuth docs/08 §D.1; docs/02 §4.1): authorization code + PKCE, for the people the
 * passkey-by-RPC route cannot serve: browsers without Related Origin Requests (Firefox), accounts that must use a passkey and
 * signed in another way (`auth.errSecondFactorRequired`), and anyone who chooses "sign in with CycleUni". The passkey ceremony then
 * runs on cycleuni.com's own origin, which needs no ROR.
 *
 *   GET /auth/uniauth/start?next=/path[&require=passkey]
 *        Makes `state`, a PKCE verifier and a `nonce`, keeps them in ONE signed short-lived cookie (no D1, no KV), and redirects to
 *        {UNIAUTH_AUTHORIZE_URL}?client_id=unibooks&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256&nonce=…
 *   GET /auth/uniauth/callback?code&state
 *        Checks the cookie (signature, age, state), clears it in the response, redeems the code (exchangeCode), checks the
 *        nonce came back, and signs in as any UniAuth sign-in does (mirror the person and their standing, ban check, session).
 *        Then redirects to `next`, or to /terms when UniAuth lists terms still to accept. Any failure redirects to
 *        /login?sso_error=<reason>: the page shows the text for it.
 *
 * `next` is only ever a path on this site: one leading slash, not `//host`, not `/\host`, no control characters.
 * The cookie is `__Host-` (Secure, Path=/, no Domain), HttpOnly and SameSite=Lax: it must come back on the top-level redirect from
 * cycleuni.com, which SameSite=Strict would not allow. Its MAC key is HKDF(SECRET_KEY, "unibooks/uniauth-hosted").
 */
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv, Env } from '../../env';
import { siteOrigin } from '../../lib/origin';
import { UNIAUTH_AUTHORIZE_URL } from '../../lib/uniauth';
import { setSession } from '../../lib/session';
import type { User } from '../../db';
import { beginSecondFactor } from './passkeys';
import { issueTokens } from './tokens';
import { mirrorUser } from './uniauth';
import { accountDisabled, touchLastLogin } from './users';

type C = Context<AppEnv>;

export const HOSTED_COOKIE = '__Host-ub_ua';
const COOKIE_SECONDS = 10 * 60;
export const CALLBACK_PATH = '/api/v1/auth/uniauth/callback';
const enc = new TextEncoder();

/** The error reasons the login page knows (`?sso_error=`). */
export type HostedError = 'state' | 'denied' | 'failed' | 'second_factor' | 'disabled';

interface Pending {
  /** state */
  s: string;
  /** PKCE verifier */
  v: string;
  /** nonce */
  n: string;
  /** next (a site path) */
  x: string;
  /** expires (epoch seconds) */
  e: number;
}

const b64u = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const fromB64u = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
const random = (n: number): string => b64u(crypto.getRandomValues(new Uint8Array(n)));

const keys = new Map<string, Promise<CryptoKey>>();
function key(env: Env, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  const secret = env.SECRET_KEY;
  if (!secret || secret.length < 32) throw new Error('SECRET_KEY missing or shorter than 32 characters');
  const id = `${secret}:${usage}`;
  let k = keys.get(id);
  if (!k) {
    k = crypto.subtle
      .importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
      .then((master) =>
        crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('unibooks/uniauth-hosted') },
          master,
          { name: 'HMAC', hash: 'SHA-256', length: 256 },
          false,
          [usage],
        ),
      );
    keys.set(id, k);
  }
  return k;
}

async function seal(env: Env, p: Pending): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify(p)));
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await key(env, 'sign'), enc.encode(body)));
  return `${body}.${b64u(mac)}`;
}

async function open(env: Env, value: string | undefined): Promise<Pending | null> {
  if (!value) return null;
  const [body, mac, extra] = value.split('.');
  if (!body || !mac || extra !== undefined) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await key(env, 'verify'), fromB64u(mac), enc.encode(body));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(fromB64u(body))) as Pending;
    if (typeof p.s !== 'string' || typeof p.v !== 'string' || typeof p.n !== 'string' || typeof p.x !== 'string' || typeof p.e !== 'number')
      return null;
    return p.e * 1000 > Date.now() ? p : null;
  } catch {
    return null;
  }
}

/**
 * A path on this site, or '/'. One leading slash; not `//host` or `/\host` (a browser reads both as another site); no backslash or
 * control character anywhere; not longer than 512.
 */
export function safeNext(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return '/';
  try {
    const u = new URL(raw, 'http://site.invalid');
    if (u.origin !== 'http://site.invalid') return '/';
  } catch {
    return '/';
  }
  return raw;
}

const redirectUri = (c: C): string => `${siteOrigin(c.env, c.req.url)}${CALLBACK_PATH}`;

const redirectTo = (c: C, path: string) => c.redirect(path, 302);
const failure = (c: C, reason: HostedError) => {
  deleteCookie(c, HOSTED_COOKIE, { path: '/', secure: true });
  return redirectTo(c, `/login?sso_error=${reason}`);
};

/**
 * The end of a sign-in UniAuth accepted, for a browser that comes back by redirect: UniBooks' own ban check, the second step of a
 * local passkey two-step (a hosted passkey sign-in already is both factors), then the session cookies.
 */
async function startSession(c: C, user: User, opts: { viaPasskey: boolean }): Promise<'ok' | 'disabled' | 'second_factor'> {
  if (accountDisabled(user)) return 'disabled';
  if (!opts.viaPasskey && (await beginSecondFactor(c, user))) return 'second_factor';
  setSession(c, await issueTokens(c.env, user.id));
  await touchLastLogin(c.env, user.id);
  return 'ok';
}

/** GET /auth/uniauth/start */
export async function hostedStart(c: C) {
  const state = random(16);
  const verifier = random(32);
  const nonce = random(16);
  const next = safeNext(c.req.query('next'));
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
  setCookie(
    c,
    HOSTED_COOKIE,
    await seal(c.env, { s: state, v: verifier, n: nonce, x: next, e: Math.floor(Date.now() / 1000) + COOKIE_SECONDS }),
    {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: COOKIE_SECONDS,
    },
  );
  const url = new URL(UNIAUTH_AUTHORIZE_URL);
  url.searchParams.set('client_id', 'unibooks');
  url.searchParams.set('redirect_uri', redirectUri(c));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('nonce', nonce);
  if (c.req.query('require') === 'passkey') url.searchParams.set('require', 'passkey');
  return c.redirect(url.toString(), 302);
}

const sameText = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

/** GET /auth/uniauth/callback */
export async function hostedCallback(c: C) {
  const pending = await open(c.env, getCookie(c, HOSTED_COOKIE));
  // Used or not, the response clears the cookie. The cookie is stateless, so a replay is stopped by UniAuth, whose authorization
  // code is single-use, not by this cookie.
  deleteCookie(c, HOSTED_COOKIE, { path: '/', secure: true });
  if (!pending) return failure(c, 'state');
  const state = c.req.query('state') ?? '';
  if (!sameText(state, pending.s)) return failure(c, 'state');
  if (c.req.query('error')) return failure(c, 'denied');
  const code = c.req.query('code') ?? '';
  if (!code || code.length > 256 || !c.env.AUTH) return failure(c, 'failed');

  let r;
  try {
    r = await c.env.AUTH.exchangeCode({ code, codeVerifier: pending.v, redirectUri: redirectUri(c) });
  } catch {
    return failure(c, 'failed');
  }
  if (!r.ok) return failure(c, r.code === 'auth.errAccountDisabled' || r.code === 'auth.errAccountRestricted' ? 'disabled' : 'failed');
  const ctx = (r.data as { ctx?: { nonce?: string; amr?: string[] } }).ctx;
  // The nonce binds the code to the request this browser started.
  if (!ctx || typeof ctx.nonce !== 'string' || !sameText(ctx.nonce, pending.n)) return failure(c, 'state');

  const user = await mirrorUser(c.env, r.data.user, r.data.standing);
  const outcome = await startSession(c, user, { viaPasskey: Array.isArray(ctx.amr) && ctx.amr.includes('passkey') });
  if (outcome === 'disabled') return failure(c, 'disabled');
  if (outcome === 'second_factor') return failure(c, 'second_factor');
  const terms = r.data.consentsRequired ?? [];
  return redirectTo(c, terms.length > 0 ? `/terms?returnUrl=${encodeURIComponent(pending.x)}` : pending.x);
}
