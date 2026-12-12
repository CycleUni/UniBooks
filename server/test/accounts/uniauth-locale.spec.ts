import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UniAuthUser } from '../../src/lib/uniauth';
import { _resetStaffCache } from '../../src/services/accounts/staffAuthority';
import { _resetStandingCache } from '../../src/services/accounts/uniauthStanding';
import { _resetStandingState, applyStanding } from '../../src/services/accounts/standing';
import { _resetSchoolThrottles } from '../../src/services/accounts/schoolData';
import { createUser, login, seedReference } from './helpers';
import { answer, countingAuth, mirrorEnv, refuse, req, seedMirror, snap } from './standing-helpers';

beforeEach(async () => {
  _resetStaffCache();
  _resetStandingCache();
  _resetStandingState();
  _resetSchoolThrottles();
  await seedReference();
  await env.DB.prepare('DELETE FROM ua_state').run();
});
afterEach(() => vi.restoreAllMocks());

const au = (id: string, email: string, over: Partial<UniAuthUser> = {}): UniAuthUser => ({
  id,
  email,
  emailVerified: true,
  username: null,
  displayName: 'Ua Person',
  givenName: 'Ua',
  familyName: 'Person',
  avatarUrl: null,
  locale: 'zh-HK',
  tokenVersion: 0,
  profileVersion: 1,
  hasPassword: true,
  passkeyRequired: false,
  ...over,
});
const creds = (email: string) => ({ email, password: 'whatever-pw', cf_turnstile_response: 'tok' });
const langs = (id: string) =>
  env.DB.prepare('SELECT site_language, ua_locale FROM users WHERE id = ?')
    .bind(id)
    .first<{ site_language: string; ua_locale: string | null }>();
/** A signed-in person whose mirror is fresh: the request path needs no UniAuth call. */
async function person(email: string) {
  const id = await createUser(email);
  await seedMirror(id, snap(id));
  tokens.set(id, (await login(email)).access);
  return id;
}
const tokens = new Map<string, string>();
/** `explicit`: what the language switcher sends; without it the call is a passive report of the displayed language. */
const setLang = (id: string, e: Parameters<typeof req>[2], language: string, explicit = true) =>
  req('/api/v1/auth/me/site-language', tokens.get(id)!, e, 'PUT', explicit ? { language, explicit: true } : { language });

describe('UniAuth locale -> site_language (the mirror)', () => {
  it('a first sign-in stores UniAuth zh-HK faithfully', async () => {
    const auth = countingAuth({ signInWithPassword: () => answer({ user: au('loc-1', 'loc-1@example.com'), standing: snap('loc-1') }) });
    expect((await req('/api/v1/auth/login', null, mirrorEnv(auth.AUTH), 'POST', creds('loc-1@example.com'))).status).toBe(200);
    expect(await langs('loc-1')).toEqual({ site_language: 'zh-HK', ua_locale: 'zh-HK' });
  });

  it('an in-app choice survives sign-ins while UniAuth value is unchanged, and yields when it changes', async () => {
    const id = await createUser('loc-2@example.com');
    let locale: UniAuthUser['locale'] = 'zh-TW';
    const auth = countingAuth({
      signInWithPassword: () => answer({ user: au(id, 'loc-2@example.com', { locale }), standing: snap(id) }),
    });
    const e = mirrorEnv(auth.AUTH);
    const signIn = () => req('/api/v1/auth/login', null, e, 'POST', creds('loc-2@example.com'));
    expect((await signIn()).status).toBe(200);
    expect(await langs(id)).toEqual({ site_language: 'zh-TW', ua_locale: 'zh-TW' }); // NULL -> value counts as a change
    await env.DB.prepare("UPDATE users SET site_language = 'en' WHERE id = ?").bind(id).run(); // the person picked English in the app
    expect((await signIn()).status).toBe(200);
    expect(await langs(id)).toEqual({ site_language: 'en', ua_locale: 'zh-TW' });
    locale = 'zh-HK';
    expect((await signIn()).status).toBe(200);
    expect(await langs(id)).toEqual({ site_language: 'zh-HK', ua_locale: 'zh-HK' });
  });

  it('getStanding (refresh) follows the same rule', async () => {
    const id = await createUser('loc-3@example.com');
    const withUser = (locale: UniAuthUser['locale'], version: number) => ({
      ...snap(id, { version }),
      user: au(id, 'loc-3@example.com', { locale }),
    });
    await applyStanding(env, withUser('en', 1), 'rpc');
    expect(await langs(id)).toEqual({ site_language: 'en', ua_locale: 'en' });
    await env.DB.prepare("UPDATE users SET site_language = 'zh-TW' WHERE id = ?").bind(id).run();
    await applyStanding(env, withUser('en', 2), 'rpc');
    expect((await langs(id))!.site_language).toBe('zh-TW');
    await applyStanding(env, withUser('zh-HK', 3), 'rpc');
    expect(await langs(id)).toEqual({ site_language: 'zh-HK', ua_locale: 'zh-HK' });
  });
});

describe('site-language change -> UniAuth setLocale (write-back)', () => {
  it('calls setLocale once on an actual change, records its answer, and not again for the same value', async () => {
    const id = await person('loc-4@example.com');
    const auth = countingAuth({ setLocale: (i: { locale: string }) => answer({ locale: i.locale, profileVersion: 5 }) });
    const e = mirrorEnv(auth.AUTH);
    expect((await setLang(id, e, 'zh-HK')).status).toBe(204);
    expect(auth.calls).toEqual([{ method: 'setLocale', input: { userId: id, locale: 'zh-HK' } }]);
    expect(await langs(id)).toEqual({ site_language: 'zh-HK', ua_locale: 'zh-HK' });
    expect((await setLang(id, e, 'zh-HK')).status).toBe(204);
    expect(auth.count()).toBe(1);
  });

  it('a failing or refusing UniAuth does not break the change; the local value wins until UniAuth changes', async () => {
    const id = await person('loc-5@example.com');
    await env.DB.prepare("UPDATE users SET ua_locale = 'zh-TW', site_language = 'zh-TW' WHERE id = ?").bind(id).run();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const impl of [() => refuse('common.errNotFound', 404), () => Promise.reject(new Error('down'))]) {
      const auth = countingAuth({ setLocale: impl });
      expect((await setLang(id, mirrorEnv(auth.AUTH), 'en')).status).toBe(204);
      expect(auth.count('setLocale')).toBe(1);
      expect(await langs(id)).toEqual({ site_language: 'en', ua_locale: 'zh-TW' });
      await env.DB.prepare("UPDATE users SET site_language = 'zh-TW' WHERE id = ?").bind(id).run();
    }
    expect(warn).toHaveBeenCalled();
    // UniAuth still says zh-TW: a later sync does not put back what it said before; the app choice stays
    await env.DB.prepare("UPDATE users SET site_language = 'en' WHERE id = ?").bind(id).run();
    await applyStanding(env, { ...snap(id, { version: 1 }), user: au(id, 'loc-5@example.com', { locale: 'zh-TW' }) }, 'rpc');
    expect((await langs(id))!.site_language).toBe('en');
  });

  it('a passive report (no flag, as older clients send; or explicit not true) stores the local value but never calls setLocale', async () => {
    const id = await person('loc-7@example.com');
    const auth = countingAuth({ setLocale: () => answer({ locale: 'en', profileVersion: 1 }) });
    const e = mirrorEnv(auth.AUTH);
    const before = (await langs(id))!.ua_locale;
    expect((await setLang(id, e, 'en', false)).status).toBe(204);
    expect(auth.count()).toBe(0);
    expect(await langs(id)).toEqual({ site_language: 'en', ua_locale: before });
    for (const explicit of ['true', 1, false, null]) {
      expect((await req('/api/v1/auth/me/site-language', tokens.get(id)!, e, 'PUT', { language: 'zh-HK', explicit })).status).toBe(204);
    }
    expect(auth.count()).toBe(0);
    expect((await langs(id))!.site_language).toBe('zh-HK');
    // the same value chosen explicitly afterwards is not a change, so still no call; a different one is
    expect((await setLang(id, e, 'zh-HK')).status).toBe(204);
    expect(auth.count()).toBe(0);
    expect((await setLang(id, e, 'en')).status).toBe(204);
    expect(auth.count('setLocale')).toBe(1);
  });

  it('local mode and invalid input make no call', async () => {
    const id = await person('loc-6@example.com');
    const auth = countingAuth({ setLocale: () => answer({ locale: 'en', profileVersion: 1 }) });
    expect((await setLang(id, { AUTH: auth.AUTH, AUTH_BACKEND: 'local' }, 'en')).status).toBe(204);
    expect((await setLang(id, mirrorEnv(auth.AUTH), 'fr')).status).toBe(400);
    expect(auth.count()).toBe(0);
  });
});
