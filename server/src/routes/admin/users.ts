import { Hono } from 'hono';
import { inList } from '../../lib/sql';
import type { Context } from 'hono';
import { and, count, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { AppEnv } from '../../env';
import { disconnectUser } from '../../services/messaging/disconnect';
import { createDb, regionVerifications, regions, schools, staffManagedRegions, users, type Database, type User } from '../../db';
import { apiError, pagination, readJson } from '../../lib/http';
import { UNIAUTH_ADMIN_URL } from '../../lib/uniauth';
import { getRegion, liveVerification } from '../../lib/region';
import { requireAdmin } from '../../middleware/auth';
import { verificationExpiry } from '../../services/accounts/edu';
import { displayName } from '../../services/accounts/users';
import { probeSchoolMirror } from '../../services/accounts/schoolData';
import { uniauthEnabled } from '../../services/accounts/uniauth';
import { authorityShownFor, holdsStaffRoleOf, staffAuthorityToShow, type StaffAuthority } from '../../services/accounts/staffAuthority';
import { mirrorOfUser } from '../../services/accounts/standing';
import { mirrorMode } from '../../services/accounts/standingMode';
import { writeAudit } from '../../services/admin/audit';
import { localized, resolveLanguage } from '../../services/admin/i18n';
import { adminSchoolFilterId } from '../../services/admin/schoolCodes';
import { likeContains, notFound, regionExists, regionParam, scopeOf, uuidId } from '../../services/admin/scope';
import { schoolSearch } from './schools';

/**
 * Granting staff rights is admin-only (PATCH managers/<id>); the user
 * PATCH never accepts role / password.
 */
export const userRoutes = new Hono<AppEnv>();

const FORBIDDEN_USER_FIELDS = ['password', 'role'];

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

interface VerificationRow {
  userId: string;
  regionCode: string;
  schoolId: number | null;
  eduEmail: string | null;
  verifiedAt: string;
  schoolCode: string | null;
  schoolName: string | null;
  schoolTranslations: string | null;
}

/**
 * Each user's active verifications, limited to the regions in `scope` (a
 * region manager sees nothing of a user's standing in regions they do not
 * manage; null, an admin, sees every region).
 */
async function activeVerifications(db: Database, userIds: string[], scope: string[] | null): Promise<Map<string, VerificationRow[]>> {
  const out = new Map<string, VerificationRow[]>();
  if (!userIds.length) return out;
  const rows: VerificationRow[] = [];
  // D1 binds at most 100 parameters per statement.
  for (let i = 0; i < userIds.length; i += 90) {
    rows.push(
      ...(await db
        .select({
          userId: regionVerifications.userId,
          regionCode: regionVerifications.regionCode,
          schoolId: regionVerifications.schoolId,
          eduEmail: regionVerifications.eduEmail,
          verifiedAt: regionVerifications.verifiedAt,
          schoolCode: schools.code,
          schoolName: schools.name,
          schoolTranslations: schools.translations,
        })
        .from(regionVerifications)
        .leftJoin(schools, eq(schools.id, regionVerifications.schoolId))
        .where(and(inArray(regionVerifications.userId, userIds.slice(i, i + 90)), liveVerification()))),
    );
  }
  for (const r of rows) {
    if (scope !== null && !scope.includes(r.regionCode)) continue;
    const list = out.get(r.userId) ?? [];
    list.push(r);
    out.set(r.userId, list);
  }
  // Ordered by region code: the flat fields take the first row.
  for (const list of out.values()) list.sort((a, b) => (a.regionCode < b.regionCode ? -1 : a.regionCode > b.regionCode ? 1 : 0));
  return out;
}

/**
 * The regions each staff member manages, as a super admin ticked them on the
 * managers page — nothing to do with where they verified a school email.
 */
async function managedRegionsFor(db: Database, userIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < userIds.length; i += 90) {
    const rows = await db
      .select({ userId: staffManagedRegions.userId, code: staffManagedRegions.regionCode })
      .from(staffManagedRegions)
      .where(inArray(staffManagedRegions.userId, userIds.slice(i, i + 90)));
    for (const r of rows) out.set(r.userId, [...(out.get(r.userId) ?? []), r.code].sort());
  }
  return out;
}

function schoolLabel(v: VerificationRow, lang: string | null): string {
  if (v.schoolId === null || v.schoolName === null) return '';
  return lang ? localized(v.schoolTranslations, lang, 'name', v.schoolName) : v.schoolName;
}

/**
 * uniauth mode: each person's UniBooks authority from UniAuth, for display only. Mirror mode reads it off the rows the list already
 * holds (no call); legacy asks getStaffScopes, cached 60 s (none when it cannot answer). Local mode: empty.
 */
async function authoritiesFor(c: Context<AppEnv>, rows: readonly User[]): Promise<Map<string, StaffAuthority>> {
  const out = new Map<string, StaffAuthority>();
  if (!uniauthEnabled(c.env)) return out;
  if (mirrorMode(c.env)) {
    for (const u of rows) out.set(u.id, authorityShownFor(mirrorOfUser(u)));
    return out;
  }
  await Promise.all(
    [...new Set(rows.map((u) => u.id))].map(async (id) => {
      const a = await staffAuthorityToShow(c.env, id);
      if (a) out.set(id, a);
    }),
  );
  return out;
}

/** `role`/`managed_regions` are the local columns, or UniAuth's staff authority when one is given (uniauth mode). */
export function userJson(
  u: User,
  verifications: VerificationRow[],
  lang: string | null,
  managed: string[] = [],
  authority?: StaffAuthority,
) {
  const primary = verifications[0];
  const role = authority ? authority.role : u.role;
  const managedRegions = authority
    ? authority.role === 'staff'
      ? authority.managedRegions
      : authority.role === 'admin'
        ? null
        : []
    : u.role === 'admin'
      ? null
      : u.role === 'staff'
        ? managed
        : [];
  return {
    id: u.id,
    email: u.email,
    first_name: u.firstName,
    last_name: u.lastName,
    display_name: displayName(u.firstName, u.lastName),
    school: primary ? primary.schoolId : null,
    school_name: primary ? schoolLabel(primary, lang) : '',
    edu_email: primary ? primary.eduEmail : null,
    is_active: !!u.isActive,
    is_verified: verifications.length > 0,
    verified_at: primary ? primary.verifiedAt : null,
    created_at: u.createdAt,
    role,
    // A super admin manages every region (null); staff the ones ticked for them; others none.
    managed_regions: managedRegions,
    regions: verifications.map((v) => v.regionCode),
    verifications: verifications.map((v) => ({
      region: v.regionCode,
      school: v.schoolId,
      school_code: v.schoolCode ?? '',
      school_name: schoolLabel(v, lang),
      edu_email: v.eduEmail,
      verified_at: v.verifiedAt,
    })),
  };
}

async function serializeOne(c: Context<AppEnv>, db: Database, u: User) {
  await probeSchoolMirror(c.env, [u.id]);
  const [vs, managed, auth] = await Promise.all([
    activeVerifications(db, [u.id], await scopeOf(c)),
    managedRegionsFor(db, [u.id]),
    authoritiesFor(c, [u]),
  ]);
  return userJson(u, vs.get(u.id) ?? [], await resolveLanguage(c), managed.get(u.id), auth.get(u.id));
}

/** Users a region manager may see: verified (any state) in a managed region, or never verified anywhere. */
function userScope(scope: string[] | null): SQL | undefined {
  if (scope === null) return undefined;
  const noVerification = sql`NOT EXISTS (SELECT 1 FROM ${regionVerifications} rv WHERE rv.user_id = ${users.id})`;
  if (!scope.length) return noVerification;
  return sql`(${noVerification} OR EXISTS (SELECT 1 FROM ${regionVerifications} rv WHERE rv.user_id = ${users.id} AND rv.region_code IN (${sql.join(
    scope.map((s) => sql`${s}`),
    sql`, `,
  )})))`;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

userRoutes.get('/users', async (c) => {
  const db = createDb(c.env.DB);
  const page = pagination(c.req.url);
  const conds: (SQL | undefined)[] = [userScope(await scopeOf(c))];

  const q = c.req.query('q');
  if (q) {
    const like = likeContains(q);
    // Emails are searchable only by an admin who has chosen to see them.
    const byEmail =
      c.get('user')?.role === 'admin' && c.req.query('show_email') === 'true'
        ? sql`OR ${users.email} LIKE ${like} ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM ${regionVerifications} rv WHERE rv.user_id = ${users.id} AND rv.edu_email LIKE ${like} ESCAPE '\\')`
        : sql``;
    conds.push(sql`(
      ${users.id} LIKE ${like} ESCAPE '\\'
      OR ${users.firstName} LIKE ${like} ESCAPE '\\'
      OR ${users.lastName} LIKE ${like} ESCAPE '\\'
      ${byEmail}
      OR EXISTS (SELECT 1 FROM ${regionVerifications} rv JOIN ${schools} ON ${schools.id} = rv.school_id
                 WHERE rv.user_id = ${users.id} AND ${schoolSearch(q)})
    )`);
  }
  const isActive = c.req.query('is_active');
  if (isActive !== undefined) conds.push(eq(users.isActive, isActive.toLowerCase() === 'true' ? 1 : 0));
  // The managers page lists only accounts that hold admin rights. Under uniauth mode who holds them is UniAuth's: there is no
  // list to read here, so the page gets an empty one and the pointer to where roles are managed.
  if (c.req.query('role') === 'managers') {
    if (uniauthEnabled(c.env)) return c.json({ ...page.wrap([], 0), managed_by: 'uniauth', admin_url: UNIAUTH_ADMIN_URL });
    conds.push(inArray(users.role, ['staff', 'admin']));
  }
  const school = c.req.query('school');
  if (school) {
    const schoolId = await adminSchoolFilterId(db, (await getRegion(c))?.code ?? null, school);
    conds.push(sql`EXISTS (SELECT 1 FROM ${regionVerifications} rv WHERE rv.user_id = ${users.id} AND rv.school_id = ${schoolId ?? 0})`);
  }
  const region = regionParam(c);
  if (region) {
    conds.push(sql`(
      EXISTS (SELECT 1 FROM ${regionVerifications} rv WHERE rv.user_id = ${users.id} AND rv.region_code = ${region})
      OR NOT EXISTS (SELECT 1 FROM ${regionVerifications} rv WHERE rv.user_id = ${users.id})
    )`);
  }
  const where = and(...conds);
  const [{ n }] = await db.select({ n: count() }).from(users).where(where);
  const rows = await db
    .select()
    .from(users)
    .where(where)
    .orderBy(desc(users.createdAt), desc(users.id))
    .limit(page.limit)
    .offset(page.offset);
  await probeSchoolMirror(
    c.env,
    rows.map((u) => u.id),
  );
  const vs = await activeVerifications(
    db,
    rows.map((u) => u.id),
    await scopeOf(c),
  );
  const managed = await managedRegionsFor(
    db,
    rows.filter((u) => u.role === 'staff').map((u) => u.id),
  );
  const lang = await resolveLanguage(c);
  const auth = await authoritiesFor(c, rows);
  return c.json(
    page.wrap(
      rows.map((u) => userJson(u, vs.get(u.id) ?? [], lang, managed.get(u.id), auth.get(u.id))),
      n,
    ),
  );
});

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

async function loadUser(c: Context<AppEnv>, db: Database): Promise<User> {
  const id = uuidId(c.req.param('id'));
  const [row] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, id), userScope(await scopeOf(c))))
    .limit(1);
  if (!row) notFound();
  return row;
}

userRoutes.get('/users/:id', async (c) => {
  const db = createDb(c.env.DB);
  return c.json(await serializeOne(c, db, await loadUser(c, db)));
});

/** The verification row for (user, region), created as a manual one when missing. */
async function ensureVerification(db: Database, userId: string, regionCode: string, nowIso: string) {
  if (!(await regionExists(db, regionCode))) apiError(400, 'admin.errDatabaseIntegrity');
  const [existing] = await db
    .select()
    .from(regionVerifications)
    .where(and(eq(regionVerifications.userId, userId), eq(regionVerifications.regionCode, regionCode)))
    .limit(1);
  if (existing) return { row: existing, created: false };
  // An active row IS a verification, so a row created only to carry a
  // school starts inactive; `verified: true` activates it.
  const [row] = await db
    .insert(regionVerifications)
    .values({
      userId,
      regionCode,
      eduEmail: null,
      method: 'staff',
      isManualVerification: 1,
      verifiedAt: nowIso,
      isActive: 0,
      createdAt: nowIso,
    })
    .onConflictDoNothing()
    .returning();
  if (row) return { row, created: true };
  const [raced] = await db
    .select()
    .from(regionVerifications)
    .where(and(eq(regionVerifications.userId, userId), eq(regionVerifications.regionCode, regionCode)))
    .limit(1);
  if (!raced) apiError(400, 'admin.errDatabaseIntegrity');
  return { row: raced, created: false };
}

userRoutes.patch('/users/:id', async (c) => {
  const data = await readJson(c.req);
  if (FORBIDDEN_USER_FIELDS.some((f) => f in data)) apiError(400, 'admin.errForbiddenField');
  const db = createDb(c.env.DB);
  const instance = await loadUser(c, db);
  const me = c.get('user')!;
  const scope = await scopeOf(c);
  const changes: Record<string, unknown> = {};
  const now = new Date().toISOString();

  if (data.is_active === false && instance.id === me.id) apiError(400, 'admin.errSelfDisable');

  let newIsActive: number | undefined;
  if ('is_active' in data) {
    const value = data.is_active;
    if (typeof value !== 'boolean') apiError(400, 'admin.errInvalidField');
    if (!value) {
      // Staff accounts are not switched off from here. uniauth mode: who is staff is UniAuth's; if it cannot say, refuse.
      // Holding any role counts (a dormant one too), and not knowing counts as holding: the grace period does not decide this.
      const theirs = uniauthEnabled(c.env) ? await holdsStaffRoleOf(c.env, instance.id) : undefined;
      const isStaff = theirs === undefined ? instance.role === 'staff' || instance.role === 'admin' : theirs === null || theirs;
      if (isStaff) apiError(400, 'admin.errForbiddenField');
    }
    if (!!instance.isActive !== value) {
      // A sign-up not yet confirmed by email (no password, no Google link) or a
      // deleted account is never switched on from here: that would skip the
      // email check and keep the address from its real owner.
      if (value && ((!instance.passwordHash && !instance.googleId) || instance.deletedAt)) apiError(400, 'admin.errForbiddenField');
      // The account is global: a region manager may switch it only when every
      // region it is verified in is one they manage.
      if (scope !== null) {
        await probeSchoolMirror(c.env, [instance.id]); // an authorization filter: not on a stale copy
        const regionsOf = (
          await db
            .select({ code: regionVerifications.regionCode })
            .from(regionVerifications)
            .where(eq(regionVerifications.userId, instance.id))
        ).map((r) => r.code);
        if (!regionsOf.length || regionsOf.some((code) => !scope.includes(code))) apiError(403, 'admin.errRegionForbidden');
      }
      newIsActive = value ? 1 : 0;
      changes.is_active = value;
    }
  }

  // Verification and the school it names are UniAuth's under uniauth mode, and there is no RPC for a staff-made one:
  // changing them here would only write a copy that the next sync overwrites.
  if (uniauthEnabled(c.env) && ('school' in data || 'verified' in data)) apiError(409, 'admin.errSchoolDataAtUniauth');

  const regionFor = (): string => {
    const code = typeof data.region === 'string' ? data.region.trim().toUpperCase() : '';
    if (!code) apiError(400, 'admin.errMissingRegion');
    if (scope !== null && !scope.includes(code)) apiError(403, 'admin.errRegionForbidden');
    return code;
  };

  let schoolUpdate: { regionCode: string; schoolId: number | null } | undefined;
  if ('school' in data) {
    const raw = data.school;
    const regionCode = regionFor();
    let newSchoolId: number | null = null;
    if (raw !== null) {
      const id = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(id)) apiError(400, 'admin.errInvalidField');
      // The school of a region's verification is one of that region's schools.
      const [s] = await db.select({ id: schools.id, regionCode: schools.regionCode }).from(schools).where(eq(schools.id, id)).limit(1);
      if (!s || s.regionCode !== regionCode) apiError(400, 'admin.errInvalidField');
      newSchoolId = s.id;
    }
    schoolUpdate = { regionCode, schoolId: newSchoolId };
  }

  let verifiedUpdate: { regionCode: string; value: boolean } | undefined;
  if ('verified' in data) {
    if (typeof data.verified !== 'boolean') apiError(400, 'admin.errInvalidField');
    verifiedUpdate = { regionCode: regionFor(), value: data.verified };
  }

  if (newIsActive !== undefined) {
    await db.update(users).set({ isActive: newIsActive, updatedAt: now }).where(eq(users.id, instance.id));
    if (!newIsActive) await disconnectUser(c.env, instance.id);
  }
  if (schoolUpdate) {
    const { row } = await ensureVerification(db, instance.id, schoolUpdate.regionCode, now);
    if (row.schoolId !== schoolUpdate.schoolId) {
      await db.update(regionVerifications).set({ schoolId: schoolUpdate.schoolId }).where(eq(regionVerifications.id, row.id));
      changes.school = schoolUpdate.schoolId;
    }
  }
  if (verifiedUpdate) {
    const { row } = await ensureVerification(db, instance.id, verifiedUpdate.regionCode, now);
    // A lapsed row is not verified either: verifying it starts a fresh two years.
    const live = !!row.isActive && (!row.expiresAt || row.expiresAt > now);
    if (verifiedUpdate.value && !live) {
      await db
        .update(regionVerifications)
        .set({ isActive: 1, verifiedAt: now, expiresAt: verificationExpiry(now), isManualVerification: 1, method: 'staff' })
        .where(eq(regionVerifications.id, row.id));
      changes.verified_at = now;
    } else if (!verifiedUpdate.value && row.isActive) {
      await db.update(regionVerifications).set({ isActive: 0 }).where(eq(regionVerifications.id, row.id));
      changes.verified_at = null;
    }
  }

  await writeAudit(
    db,
    {
      actorId: me.id,
      kind: 'admin.user_updated',
      meta: { target_user_id: instance.id, changes },
      targetType: 'user',
      targetId: instance.id,
    },
    c,
  );
  const [fresh] = await db.select().from(users).where(eq(users.id, instance.id)).limit(1);
  return c.json(await serializeOne(c, db, fresh));
});

// ---------------------------------------------------------------------------
// Managers (admin only)
// ---------------------------------------------------------------------------

userRoutes.patch('/managers/:id', requireAdmin(), async (c) => {
  // uniauth mode: roles and regions are granted at UniAuth (its admin app); a local edit would change nothing real, so none is made.
  if (uniauthEnabled(c.env)) apiError(409, 'admin.errRolesAtUniauth', { admin_url: UNIAUTH_ADMIN_URL });
  const db = createDb(c.env.DB);
  const id = uuidId(c.req.param('id'));
  const [target] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  if (!target) notFound();
  const data = await readJson(c.req);
  const me = c.get('user')!;
  const metaChanges: Record<string, unknown> = {};
  let hasChanges = false;

  let newRole: User['role'] | undefined;
  if ('role' in data) {
    const v = data.role;
    if (v !== 'staff' && v !== 'user') apiError(400, 'admin.errInvalidField');
    if (target.role !== v) {
      // Admin accounts are neither granted nor revoked here.
      if (target.role === 'admin') apiError(400, 'admin.errForbiddenField');
      newRole = v;
    }
  }
  let newRegions: string[] | undefined;
  if ('managed_regions' in data) {
    const v = data.managed_regions;
    if (!Array.isArray(v)) apiError(400, 'admin.errInvalidField');
    // Region codes are stored upper-case ('TW'); a lower-case one must not be dropped as unknown.
    const codes = v.filter((x): x is string => typeof x === 'string').map((x) => x.toUpperCase());
    newRegions = codes.length
      ? (await db.select({ code: regions.code }).from(regions).where(inList(regions.code, codes))).map((r) => r.code)
      : [];
  }

  const writes: Parameters<Database['batch']>[0][number][] = [];
  if (newRole) {
    writes.push(db.update(users).set({ role: newRole, updatedAt: new Date().toISOString() }).where(eq(users.id, target.id)));
    hasChanges = true;
    metaChanges.role = newRole;
    // Losing admin rights takes the regions with them: granting them again starts afresh.
    if (newRole === 'user' && newRegions === undefined) newRegions = [];
  }
  if (newRegions) {
    writes.push(db.delete(staffManagedRegions).where(eq(staffManagedRegions.userId, target.id)));
    if (newRegions.length) {
      writes.push(db.insert(staffManagedRegions).values(newRegions.map((code) => ({ userId: target.id, regionCode: code }))));
    }
    hasChanges = true;
    metaChanges.managed_regions = data.managed_regions;
  }
  if (writes.length) await db.batch(writes as [(typeof writes)[0], ...typeof writes]);
  if (hasChanges) {
    await writeAudit(
      db,
      {
        actorId: me.id,
        kind: 'admin.manager_toggled',
        meta: { target_user_id: target.id, changes: metaChanges },
        targetType: 'user',
        targetId: target.id,
      },
      c,
    );
  }
  const [fresh] = await db.select().from(users).where(eq(users.id, target.id)).limit(1);
  // Serialized without a request context: names unlocalized. Admins only, so every region.
  const [vs, managed] = await Promise.all([activeVerifications(db, [fresh.id], null), managedRegionsFor(db, [fresh.id])]);
  return c.json(userJson(fresh, vs.get(fresh.id) ?? [], null, managed.get(fresh.id)));
});
