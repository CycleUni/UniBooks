import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetStaffCache } from '../../src/services/accounts/staffAuthority';
import { _resetStandingCache } from '../../src/services/accounts/uniauthStanding';
import { _resetStandingState } from '../../src/services/accounts/standing';
import { _resetSchoolThrottles } from '../../src/services/accounts/schoolData';
import { createUser, login, seedReference } from './helpers';
import {
  accessFor,
  ADMIN_STAFF,
  answer,
  countingAuth,
  legacyEnv,
  LOCK,
  mirrorEnv,
  mirrorRow,
  refuse,
  req,
  seedMirror,
  snap,
  TW_STAFF,
} from './standing-helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;

beforeEach(async () => {
  _resetStaffCache();
  _resetStandingCache();
  _resetStandingState();
  _resetSchoolThrottles();
  await seedReference();
  await env.DB.prepare('DELETE FROM ua_state').run();
});
afterEach(() => vi.restoreAllMocks());

/** A person signed in locally (a session of this product), with a mirror row as of `ageMs` ago. */
async function person(email: string, over: Parameters<typeof snap>[1] = {}, ageMs = 0) {
  const id = await createUser(email);
  await seedMirror(id, snap(id, over), Date.now() - ageMs);
  return { id, token: await accessFor(id), ...(await login(email)), email };
}

describe('the request path makes no UniAuth call (UA_STANDING=mirror)', () => {
  const paths = ['/api/v1/auth/me', '/api/v1/auth/me/notifications', '/api/v1/listings', '/api/v1/admin/users', '/api/v1/admin/regions'];

  it('ordinary people, staff and anonymous visitors: 100 requests each, the binding is never called', async () => {
    const plain = await person('plain@example.com');
    const staff = await person('staff@example.com', { staff: ADMIN_STAFF });
    const auth = countingAuth(); // any call is an error and is counted
    const e = mirrorEnv(auth.AUTH);
    const statuses: Record<string, number[]> = { plain: [], staff: [], anon: [] };
    for (let i = 0; i < 20; i++) {
      for (const p of paths) {
        statuses.plain.push((await req(p, plain.token, e)).status);
        statuses.staff.push((await req(p, staff.token, e)).status);
        statuses.anon.push((await req(p, null, e)).status);
      }
    }
    expect(auth.count()).toBe(0);
    expect(new Set(statuses.staff)).toEqual(new Set([200]));
    expect(statuses.plain.filter((s) => s === 200).length).toBe(60); // /me, /me/notifications, /listings; the admin routes are 403
    expect(new Set(statuses.plain.filter((s) => s !== 200))).toEqual(new Set([403]));
    expect(statuses.anon.filter((s) => s === 401).length).toBeGreaterThan(0);
  });

  it('measured: the same traffic under legacy asks UniAuth on the request path; under mirror it does not', async () => {
    const plain = await person('m-plain@example.com');
    const staff = await person('m-staff@example.com', { staff: ADMIN_STAFF });
    const impl = {
      checkSession: () => answer({ status: 'ok', tokenVersion: 0, consentsOutdated: false }),
      getStaffScopes: (i: { userId: string }) =>
        answer({ roles: [], permissions: i.userId === staff.id ? { 'unibooks.admin': { global: true, regions: [], schools: [] } } : {} }),
      getSchoolStatus: (i: { userId: string }) =>
        answer({ userId: i.userId, promptedAt: null, declared: [], verifications: [], studentIdRequests: [] }),
      getSchoolStatuses: () => answer({}),
    };
    const traffic = async (e: ReturnType<typeof mirrorEnv>) => {
      for (let pass = 0; pass < 10; pass++) {
        for (const p of paths) {
          for (const t of [plain.token, staff.token]) await req(p, t, e);
        }
      }
    };
    const legacy = countingAuth(impl);
    await traffic(legacyEnv(legacy.AUTH, { UA_STANDING_SAMPLE: '0' }));
    _resetStaffCache();
    _resetStandingCache();
    const mirror = countingAuth(impl);
    await traffic(mirrorEnv(mirror.AUTH));
    // Recorded for the report: ten passes over five routes for two people (100 requests), caches of the old path warm after the first.
    // Measured when this was written: legacy=56 (getStaffScopes, checkSession, getSchoolStatus) for 100 requests, mirror=0.
    expect(mirror.count()).toBe(0);
    expect(legacy.count()).toBeGreaterThan(40);
  });

  it('local mode: the ua_* columns are not read and the binding is not called, whatever UA_STANDING says', async () => {
    const id = await createUser('local@example.com');
    await seedMirror(id, snap(id, { status: 'locked', restriction: LOCK, version: 3 }));
    const token = await accessFor(id);
    const auth = countingAuth();
    for (const e of [
      { AUTH_BACKEND: 'local', AUTH: auth.AUTH },
      { AUTH_BACKEND: 'local', UA_STANDING: 'mirror', AUTH: auth.AUTH },
    ]) {
      expect((await req('/api/v1/auth/me/notifications', token, e)).status).toBe(200);
    }
    expect(auth.count()).toBe(0);
  });
});

describe('a lock', () => {
  it('refuses with 403 and what the person may be told; a security lock shows no public note', async () => {
    const ban = await person('ban@example.com', { status: 'locked', restriction: LOCK });
    const sec = await person('sec@example.com', {
      status: 'locked',
      restriction: { kind: 'security_lock', reasonCode: 'security', publicNote: 'leaked internal text', expiresAt: null, appealUrl: null },
    });
    const e = mirrorEnv(countingAuth().AUTH);
    const res = await req('/api/v1/auth/me/notifications', ban.token, e);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'auth.errAccountDisabled', restriction: { ...LOCK } } });
    const res2 = await req('/api/v1/auth/me', sec.token, e); // exempt from the terms gate, not from the lock
    expect(res2.status).toBe(403);
    expect(((await res2.json()) as { error: { restriction: { publicNote: unknown } } }).error.restriction.publicNote).toBeNull();
  });

  it('holds however old the row is and however broken UniAuth is: a failed call never clears it', async () => {
    const p = await person('old-lock@example.com', { status: 'locked', restriction: LOCK }, 30 * 24 * HOUR);
    const auth = countingAuth({ getStanding: () => refuse() });
    const res = await req('/api/v1/auth/me/notifications', p.token, mirrorEnv(auth.AUTH));
    expect(res.status).toBe(403);
    expect(auth.count('getStanding')).toBe(1); // it tried to confirm, failed, and the lock stood
  });

  it("a suspension ends by this Worker's clock with no event; staff powers come back only with the next snapshot", async () => {
    const until = Date.now() + 10 * MIN;
    const p = await person('susp@example.com', {
      status: 'locked',
      restriction: { kind: 'suspension', reasonCode: 'tos', publicNote: 'cool off', expiresAt: until, appealUrl: null },
    });
    const e = mirrorEnv(countingAuth().AUTH);
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(403);
    const t = vi.spyOn(Date, 'now');
    t.mockReturnValue(until + 1);
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(200);
  });

  it('deleted at UniAuth: 401 and the refresh tokens end', async () => {
    const p = await person('deleted@example.com', { status: 'deleted' });
    const e = mirrorEnv(countingAuth().AUTH);
    const res = await req('/api/v1/auth/me/notifications', p.token, e);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'auth.errAccountDisabled' } });
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ? AND rotated_at IS NULL')
        .bind(p.id)
        .first<{ n: number }>())!.n,
    ).toBe(0);
  });

  it('a locally switched-off account is refused too; platform and local denials are a union', async () => {
    const ok = countingAuth();
    const e = mirrorEnv(ok.AUTH);
    const off = await person('off@example.com');
    await env.DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(off.id).run();
    expect((await req('/api/v1/auth/me/notifications', off.token, e)).status).toBe(401);

    // Locked at UniAuth AND switched off here; UniAuth then unlocks: the local switch-off still holds.
    const both = await person('both@example.com', { status: 'locked', restriction: LOCK, version: 2 });
    await env.DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(both.id).run();
    expect((await req('/api/v1/auth/me/notifications', both.token, e)).status).toBe(401);
    await seedMirror(both.id, snap(both.id, { version: 3 }));
    expect((await req('/api/v1/auth/me/notifications', both.token, e)).status).toBe(401);
    await env.DB.prepare('UPDATE users SET is_active = 1 WHERE id = ?').bind(both.id).run();
    expect((await req('/api/v1/auth/me/notifications', both.token, e)).status).toBe(200);
  });
});

describe('staff powers from the mirror', () => {
  it('admin and region staff get their reach; the local role column grants nothing', async () => {
    const admin = await person('a@example.com', { staff: ADMIN_STAFF });
    const region = await person('r@example.com', { staff: TW_STAFF });
    const localAdmin = await createUser('la@example.com', { role: 'admin' });
    await seedMirror(localAdmin, snap(localAdmin));
    const e = mirrorEnv(countingAuth().AUTH);
    expect((await req('/api/v1/admin/regions', admin.token, e)).status).toBe(200);
    expect((await req('/api/v1/admin/regions', region.token, e)).status).toBe(403);
    expect((await req('/api/v1/admin/users', region.token, e)).status).toBe(200);
    expect((await req('/api/v1/admin/users', await accessFor(localAdmin), e)).status).toBe(403);
    const me = (await (await req('/api/v1/auth/me', region.token, e)).json()) as { role: string; managed_regions: string[] };
    expect(me).toMatchObject({ role: 'staff', managed_regions: ['TW'] });
  });

  it('dormant roles (no passkey yet) give no power, and the account stays usable', async () => {
    const p = await person('dormant@example.com', { staff: { roles: [], permissions: {}, dormant: true } });
    const e = mirrorEnv(countingAuth().AUTH);
    expect((await req('/api/v1/admin/users', p.token, e)).status).toBe(403);
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(200);
    // A dormant person with leftover role data in the row is still not staff.
    await seedMirror(p.id, snap(p.id, { staff: { ...ADMIN_STAFF, dormant: true }, version: 2 }));
    expect((await req('/api/v1/admin/users', p.token, e)).status).toBe(403);
  });

  it('the people on the admin lists show their roles from the rows already read, without a call', async () => {
    const root = await person('root@example.com', { staff: ADMIN_STAFF });
    const staffer = await person('lister@example.com', { staff: TW_STAFF });
    const auth = countingAuth();
    const res = await req(`/api/v1/admin/users/${staffer.id}`, root.token, mirrorEnv(auth.AUTH));
    expect(await res.json()).toMatchObject({ role: 'staff', managed_regions: ['TW'] });
    expect(auth.count()).toBe(0);
  });

  it('a staff account (dormant too) cannot be switched off from here; one never synced cannot either', async () => {
    const root = await person('root2@example.com', { staff: ADMIN_STAFF });
    const dormant = await person('dormant2@example.com', { staff: { roles: [], permissions: {}, dormant: true } });
    const plain = await person('plain2@example.com');
    const unknown = await createUser('unknown@example.com'); // never synced
    const e = mirrorEnv(countingAuth({ getStanding: () => refuse() }).AUTH);
    const off = (id: string) => req(`/api/v1/admin/users/${id}`, root.token, e, 'PATCH', { is_active: false });
    expect((await off(dormant.id)).status).toBe(400);
    expect((await off(unknown)).status).toBe(400);
    expect((await off(plain.id)).status).toBe(200);
  });
});

describe('the row is confirmed when it is old, and an outage is bounded', () => {
  it('a row never confirmed or older than 30 minutes costs one getStanding for any number of concurrent requests', async () => {
    const stale = await person('stale@example.com', { staff: ADMIN_STAFF }, 31 * MIN);
    const fresh = await person('fresh@example.com', { staff: ADMIN_STAFF }, 29 * MIN);
    const never = await createUser('never@example.com');
    const auth = countingAuth({
      getStanding: (i: { userId: string }) => answer({ ...snap(i.userId, { version: 5, staff: ADMIN_STAFF }), user: undefined }),
    });
    const e = mirrorEnv(auth.AUTH);
    const rs = await Promise.all(Array.from({ length: 10 }, () => req('/api/v1/admin/regions', stale.token, e)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(auth.count('getStanding')).toBe(1);
    await req('/api/v1/auth/me/notifications', stale.token, e); // confirmed now
    await req('/api/v1/auth/me/notifications', fresh.token, e);
    expect(auth.count('getStanding')).toBe(1);
    await req('/api/v1/auth/me/notifications', await accessFor(never), e);
    expect(auth.count('getStanding')).toBe(2);
    expect(await mirrorRow(stale.id)).toMatchObject({ ua_version: 5 });
  });

  it('after a failed call this isolate does not ask again for a while: an outage is not one RPC per request', async () => {
    const p = await person('storm@example.com', {}, 2 * HOUR);
    const auth = countingAuth({ getStanding: () => refuse('common.errUnavailable', 503) });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 12; i++) expect((await req('/api/v1/auth/me/notifications', p.token, mirrorEnv(auth.AUTH))).status).toBe(200);
    expect(auth.count('getStanding')).toBe(1);
  });

  it('grace: UniAuth down, staff powers last 6 hours from the last confirmation and then drop; everything else stays open', async () => {
    const e = mirrorEnv(countingAuth({ getStanding: () => refuse() }).AUTH);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const within = await person('in-grace@example.com', { staff: ADMIN_STAFF }, 5 * HOUR);
    const past = await person('past-grace@example.com', { staff: ADMIN_STAFF }, 7 * HOUR);
    expect((await req('/api/v1/admin/regions', within.token, e)).status).toBe(200);
    expect((await req('/api/v1/admin/regions', past.token, e)).status).toBe(403);
    expect((await req('/api/v1/auth/me/notifications', past.token, e)).status).toBe(200);
    expect(((await (await req('/api/v1/auth/me', past.token, e)).json()) as { role: string }).role).toBe('user');
    // New sign-ins carry their own standing and are not held back by the outage (covered in the sign-in tests).
  });

  it("terms the row says are outdated are confirmed once; accepting at UniAuth's own page (no event) lets the person through", async () => {
    const p = await person('terms@example.com', {
      terms: {
        accepted: { cycleuni: 'v1', unibooks: 'v1' },
        current: { cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v1', publishedAt: 1 } },
      },
    });
    const auth = countingAuth({
      getStanding: (i: { userId: string }) =>
        answer(
          snap(i.userId, {
            version: 9,
            terms: {
              accepted: { cycleuni: 'v1', unibooks: 'v2' },
              current: { cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v2', publishedAt: 2 } },
            },
          }),
        ),
    });
    const e = mirrorEnv(auth.AUTH);
    // consent.changed told us unibooks is at v2; the person accepted it at UniAuth's page, which sends no event.
    await env.DB.prepare("INSERT OR REPLACE INTO ua_state (key, value, updated_at) VALUES ('terms', ?, 1)")
      .bind(JSON.stringify({ cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v2', publishedAt: 2 } }))
      .run();
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(200);
    expect(auth.count('getStanding')).toBe(1);
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(200);
    expect(auth.count('getStanding')).toBe(1); // accepted now: no more calls
  });

  it('terms still outdated after the check: 403 auth.errTermsRequired; /auth/me and the terms routes are exempt and need no call', async () => {
    const p = await person('terms2@example.com');
    await env.DB.prepare("INSERT OR REPLACE INTO ua_state (key, value, updated_at) VALUES ('terms', ?, 1)")
      .bind(JSON.stringify({ cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v2', publishedAt: 2 } }))
      .run();
    const auth = countingAuth({
      getStanding: (i: { userId: string }) =>
        answer(
          snap(i.userId, {
            version: 2,
            terms: {
              accepted: { cycleuni: 'v1', unibooks: null },
              current: { cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v2', publishedAt: 2 } },
            },
          }),
        ),
    });
    const e = mirrorEnv(auth.AUTH);
    const res = await req('/api/v1/auth/me/notifications', p.token, e);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'auth.errTermsRequired' } });
    auth.reset();
    expect((await req('/api/v1/auth/me', p.token, e)).status).toBe(200);
    expect(auth.count()).toBe(0);
  });

  it('terms: accepting through the app writes the new standing through, so the next request needs no call', async () => {
    const p = await person('accept@example.com');
    await env.DB.prepare("INSERT OR REPLACE INTO ua_state (key, value, updated_at) VALUES ('terms', ?, 1)")
      .bind(JSON.stringify({ cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v2', publishedAt: 2 } }))
      .run();
    await env.DB.prepare('UPDATE users SET ua_terms = ? WHERE id = ?')
      .bind(JSON.stringify({ cycleuni: 'v1', unibooks: null }), p.id)
      .run();
    const auth = countingAuth({
      getStanding: (i: { userId: string }) =>
        answer(
          snap(i.userId, {
            version: 2,
            terms: {
              accepted: { cycleuni: 'v1', unibooks: null },
              current: { cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v2', publishedAt: 2 } },
            },
          }),
        ),
      acceptConsents: (i: { userId: string }) =>
        answer({
          missing: [],
          standing: snap(i.userId, {
            version: 3,
            terms: {
              accepted: { cycleuni: 'v1', unibooks: 'v2' },
              current: { cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v2', publishedAt: 2 } },
            },
          }),
        }),
    });
    const e = mirrorEnv(auth.AUTH);
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(403);
    const accepted = await req('/api/v1/auth/terms', p.token, e, 'POST', { documents: [{ document: 'unibooks', version: 'v2' }] });
    expect(accepted.status).toBe(200);
    auth.reset();
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(200);
    expect(auth.count()).toBe(0);
  });
});

describe('refresh asks UniAuth once and settles what events may have missed', () => {
  const rotate = (refresh: string, e: ReturnType<typeof mirrorEnv>) => req('/api/v1/auth/refresh', null, e, 'POST', { refresh });
  const live = async (id: string) =>
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ? AND rotated_at IS NULL')
      .bind(id)
      .first<{ n: number }>())!.n;

  it('a lock whose event was lost: the refresh is refused with the restriction, the sessions end, and the next request is refused', async () => {
    const p = await person('lost@example.com');
    const auth = countingAuth({
      getStanding: (i: { userId: string }) => answer(snap(i.userId, { version: 4, status: 'locked', restriction: LOCK, tokenVersion: 1 })),
    });
    const e = mirrorEnv(auth.AUTH);
    const res = await rotate(p.refresh, e);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'auth.errAccountDisabled', restriction: { ...LOCK } } });
    expect(auth.count('getStanding')).toBe(1);
    expect(await live(p.id)).toBe(0);
    expect((await req('/api/v1/auth/me/notifications', p.token, e)).status).toBe(403);
  });

  it('a good answer rotates, makes one call and brings the mirror up to date', async () => {
    const p = await person('rot@example.com');
    const auth = countingAuth({ getStanding: (i: { userId: string }) => answer(snap(i.userId, { version: 8, staff: TW_STAFF })) });
    const res = await rotate(p.refresh, mirrorEnv(auth.AUTH));
    expect(res.status).toBe(200);
    expect(auth.count()).toBe(1);
    expect(await mirrorRow(p.id)).toMatchObject({ ua_version: 8 });
  });

  it("UniAuth's tokenVersion going up (a password change) ends the sessions here", async () => {
    const p = await person('pw@example.com', { tokenVersion: 0 });
    const auth = countingAuth({ getStanding: (i: { userId: string }) => answer(snap(i.userId, { version: 2, tokenVersion: 1 })) });
    expect((await rotate(p.refresh, mirrorEnv(auth.AUTH))).status).toBe(403);
    expect(await live(p.id)).toBe(0);
  });

  it('UniAuth cannot answer: an ordinary refresh goes through; a known lock still refuses', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const down = countingAuth({ getStanding: () => refuse() });
    const ok = await person('down-ok@example.com');
    expect((await rotate(ok.refresh, mirrorEnv(down.AUTH))).status).toBe(200);
    _resetStandingState();
    const locked = await person('down-lock@example.com', { status: 'locked', restriction: LOCK });
    expect((await rotate(locked.refresh, mirrorEnv(down.AUTH))).status).toBe(403);
  });

  it('a lost event is recovered within an access-token lifetime: no event, then refresh, then the lock is in force', async () => {
    const p = await person('recover@example.com');
    const e0 = mirrorEnv(countingAuth().AUTH);
    expect((await req('/api/v1/auth/me/notifications', p.token, e0)).status).toBe(200);
    const auth = countingAuth({
      getStanding: (i: { userId: string }) => answer(snap(i.userId, { version: 2, status: 'locked', restriction: LOCK, tokenVersion: 1 })),
    });
    expect((await req('/api/v1/auth/me/notifications', p.token, mirrorEnv(auth.AUTH))).status).toBe(200); // not yet known here
    expect((await rotate(p.refresh, mirrorEnv(auth.AUTH))).status).toBe(403);
    expect((await req('/api/v1/auth/me/notifications', p.token, mirrorEnv(auth.AUTH))).status).toBe(403);
  });
});

describe('legacy mode (UA_STANDING unset) keeps the old path authoritative, and compares on a sample', () => {
  it('a request still asks checkSession; a mirror that disagrees is logged, never acted on', async () => {
    const p = await person('shadow@example.com', { status: 'locked', restriction: LOCK });
    const auth = countingAuth({
      checkSession: () => answer({ status: 'ok', tokenVersion: 0, consentsOutdated: false }),
      getStaffScopes: () => answer({ roles: [], permissions: {} }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await req('/api/v1/auth/me/notifications', p.token, legacyEnv(auth.AUTH, { UA_STANDING_SAMPLE: '1' }));
    expect(res.status).toBe(200);
    expect(auth.count('checkSession')).toBe(1);
    expect(warn.mock.calls.some((c) => c[0] === '[standing] mismatch' && String(c[2]).includes('denied legacy=false mirror=true'))).toBe(
      true,
    );
  });

  it('a mirror that agrees is silent, and without a sample nothing is compared', async () => {
    const p = await person('shadow2@example.com');
    const auth = countingAuth({
      checkSession: () => answer({ status: 'ok', tokenVersion: 0, consentsOutdated: false }),
      getStaffScopes: () => answer({ roles: [], permissions: {} }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await req('/api/v1/auth/me/notifications', p.token, legacyEnv(auth.AUTH, { UA_STANDING_SAMPLE: '1' }));
    await req('/api/v1/auth/me/notifications', p.token, legacyEnv(auth.AUTH, { UA_STANDING_SAMPLE: '0' }));
    expect(warn.mock.calls.filter((c) => c[0] === '[standing] mismatch')).toHaveLength(0);
  });

  it('a staff difference is reported', async () => {
    const p = await person('shadow3@example.com', { staff: TW_STAFF });
    const auth = countingAuth({
      checkSession: () => answer({ status: 'ok', tokenVersion: 0, consentsOutdated: false }),
      getStaffScopes: () => answer({ roles: [], permissions: { 'unibooks.admin': { global: true, regions: [], schools: [] } } }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await req('/api/v1/auth/me/notifications', p.token, legacyEnv(auth.AUTH, { UA_STANDING_SAMPLE: '1' }));
    expect(warn.mock.calls.some((c) => c[0] === '[standing] mismatch' && String(c[2]).includes('staff legacy=admin'))).toBe(true);
  });
});
