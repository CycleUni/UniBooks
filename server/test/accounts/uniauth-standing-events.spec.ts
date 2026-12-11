import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UniAuthUser } from '../../src/lib/uniauth';
import { _resetStaffCache } from '../../src/services/accounts/staffAuthority';
import { _resetStandingCache } from '../../src/services/accounts/uniauthStanding';
import { _resetStandingState } from '../../src/services/accounts/standing';
import { _resetSchoolThrottles } from '../../src/services/accounts/schoolData';
import { signToken } from '../../src/lib/jwt';
import { createUser, login, seedReference, sessionOf } from './helpers';
import {
  accessFor,
  ADMIN_STAFF,
  answer,
  countingAuth,
  deliver,
  legacyEnv,
  LOCK,
  mirrorEnv,
  mirrorRow,
  refuse,
  req,
  seedMirror,
  snap,
} from './standing-helpers';

beforeEach(async () => {
  _resetStaffCache();
  _resetStandingCache();
  _resetStandingState();
  _resetSchoolThrottles();
  await seedReference();
  await env.DB.prepare('DELETE FROM ua_state').run();
});
afterEach(() => vi.restoreAllMocks());

const live = async (id: string) =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ? AND rotated_at IS NULL')
    .bind(id)
    .first<{ n: number }>())!.n;

async function person(email: string, over: Parameters<typeof snap>[1] = {}) {
  const id = await createUser(email);
  await seedMirror(id, snap(id, { version: 1, ...over }));
  return { id, token: await accessFor(id), ...(await login(email)) };
}

describe('events (UA_STANDING=mirror)', () => {
  it('lock, duplicate, late older, unlock: the next request follows, nothing is asked, and only a raised tokenVersion ends the sessions', async () => {
    const p = await person('ev@example.com');
    const auth = countingAuth();
    const e = mirrorEnv(auth.AUTH);
    const locked = snap(p.id, { version: 5, status: 'locked', restriction: LOCK, tokenVersion: 1 });
    expect((await deliver(e, { type: 'account.locked', userId: p.id, standing: locked })).acked).toHaveLength(1);
    expect(await live(p.id)).toBe(0);
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(403);
    await deliver(e, { type: 'account.locked', userId: p.id, standing: locked }); // the queue delivers it again
    await deliver(e, { type: 'sanction.created', userId: p.id, sanctionId: 's', kind: 'ban', standing: snap(p.id, { version: 4 }) }); // late and older
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(403);
    await deliver(e, { type: 'account.unlocked', userId: p.id, standing: snap(p.id, { version: 6, tokenVersion: 1 }) });
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(200);
    expect(auth.count()).toBe(0);
    expect(await mirrorRow(p.id)).toMatchObject({ ua_version: 6, ua_status: 'ok' });
  });

  it('arriving in the wrong order gives the same result: the newer snapshot already holds the lock', async () => {
    const a = await person('o1@example.com');
    const b = await person('o2@example.com');
    const e = mirrorEnv(countingAuth().AUTH);
    const v5 = (id: string) => snap(id, { version: 5, status: 'locked', restriction: LOCK, tokenVersion: 1 });
    const v6 = (id: string) => snap(id, { version: 6, status: 'locked', restriction: LOCK, tokenVersion: 1, staff: ADMIN_STAFF });
    await deliver(
      e,
      { type: 'account.locked', userId: a.id, standing: v5(a.id) },
      { type: 'staff.changed', userId: a.id, product: 'unibooks', standing: v6(a.id) },
    );
    await deliver(
      e,
      { type: 'staff.changed', userId: b.id, product: 'unibooks', standing: v6(b.id) },
      { type: 'account.locked', userId: b.id, standing: v5(b.id) },
    );
    for (const id of [a.id, b.id]) expect(await mirrorRow(id)).toMatchObject({ ua_version: 6, ua_status: 'locked' });
  });

  it('staff.changed and standing.changed move the roles; a first passkey (dormant to active) takes effect at once', async () => {
    const p = await person('staffev@example.com', { staff: { roles: [], permissions: {}, dormant: true } });
    const e = mirrorEnv(countingAuth().AUTH);
    expect((await req('/api/v1/admin/regions', p.token, e)).status).toBe(403);
    await deliver(e, {
      type: 'standing.changed',
      userId: p.id,
      reason: 'passkey',
      standing: snap(p.id, { version: 2, staff: ADMIN_STAFF }),
    });
    expect((await req('/api/v1/admin/regions', p.token, e)).status).toBe(200);
    await deliver(e, { type: 'staff.changed', userId: p.id, product: 'unibooks', standing: snap(p.id, { version: 3 }) });
    expect((await req('/api/v1/admin/regions', p.token, e)).status).toBe(403);
  });

  it('school events apply the snapshot: no getSchoolStatus read', async () => {
    const p = await person('schoolev@example.com');
    const auth = countingAuth();
    await deliver(mirrorEnv(auth.AUTH), {
      type: 'school.declared',
      userId: p.id,
      regionCode: 'TW',
      schoolId: 'TW-NTU',
      standing: snap(p.id, {
        version: 2,
        school: { promptedAt: null, declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: 1_700_000_000_000 }], verifications: [] },
      }),
    });
    expect(auth.count()).toBe(0);
    expect(await env.DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ?').bind(p.id).first()).toEqual({ school_id: 1 });
  });

  it('an event for somebody who never signed in here is acked and changes nothing', async () => {
    const r = await deliver(mirrorEnv(countingAuth().AUTH), {
      type: 'account.locked',
      userId: 'nobody',
      standing: snap('nobody', { version: 2, status: 'locked', restriction: LOCK }),
    });
    expect(r.acked).toHaveLength(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'nobody'").first()).toEqual({ n: 0 });
  });

  it('consent.changed: the newer publishedAt wins; the person is then asked once and let through when they had accepted', async () => {
    const p = await person('consent@example.com');
    const auth = countingAuth({ getStanding: (i: { userId: string }) => answer(snap(i.userId, { version: 2 })) });
    const e = mirrorEnv(auth.AUTH);
    await deliver(e, { type: 'consent.changed', document: 'unibooks', version: 'v3', publishedAt: 3000 });
    await deliver(e, { type: 'consent.changed', document: 'unibooks', version: 'v2', publishedAt: 2000 });
    const stored = JSON.parse((await env.DB.prepare("SELECT value FROM ua_state WHERE key = 'terms'").first<{ value: string }>())!.value);
    expect(stored.unibooks.version).toBe('v3');
    // v3 is current and the row says v1 was accepted: one check; UniAuth's answer says v1 is still the accepted one: blocked.
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(403);
    expect(auth.count('getStanding')).toBe(1);
  });

  it('only a merge or a deletion is marked by eventId; snapshot events need no mark', async () => {
    const p = await person('mark@example.com');
    const e = mirrorEnv(countingAuth().AUTH);
    const ev = { type: 'standing.changed' as const, userId: p.id, reason: 'resync' as const, standing: snap(p.id, { version: 2 }) };
    const sets = vi.spyOn(env.KV, 'put');
    await deliver(e, ev);
    expect(sets).not.toHaveBeenCalled();
  });

  it('account.deleted still empties the row and ends the sessions', async () => {
    const p = await person('del@example.com');
    await deliver(mirrorEnv(countingAuth().AUTH), {
      type: 'account.deleted',
      userId: p.id,
      standing: snap(p.id, { version: 3, status: 'deleted' }),
    });
    expect(await live(p.id)).toBe(0);
  });

  describe('legacy shapes (an older UniAuth, or UniAuth on UA_STANDING=legacy)', () => {
    it('an event without a standing is a signal: in mirror mode getStanding is asked and applied', async () => {
      const p = await person('old-shape@example.com');
      const auth = countingAuth({
        getStanding: (i: { userId: string }) =>
          answer(snap(i.userId, { version: 4, status: 'locked', restriction: LOCK, tokenVersion: 1 })),
      });
      const e = mirrorEnv(auth.AUTH);
      const r = await deliver(e, { type: 'account.locked', userId: p.id });
      expect(r.acked).toHaveLength(1);
      expect(auth.count('getStanding')).toBe(1);
      expect(await mirrorRow(p.id)).toMatchObject({ ua_status: 'locked', ua_version: 4 });
      expect(await live(p.id)).toBe(0);
    });

    it('...and when UniAuth cannot answer the message is retried, not lost', async () => {
      const p = await person('old-retry@example.com');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await deliver(mirrorEnv(countingAuth({ getStanding: () => refuse() }).AUTH), {
        type: 'staff.changed',
        userId: p.id,
        product: 'unibooks',
      });
      expect(r.retried).toHaveLength(1);
    });

    it('legacy mode: an event with a standing is applied to the mirror and the old handling still runs (cache dropped, lock ends the sessions)', async () => {
      const p = await person('legacy-ev@example.com');
      const auth = countingAuth({
        checkSession: () => answer({ status: 'ok', tokenVersion: 0, consentsOutdated: false }),
        getStaffScopes: () => answer({ roles: [], permissions: {} }),
      });
      const e = legacyEnv(auth.AUTH, { UA_STANDING_SAMPLE: '0' });
      await deliver(e, {
        type: 'account.locked',
        userId: p.id,
        standing: snap(p.id, { version: 5, status: 'locked', restriction: LOCK, tokenVersion: 1 }),
      });
      expect(await mirrorRow(p.id)).toMatchObject({ ua_status: 'locked', ua_version: 5 });
      expect(await live(p.id)).toBe(0);
      // The old path still decides: its answer is "ok", so the person is let in.
      expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(200);
    });

    it('legacy mode: an event without a standing behaves exactly as before and asks nothing new', async () => {
      const p = await person('legacy-old@example.com');
      const auth = countingAuth();
      await deliver(legacyEnv(auth.AUTH), { type: 'account.locked', userId: p.id });
      expect(auth.count()).toBe(0);
      expect(await live(p.id)).toBe(0);
    });
  });
});

describe('sign-in carries the standing', () => {
  const au = (id: string, email: string, over: Partial<UniAuthUser> = {}): UniAuthUser => ({
    id,
    email,
    emailVerified: true,
    username: null,
    displayName: 'Ua Person',
    givenName: 'Ua',
    familyName: 'Person',
    avatarUrl: null,
    locale: 'en',
    tokenVersion: 0,
    profileVersion: 1,
    hasPassword: true,
    passkeyRequired: false,
    ...over,
  });
  const creds = { email: 'ua-in@example.com', password: 'whatever-pw', cf_turnstile_response: 'tok' };

  it('a first sign-in creates the row with its standing: the first request needs no call; no sessions are ended for a first sync', async () => {
    const auth = countingAuth({
      signInWithPassword: () =>
        answer({ user: au('ua-in-1', creds.email), standing: snap('ua-in-1', { version: 3, tokenVersion: 7, staff: ADMIN_STAFF }) }),
    });
    const e = mirrorEnv(auth.AUTH);
    const res = await req('/api/v1/auth/login', null, e, 'POST', creds);
    expect(res.status).toBe(200);
    expect(await mirrorRow('ua-in-1')).toMatchObject({ ua_version: 3, ua_token_version: 7, ua_status: 'ok' });
    auth.reset();
    const { access } = sessionOf(res);
    expect((await req('/api/v1/admin/regions', access, e)).status).toBe(200);
    expect(auth.count()).toBe(0);
    expect(await live('ua-in-1')).toBe(1);
  });

  it("a higher tokenVersion at sign-in ends the person's other sessions here before the new one starts", async () => {
    const old = await person('ua-in-2@example.com');
    await env.DB.prepare('UPDATE users SET ua_token_version = 1 WHERE id = ?').bind(old.id).run();
    const auth = countingAuth({
      signInWithPassword: () =>
        answer({ user: au(old.id, 'ua-in-2@example.com', { tokenVersion: 2 }), standing: snap(old.id, { version: 4, tokenVersion: 2 }) }),
    });
    const res = await req('/api/v1/auth/login', null, mirrorEnv(auth.AUTH), 'POST', { ...creds, email: 'ua-in-2@example.com' });
    expect(res.status).toBe(200);
    expect(await live(old.id)).toBe(1); // only the new session
  });

  it('a result without a standing (an older UniAuth) still signs in; the first request then confirms the row', async () => {
    const auth = countingAuth({
      signInWithPassword: () => answer({ user: au('ua-in-3', 'ua-in-3@example.com') }),
      getStanding: (i: { userId: string }) => answer(snap(i.userId, { version: 1 })),
    });
    const e = mirrorEnv(auth.AUTH);
    const res = await req('/api/v1/auth/login', null, e, 'POST', { ...creds, email: 'ua-in-3@example.com' });
    expect(res.status).toBe(200);
    expect((await req('/api/v1/auth/me/notifications', sessionOf(res).access, e)).status).toBe(200);
    expect(auth.count('getStanding')).toBe(1);
  });

  it('a sanction refuses the sign-in: auth.errAccountRestricted becomes the restriction the app shows, with no note for a security lock', async () => {
    const flat = {
      kind: 'ban',
      reasonCode: 'fraud',
      publicNote: 'Fake listings.',
      expiresAt: null,
      appealUrl: 'https://cycleuni.com/appeal',
    };
    const e = mirrorEnv(countingAuth({ signInWithPassword: () => refuse('auth.errAccountRestricted', 403) }).AUTH);
    expect((await req('/api/v1/auth/login', null, e, 'POST', creds)).status).toBe(403);

    const withExtra = (extra: Record<string, unknown>) =>
      mirrorEnv(countingAuth({ signInWithPassword: () => ({ ok: false, code: 'auth.errAccountRestricted', status: 403, extra }) }).AUTH);
    const ban = await req('/api/v1/auth/login', null, withExtra(flat), 'POST', creds);
    expect(ban.status).toBe(403);
    expect(await ban.json()).toEqual({ error: { code: 'auth.errAccountRestricted', restriction: flat } });
    const sec = await req('/api/v1/auth/login', null, withExtra({ ...flat, kind: 'security_lock', reasonCode: 'security' }), 'POST', creds);
    expect(((await sec.json()) as { error: { restriction: { publicNote: unknown } } }).error.restriction.publicNote).toBeNull();
  });

  it('a staff passkey requirement reaches the app as its own code', async () => {
    const e = mirrorEnv(countingAuth({ signInWithPassword: () => refuse('auth.errSecondFactorRequired', 403) }).AUTH);
    const res = await req('/api/v1/auth/login', null, e, 'POST', creds);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'auth.errSecondFactorRequired' } });
  });
});

describe("the person's own actions write through", () => {
  it("registering the first passkey wakes the roles up and, UniAuth having raised tokenVersion, ends this product's sessions", async () => {
    const p = await person('pk@example.com', { staff: { roles: [], permissions: {}, dormant: true } });
    await env.DB.prepare('UPDATE users SET ua_token_version = 0 WHERE id = ?').bind(p.id).run();
    const auth = countingAuth({
      verifyPasskeyRegistration: (i: { userId: string }) =>
        answer({ id: 'pk1', name: 'Key', standing: snap(i.userId, { version: 2, tokenVersion: 1, staff: ADMIN_STAFF }) }),
    });
    const e = mirrorEnv(auth.AUTH);
    const recent = await signToken('access', { user_id: p.id, auth_time: Math.floor(Date.now() / 1000) }, env);
    const res = await req(
      '/api/v1/auth/passkeys/register/verify',
      recent,
      e,
      'POST',
      { challenge_id: 'c', response: { id: 'x' }, name: 'Key' },
      { Origin: 'http://x' },
    );
    expect([200, 201]).toContain(res.status);
    expect(await mirrorRow(p.id)).toMatchObject({ ua_version: 2, ua_token_version: 1 });
    expect(await live(p.id)).toBe(0);
  });
});
