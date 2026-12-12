/**
 * School data under AUTH_BACKEND=uniauth: the person's school e-mail verification, student-ID verification and declared
 * school belong to UniAuth (docs/uniauth-school-data.md). UniBooks keeps only its trust POLICY (schools.requires_verification,
 * allows_student_id_verification, who may sell) and reads the facts through the RPC.
 *
 * Why there is still a local copy ("mirror"): region_verifications and user_schools (and users.school_prompted_at) are what
 * the SQL joins read, and a join cannot call an RPC: seller badges on a page of listings, orders and chats with their
 * schools, the admin user filters (the region-manager scope is an authorization filter), school counts, stats, the
 * waitlist. In uniauth mode UniBooks never decides anything into these tables; they are overwritten from UniAuth's answer:
 *   - syncSchoolMirror: a getSchoolStatus answer replaces the user's rows (own screens, write-through after an RPC, events).
 *   - probeSchoolMirror: a batch getSchoolStatuses answer for the users of a page is compared with the mirror; only users
 *     that drifted (a missed event, an expiry change) cost a full getSchoolStatus. Isolate-memory throttle, one minute.
 * The mirror never holds a student number request or an image: those are read from UniAuth, uncached, when needed.
 *
 * School ids: UniAuth's are `<REGION>-<CODE>` (TW-NTU), UniBooks' schools.id is an integer. There is no stored column: the
 * UniAuth id is derived from region_code + code (the convention the UniAuth import tool uses) and mapped back through
 * every school row, inactive ones included (a verification outlives its school).
 */
import type { Env } from '../../env';
import type { UniAuthSchoolBrief, UniAuthSchoolMethod, UniAuthSchoolStatus } from '../../lib/uniauth';
import { mirrorMode } from './standingMode';

/** Same test as services/accounts/uniauth.ts, repeated so this module stays free of an import cycle with users.ts and region.ts. */
const uniauthEnabled = (env: Env): boolean => env.AUTH_BACKEND === 'uniauth';

export const authSchoolId = (regionCode: string, code: string): string => `${regionCode.trim().toUpperCase()}-${code.trim().toUpperCase()}`;

const iso = (ms: number | null | undefined): string | null => (typeof ms === 'number' ? new Date(ms).toISOString() : null);

// ----------------------------------------------------------------- school id mapping --

interface SchoolIds {
  toLocal: Map<string, number>;
  toAuth: Map<number, string>;
  at: number;
}
const MAP_TTL_MS = 60_000;
let schoolIds: SchoolIds | null = null;

async function loadSchoolIds(env: Env): Promise<SchoolIds> {
  if (schoolIds && Date.now() - schoolIds.at < MAP_TTL_MS) return schoolIds;
  const { results } = await env.DB.prepare('SELECT id, region_code, code FROM schools').all<{
    id: number;
    region_code: string;
    code: string;
  }>();
  const toLocal = new Map<string, number>();
  const toAuth = new Map<number, string>();
  for (const r of results) {
    const id = authSchoolId(r.region_code, r.code);
    toLocal.set(id, r.id);
    toAuth.set(r.id, id);
  }
  schoolIds = { toLocal, toAuth, at: Date.now() };
  return schoolIds;
}

/** UniBooks' integer school id for a UniAuth id, null when this product has no such school row. */
export async function localSchoolId(env: Env, authId: string): Promise<number | null> {
  return (await loadSchoolIds(env)).toLocal.get(authId.toUpperCase()) ?? null;
}

/** UniAuth's id of a UniBooks school, null when the row is unknown. */
export async function authIdOfSchool(env: Env, id: number): Promise<string | null> {
  return (await loadSchoolIds(env)).toAuth.get(id) ?? null;
}

/** Forget the cached mapping (after an admin adds, renames or merges schools; tests). */
export function invalidateSchoolIds(): void {
  schoolIds = null;
}

// ------------------------------------------------------------------------ the mirror --

/**
 * `school.pii_cleared`: UniAuth wiped this person's school e-mail and student number on verifications that had been inactive (unbound,
 * revoked, expired) for 90 days. Make the mirror say the same, in one UPDATE on the (user_id, region_code) index: the address and the
 * number of every row that is inactive or past its expiry go to NULL; rows and their status stay. A live verification keeps its copy
 * (UniAuth still holds it). Setting NULL again changes nothing, so a re-delivery, an unknown user or a user without such rows is a no-op.
 * No RPC. Returns the number of rows changed. Throws on a database failure (the queue retries).
 */
export async function clearSchoolPii(env: Env, userId: string): Promise<number> {
  const res = await env.DB.prepare(
    `UPDATE region_verifications SET edu_email = NULL, student_number = NULL
     WHERE user_id = ?1 AND (edu_email IS NOT NULL OR student_number IS NOT NULL)
       AND (is_active = 0 OR (expires_at IS NOT NULL AND expires_at < ?2))`,
  )
    .bind(userId, new Date().toISOString())
    .run();
  return res.meta.changes ?? 0;
}

/** What the mirror is built from. `eduEmail` / `studentNumber` absent (a standing snapshot does not carry them): the columns are kept as they are. */
export interface SchoolFacts {
  promptedAt: number | null;
  declared: { regionCode: string; schoolId: string; updatedAt: number }[];
  verifications: {
    regionCode: string;
    schoolId: string;
    method: UniAuthSchoolMethod;
    verifiedAt: number;
    lastReverifiedAt: number | null;
    expiresAt: number | null;
    active: boolean;
    eduEmail?: string | null;
    studentNumber?: string | null;
  }[];
}

/**
 * The version gate of a standing snapshot (docs/11 §7.1): every statement applies only while the user's `ua_version` is below
 * `below` (NULL counts as below). An event is strict (below = its version); an RPC answer may repeat the version it already holds
 * (below = version + 1). The `users` update of the standing comes last in its batch, so every statement here sees the old version.
 */
export interface VersionGate {
  below: number;
}

const gateSql = (g: VersionGate | undefined): string =>
  g ? ` AND EXISTS (SELECT 1 FROM users g WHERE g.id = ?1 AND (g.ua_version IS NULL OR g.ua_version < ${Math.trunc(g.below)}))` : '';

/**
 * The statements that make the user's mirror rows say what `s` says. Unchanged rows are not written (the upserts and the
 * clean-up statements only touch a row that differs), so applying the same facts again costs reads but no writes. Rows for
 * schools this product has no row for are skipped.
 */
export async function schoolMirrorStatements(env: Env, userId: string, s: SchoolFacts, gate?: VersionGate): Promise<D1PreparedStatement[]> {
  const ids = await loadSchoolIds(env);
  const now = new Date().toISOString();
  const g = gateSql(gate);
  const stmts: D1PreparedStatement[] = [];
  const verifiedRegions: string[] = [];
  for (const v of s.verifications) {
    const schoolId = ids.toLocal.get(v.schoolId.toUpperCase());
    if (schoolId === undefined) continue;
    const region = v.regionCode.toUpperCase();
    verifiedRegions.push(region);
    const carried = v.eduEmail !== undefined;
    const email = v.eduEmail ? v.eduEmail.toLowerCase() : null;
    // UniAuth owns who holds an address: an older local row with it (legacy, another user) gives it up.
    if (email) {
      stmts.push(
        env.DB.prepare(
          `UPDATE region_verifications SET edu_email = NULL WHERE edu_email = ?2 AND NOT (user_id = ?1 AND region_code = ?3)${g}`,
        ).bind(userId, email, region),
      );
    }
    // An address or number that is not carried goes only when the method it belonged to changes.
    const identity = carried
      ? 'edu_email = excluded.edu_email, student_number = excluded.student_number,'
      : `edu_email = CASE WHEN region_verifications.method IS NOT excluded.method THEN NULL ELSE region_verifications.edu_email END,
         student_number = CASE WHEN region_verifications.method IS NOT excluded.method THEN NULL ELSE region_verifications.student_number END,`;
    const identityDiffers = carried
      ? 'OR region_verifications.edu_email IS NOT excluded.edu_email OR region_verifications.student_number IS NOT excluded.student_number'
      : '';
    stmts.push(
      env.DB.prepare(
        `INSERT INTO region_verifications
           (user_id, region_code, school_id, edu_email, method, student_number, is_manual_verification, verified_at, last_reverified_at, expires_at, is_active, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM regions WHERE code = ?2)${g}
         ON CONFLICT (user_id, region_code) DO UPDATE SET
           school_id = excluded.school_id, ${identity} method = excluded.method,
           is_manual_verification = excluded.is_manual_verification,
           verified_at = excluded.verified_at, last_reverified_at = excluded.last_reverified_at,
           expires_at = excluded.expires_at, is_active = excluded.is_active
         WHERE region_verifications.school_id IS NOT excluded.school_id OR region_verifications.method IS NOT excluded.method
           OR region_verifications.is_manual_verification IS NOT excluded.is_manual_verification
           OR region_verifications.verified_at IS NOT excluded.verified_at
           OR region_verifications.last_reverified_at IS NOT excluded.last_reverified_at
           OR region_verifications.expires_at IS NOT excluded.expires_at OR region_verifications.is_active IS NOT excluded.is_active
           ${identityDiffers}`,
      ).bind(
        userId,
        region,
        schoolId,
        email,
        v.method,
        v.studentNumber ?? null,
        v.method === 'student_id' || v.method === 'staff' ? 1 : 0,
        iso(v.verifiedAt),
        iso(v.lastReverifiedAt),
        iso(v.expiresAt),
        v.active ? 1 : 0,
        now,
      ),
    );
  }
  stmts.push(
    env.DB.prepare(
      `UPDATE region_verifications SET is_active = 0 WHERE user_id = ?1 AND is_active = 1 AND region_code NOT IN (SELECT value FROM json_each(?2))${g}`,
    ).bind(userId, JSON.stringify(verifiedRegions)),
  );
  const declaredRegions: string[] = [];
  for (const d of s.declared) {
    const schoolId = ids.toLocal.get(d.schoolId.toUpperCase());
    if (schoolId === undefined) continue;
    const region = d.regionCode.toUpperCase();
    declaredRegions.push(region);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?4 WHERE EXISTS (SELECT 1 FROM regions WHERE code = ?2)${g}
         ON CONFLICT (user_id, region_code) DO UPDATE SET school_id = excluded.school_id, updated_at = excluded.updated_at
         WHERE user_schools.school_id IS NOT excluded.school_id OR user_schools.updated_at IS NOT excluded.updated_at`,
      ).bind(userId, region, schoolId, iso(d.updatedAt) ?? now),
    );
  }
  stmts.push(
    env.DB.prepare(`DELETE FROM user_schools WHERE user_id = ?1 AND region_code NOT IN (SELECT value FROM json_each(?2))${g}`).bind(
      userId,
      JSON.stringify(declaredRegions),
    ),
  );
  if (s.promptedAt !== null) {
    stmts.push(
      env.DB.prepare(`UPDATE users SET school_prompted_at = ?2 WHERE id = ?1 AND school_prompted_at IS NOT ?2${g}`).bind(
        userId,
        iso(s.promptedAt),
      ),
    );
  }
  return stmts;
}

/** Replace the user's mirror rows with what UniAuth says (getSchoolStatus: the own screens, write-through after an RPC). */
export async function syncSchoolMirror(env: Env, userId: string, s: UniAuthSchoolStatus): Promise<void> {
  await env.DB.batch(await schoolMirrorStatements(env, userId, s));
}

const recent = new Map<string, number>();
const COALESCE_MAX = 5000;

/**
 * Read the user's status at UniAuth (uncached: the answer after an e-mail confirmation on UniAuth's page, a review or an
 * unbinding must be current) and write it through to the mirror. With `coalesceMs`, a read made that recently is not repeated (returns null: the mirror is current).
 */
export async function refreshSchoolMirror(env: Env, userId: string, coalesceMs = 0): Promise<UniAuthSchoolStatus | null> {
  if (!uniauthEnabled(env) || !env.AUTH) return null;
  if (coalesceMs > 0 && Date.now() - (recent.get(userId) ?? 0) < coalesceMs) return null;
  const r = await env.AUTH.getSchoolStatus({ userId });
  if (!r.ok) return null;
  await syncSchoolMirror(env, userId, r.data);
  if (recent.size > COALESCE_MAX) recent.clear();
  recent.set(userId, Date.now());
  markSchoolFresh(userId);
  return r.data;
}

/** A refresh that never throws and never blocks a read when UniAuth is down: the mirror answers, as of the last event. */
export async function refreshSchoolMirrorSoft(env: Env, userId: string, coalesceMs = 0): Promise<void> {
  try {
    await refreshSchoolMirror(env, userId, coalesceMs);
  } catch (e) {
    console.error('[school] refresh failed, serving the mirror', e instanceof Error ? e.message : 'unknown');
  }
}

// ------------------------------------------------------------------- batch reconcile --

const PROBE_TTL_MS = 60_000;
const PROBE_MAX_TRACKED = 5000;
const PROBE_DRIFT_CAP = 10;
const probed = new Map<string, number>();

interface MirrorRow {
  user_id: string;
  kind: 'v' | 'd';
  region_code: string;
  school_id: number;
  expires_at: string | null;
}

/** The comparable shape of what is live for a user: from UniAuth's brief, and from the mirror. */
async function briefKeys(env: Env, b: UniAuthSchoolBrief | undefined): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!b) return keys;
  const ids = await loadSchoolIds(env);
  const now = Date.now();
  for (const v of b.verifications) {
    if (v.expiresAt !== null && v.expiresAt <= now) continue;
    const id = ids.toLocal.get(v.schoolId.toUpperCase());
    if (id !== undefined) keys.add(`v:${v.regionCode.toUpperCase()}:${id}:${v.expiresAt ?? ''}`);
  }
  for (const d of b.declared) {
    const id = ids.toLocal.get(d.schoolId.toUpperCase());
    if (id !== undefined) keys.add(`d:${d.regionCode.toUpperCase()}:${id}`);
  }
  return keys;
}

/**
 * Make sure the mirror agrees with UniAuth for these users, for the reads that join on it. One getSchoolStatuses call per 200
 * users that were not checked in the last minute; a user whose live verifications or declared school differ gets a full
 * refresh (at most PROBE_DRIFT_CAP per call, the rest wait for their event or the next read). Never throws; true when it
 * rewrote the mirror of at least one user (a caller that already read joined rows reads them again).
 */
export async function probeSchoolMirror(env: Env, userIds: readonly string[]): Promise<boolean> {
  let changed = false;
  // Mirror mode: events, refresh and sign-in keep the mirror current (docs/11 §7); no batch call on a read.
  if (!uniauthEnabled(env) || !env.AUTH || mirrorMode(env)) return changed;
  try {
    const now = Date.now();
    const stale = [...new Set(userIds.filter(Boolean))].filter((id) => now - (probed.get(id) ?? 0) > PROBE_TTL_MS);
    for (let i = 0; i < stale.length; i += 200) {
      const chunk = stale.slice(i, i + 200);
      const r = await env.AUTH.getSchoolStatuses({ userIds: chunk });
      if (!r.ok) {
        console.error('[school] batch status failed', r.code);
        return changed;
      }
      const { results } = await env.DB.prepare(
        `SELECT user_id, 'v' AS kind, region_code, school_id, expires_at FROM region_verifications
           WHERE user_id IN (SELECT value FROM json_each(?1)) AND is_active = 1 AND school_id IS NOT NULL
             AND (expires_at IS NULL OR expires_at > ?2)
         UNION ALL
         SELECT user_id, 'd', region_code, school_id, NULL FROM user_schools WHERE user_id IN (SELECT value FROM json_each(?1))`,
      )
        .bind(JSON.stringify(chunk), new Date().toISOString())
        .all<MirrorRow>();
      const mirror = new Map<string, Set<string>>();
      for (const m of results) {
        const set = mirror.get(m.user_id) ?? new Set<string>();
        set.add(
          m.kind === 'v'
            ? `v:${m.region_code.toUpperCase()}:${m.school_id}:${m.expires_at ? Date.parse(m.expires_at) : ''}`
            : `d:${m.region_code.toUpperCase()}:${m.school_id}`,
        );
        mirror.set(m.user_id, set);
      }
      const drifted: string[] = [];
      for (const id of chunk) {
        const want = await briefKeys(env, r.data[id]);
        const have = mirror.get(id) ?? new Set<string>();
        const same = want.size === have.size && [...want].every((k) => have.has(k));
        if (same) probed.set(id, Date.now());
        else drifted.push(id);
      }
      const settled = await Promise.allSettled(drifted.slice(0, PROBE_DRIFT_CAP).map((id) => refreshSchoolMirror(env, id)));
      settled.forEach((s, n) => {
        if (s.status === 'fulfilled' && s.value) {
          probed.set(drifted[n], Date.now());
          changed = true;
        }
      });
    }
    if (probed.size > PROBE_MAX_TRACKED) probed.clear();
  } catch (e) {
    console.error('[school] probe failed, serving the mirror', e instanceof Error ? e.message : 'unknown');
  }
  return changed;
}

/** An event or a write made the mirror current for the user: the next probe may skip them, and the next own-status read is fresh. */
export function markSchoolFresh(userId: string): void {
  probed.set(userId, Date.now());
}

/** Test hook: forget the throttles. */
export function _resetSchoolThrottles(): void {
  probed.clear();
  recent.clear();
  invalidateSchoolIds();
}
