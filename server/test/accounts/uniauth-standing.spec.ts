import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetStaffCache } from '../../src/services/accounts/staffAuthority';
import { _resetStandingCache } from '../../src/services/accounts/uniauthStanding';
import {
  applyCurrentTerms,
  applyStanding,
  decide,
  publicRestriction,
  rowToMirror,
  STANDING_GRACE_MS,
  _resetStandingState,
  type Mirror,
} from '../../src/services/accounts/standing';
import { _resetSchoolThrottles } from '../../src/services/accounts/schoolData';
import { createUser, seedReference } from './helpers';
import { ADMIN_STAFF, countWrites, LOCK, mirrorRow, seedMirror, snap, TW_STAFF } from './standing-helpers';

const HOUR = 3_600_000;

const base: Mirror = {
  userId: 'u',
  version: 1,
  checkedAt: 1_000_000,
  status: 'ok',
  restrictedUntil: null,
  restriction: null,
  staff: { roles: [], permissions: {}, dormant: false },
  accepted: { cycleuni: 'v1', unibooks: 'v1' },
  termsCurrent: { cycleuni: { version: 'v1', publishedAt: 1 }, unibooks: { version: 'v1', publishedAt: 1 } },
  tokenVersion: 0,
};

beforeEach(async () => {
  _resetStaffCache();
  _resetStandingCache();
  _resetStandingState();
  _resetSchoolThrottles();
  await seedReference();
  await env.DB.prepare('DELETE FROM ua_state').run();
});
afterEach(() => vi.restoreAllMocks());

describe('decide (the pure verdict of a mirror row)', () => {
  const now = base.checkedAt! + HOUR;

  it('a lock holds whatever the age of the row, and lapses only by its own end', () => {
    const locked: Mirror = { ...base, status: 'locked', restriction: LOCK, restrictedUntil: null };
    expect(decide({ ...locked, checkedAt: null }, now).restriction).toMatchObject({ kind: 'ban', reasonCode: 'spam' });
    expect(decide({ ...locked, checkedAt: now - 365 * 24 * HOUR }, now).restriction).not.toBeNull();
    const suspended: Mirror = {
      ...locked,
      restriction: { ...LOCK, kind: 'suspension', expiresAt: now + 1000 },
      restrictedUntil: now + 1000,
    };
    expect(decide(suspended, now).restriction).not.toBeNull();
    expect(decide(suspended, now + 1000).restriction).toBeNull(); // by the local clock, with no event
  });

  it('a security lock never carries a public note, a ban does', () => {
    expect(publicRestriction({ ...LOCK, kind: 'security_lock', publicNote: 'internal slip' }).publicNote).toBeNull();
    expect(publicRestriction(LOCK).publicNote).toBe('Selling spam.');
    const m: Mirror = { ...base, status: 'locked', restriction: { ...LOCK, kind: 'security_lock', publicNote: 'x' } };
    expect(decide(m, now).restriction?.publicNote).toBeNull();
  });

  it('deleted is gone', () => {
    expect(decide({ ...base, status: 'deleted' }, now).gone).toBe(true);
  });

  it('staff powers need a confirmation within 6 hours, roles, and no dormancy', () => {
    const staff: Mirror = { ...base, staff: ADMIN_STAFF };
    const t = staff.checkedAt!;
    expect(decide(staff, t + 5 * HOUR).staffActive).toBe(true);
    expect(decide(staff, t + STANDING_GRACE_MS).staffActive).toBe(true);
    expect(decide(staff, t + 6 * HOUR + 1).staffActive).toBe(false);
    expect(decide({ ...staff, checkedAt: null }, t).staffActive).toBe(false);
    expect(decide({ ...staff, staff: { ...ADMIN_STAFF, dormant: true } }, t).staffActive).toBe(false);
    expect(decide({ ...staff, staff: { roles: [], permissions: {}, dormant: false } }, t).staffActive).toBe(false);
    expect(decide({ ...staff, status: 'locked', restriction: LOCK }, t).staffActive).toBe(false);
  });

  it('terms are outdated only when the current version is known and not the accepted one', () => {
    expect(decide(base, now).termsOutdated).toBe(false);
    expect(
      decide({ ...base, termsCurrent: { ...base.termsCurrent, unibooks: { version: 'v2', publishedAt: 2 } } }, now).termsOutdated,
    ).toBe(true);
    expect(decide({ ...base, accepted: { cycleuni: 'v1', unibooks: null } }, now).termsOutdated).toBe(true);
    expect(decide({ ...base, termsCurrent: null }, now).termsOutdated).toBe(false); // nothing known yet: open
  });
});

describe('applyStanding: ordering, duplicates, the version gate', () => {
  it('a late older snapshot does not undo a newer one, in either arrival order', async () => {
    const id = await createUser('order@example.com');
    await applyStanding(env, snap(id, { version: 6, status: 'locked', restriction: LOCK, tokenVersion: 1 }), 'event');
    const late = await applyStanding(env, snap(id, { version: 5 }), 'event');
    expect(late.applied).toBe(false);
    expect(await mirrorRow(id)).toMatchObject({ ua_version: 6, ua_status: 'locked' });

    const other = await createUser('order2@example.com');
    await applyStanding(env, snap(other, { version: 5 }), 'event');
    await applyStanding(env, snap(other, { version: 6, status: 'locked', restriction: LOCK }), 'event');
    expect(await mirrorRow(other)).toMatchObject({ ua_version: 6, ua_status: 'locked' });
  });

  it('a repeated event is a no-op; an RPC answer may repeat the version it already holds', async () => {
    const id = await createUser('dup@example.com');
    const s = snap(id, { version: 3, staff: TW_STAFF });
    expect((await applyStanding(env, s, 'event')).applied).toBe(true);
    expect((await applyStanding(env, s, 'event')).applied).toBe(false);
    expect((await applyStanding(env, s, 'rpc')).applied).toBe(true);
    expect((await mirrorRow(id))!.ua_checked_at).toEqual(expect.any(Number));
  });

  it('a duplicate writes no row (school rows included)', async () => {
    const id = await createUser('nowrite@example.com');
    const s = snap(id, {
      version: 2,
      school: {
        promptedAt: 1_700_000_000_000,
        declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: 1_700_000_000_000 }],
        verifications: [
          {
            id: 'v',
            regionCode: 'TW',
            schoolId: 'TW-NTU',
            method: 'email',
            verifiedAt: 1_700_000_000_000,
            lastReverifiedAt: null,
            expiresAt: null,
            active: true,
            live: true,
          },
        ],
      },
    });
    await applyStanding(env, s, 'event');
    // Same facts again through the RPC path (the gate lets it in): the version row and the confirmation time, no school or terms row.
    expect(await countWrites((e) => applyStanding(e, { ...s }, 'rpc'))).toBe(2);
    // The same event again: the gate stops it before any write.
    expect(await countWrites((e) => applyStanding(e, s, 'event'))).toBe(0);
  });

  it('tokenVersion moves forward by MAX even when the snapshot is stale; the first sync is not a raise', async () => {
    const id = await createUser('token@example.com');
    expect((await applyStanding(env, snap(id, { version: 6, tokenVersion: 2 }), 'event')).tokenRaised).toBe(false);
    const stale = await applyStanding(env, snap(id, { version: 5, tokenVersion: 4 }), 'event');
    expect(stale).toMatchObject({ applied: false, tokenRaised: true });
    expect(await mirrorRow(id)).toMatchObject({ ua_version: 6, ua_token_version: 4 });
    expect((await applyStanding(env, snap(id, { version: 7, tokenVersion: 3 }), 'event')).tokenRaised).toBe(false); // never down
    expect((await mirrorRow(id))!.ua_token_version).toBe(4);
  });

  it('an event for somebody with no row here is ignored', async () => {
    expect(await applyStanding(env, snap('never-signed-in', { version: 1 }), 'event')).toEqual({
      exists: false,
      applied: false,
      tokenRaised: false,
    });
  });

  it('deleted and unknown always apply', async () => {
    const id = await createUser('gone@example.com');
    await applyStanding(env, snap(id, { version: 9 }), 'event');
    await applyStanding(env, snap(id, { version: 0, status: 'not_found' }), 'rpc');
    expect(await mirrorRow(id)).toMatchObject({ ua_status: 'deleted' });
  });

  it('school mirror: snapshot data lands in the join tables without touching the campus address or student number', async () => {
    const id = await createUser('school@example.com');
    await env.DB.prepare(
      `INSERT INTO region_verifications (user_id, region_code, school_id, edu_email, method, student_number, verified_at, is_active, created_at)
       VALUES (?, 'TW', 1, 'me@ntu.edu.tw', 'email', NULL, '2026-01-01T00:00:00.000Z', 1, '2026-01-01T00:00:00.000Z')`,
    )
      .bind(id)
      .run();
    await applyStanding(
      env,
      snap(id, {
        version: 2,
        school: {
          promptedAt: null,
          declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: Date.parse('2026-02-01T00:00:00.000Z') }],
          verifications: [
            {
              id: 'v',
              regionCode: 'TW',
              schoolId: 'TW-NTU',
              method: 'email',
              verifiedAt: Date.parse('2026-01-01T00:00:00.000Z'),
              lastReverifiedAt: null,
              expiresAt: Date.parse('2028-01-01T00:00:00.000Z'),
              active: true,
              live: true,
            },
          ],
        },
      }),
      'event',
    );
    const v = await env.DB.prepare('SELECT edu_email, is_active, expires_at FROM region_verifications WHERE user_id = ?').bind(id).first();
    expect(v).toEqual({ edu_email: 'me@ntu.edu.tw', is_active: 1, expires_at: '2028-01-01T00:00:00.000Z' });
    expect(await env.DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ?').bind(id).first()).toEqual({ school_id: 1 });
    // An older snapshot cannot take it away.
    await applyStanding(env, snap(id, { version: 1 }), 'event');
    expect(await env.DB.prepare('SELECT is_active FROM region_verifications WHERE user_id = ?').bind(id).first()).toEqual({ is_active: 1 });
    // A newer one that no longer lists it deactivates the verification and drops the declaration.
    await applyStanding(env, snap(id, { version: 3 }), 'event');
    expect(await env.DB.prepare('SELECT is_active FROM region_verifications WHERE user_id = ?').bind(id).first()).toEqual({ is_active: 0 });
    expect(await env.DB.prepare('SELECT count(*) AS n FROM user_schools WHERE user_id = ?').bind(id).first()).toEqual({ n: 0 });
  });
});

describe('the platform terms in force (ua_state)', () => {
  it('the newer publishedAt wins whatever the arrival order; an event without publishedAt counts as the latest word', async () => {
    await applyCurrentTerms(env, { document: 'unibooks', version: 'v3', publishedAt: 3000 });
    await applyCurrentTerms(env, { document: 'unibooks', version: 'v2', publishedAt: 2000 }); // late and older
    const read = async () =>
      JSON.parse((await env.DB.prepare("SELECT value FROM ua_state WHERE key = 'terms'").first<{ value: string }>())!.value);
    expect(await read()).toEqual({ unibooks: { version: 'v3', publishedAt: 3000 } });
    await applyCurrentTerms(env, { document: 'cycleuni', version: 'v9' }); // legacy shape
    expect((await read()).cycleuni.version).toBe('v9');
  });

  it('a snapshot brings the current versions in; older ones do not push them back', async () => {
    const id = await createUser('terms-state@example.com');
    await applyStanding(env, snap(id, { version: 1 }), 'event');
    await applyStanding(
      env,
      snap(id, { version: 2, terms: { accepted: {}, current: { unibooks: { version: 'v0', publishedAt: 1 } } } }),
      'event',
    );
    const value = JSON.parse((await env.DB.prepare("SELECT value FROM ua_state WHERE key = 'terms'").first<{ value: string }>())!.value);
    expect(value.unibooks).toEqual({ version: 'v1', publishedAt: 1000 });
  });
});

describe('rowToMirror', () => {
  it('reads what seedMirror wrote, null for a row never synced', async () => {
    const id = await createUser('row@example.com');
    const row = (await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<Record<string, unknown>>()) as Record<
      string,
      unknown
    >;
    expect(rowToMirror(id, { ...row, terms_current: null } as never)).toMatchObject({
      version: null,
      status: null,
      checkedAt: null,
      staff: null,
    });
    await seedMirror(id, snap(id, { version: 4, staff: TW_STAFF }));
    const after = (await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<Record<string, unknown>>()) as Record<
      string,
      unknown
    >;
    expect(rowToMirror(id, { ...after, terms_current: null } as never)).toMatchObject({
      version: 4,
      status: 'ok',
      staff: { dormant: false },
    });
  });
});
