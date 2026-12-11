import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { accessTokenFrom } from '../lib/session';
import { eq } from 'drizzle-orm';
import type { AppEnv, AuthUser } from '../env';
import { createDb, users } from '../db';
import { verifyToken, InvalidTokenError } from '../lib/jwt';
import { apiError } from '../lib/http';
import { uniauthEnabled } from '../services/accounts/uniauth';
import { mirrorMode } from '../services/accounts/standingMode';
import { effectiveStaff, NO_STAFF_AUTHORITY, type StaffAuthority } from '../services/accounts/staffAuthority';
import {
  authorityOfMirror,
  decide,
  MIRROR_SELECT,
  readMirror,
  revalidate,
  rowToMirror,
  sampled,
  STANDING_MAX_AGE_MS,
  type MirrorRow,
} from '../services/accounts/standing';
import { _resetStandingCache, uniauthStanding } from '../services/accounts/uniauthStanding';
import { revokeAllTokensForUser } from '../services/accounts/tokens';
import type { UniAuthRestriction } from '../lib/uniauth';

/**
 * Resolve the access token to a *current* user row. The token carries only
 * the user id: whether the account is still active, banned, or staff is read
 * from D1 on every request, so a ban or demotion takes effect immediately
 * rather than when the 15-minute token runs out.
 * AUTH_BACKEND=uniauth: staff and admin power come from UniAuth's staff roles instead of `users.role`
 * (services/accounts/staffAuthority.ts); the local role column is ignored, and an unreachable UniAuth means no staff power.
 * With UA_STANDING=mirror (services/accounts/standingMode.ts) UniAuth's lock, the staff roles and the terms come from the person's
 * own row, read in the same statement (resolveFromMirror): no UniAuth call on the request path.
 */
async function resolveUser(c: Parameters<MiddlewareHandler<AppEnv>>[0], token: string): Promise<(AuthUser & { authTime: number }) | null> {
  let userId: string;
  let authTime: number | undefined;
  try {
    ({ user_id: userId, auth_time: authTime } = await verifyToken('access', token, c.env));
  } catch (e) {
    if (e instanceof InvalidTokenError) return null;
    throw e;
  }
  const db = createDb(c.env.DB);
  const [row] = await db
    .select({ id: users.id, email: users.email, role: users.role, isActive: users.isActive, isBanned: users.isBanned })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row || !row.isActive || row.isBanned) return null;
  const authority = await effectiveStaff(c.env, row.id);
  if (authority) {
    return {
      id: row.id,
      email: row.email,
      role: authority.role,
      isStaff: authority.isStaff,
      isAdmin: authority.isAdmin,
      managedRegions: authority.managedRegions,
      authTime: typeof authTime === 'number' ? authTime : 0,
    };
  }
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    isStaff: row.role === 'staff' || row.role === 'admin',
    isAdmin: row.role === 'admin',
    authTime: typeof authTime === 'number' ? authTime : 0,
  };
}

/** What the mirror says about a request's person (UA_STANDING=mirror). */
interface MirrorSession {
  user: AuthUser & { authTime: number };
  /** Deleted or unknown at UniAuth. */
  gone: boolean;
  /** In force now; null when none. */
  restriction: UniAuthRestriction | null;
  termsOutdated: boolean;
}

/**
 * The request path of the mirror: ONE local statement (the row and the current terms as a subquery), no UniAuth call, except when
 * the row was never confirmed or is older than STANDING_MAX_AGE_MS (one getStanding, shared by concurrent requests), or when the row
 * says the terms are outdated and the request is not exempt (one getStanding to be sure the person did not accept at UniAuth's own
 * page). A failed call keeps what the row says: a lock stays, staff powers drop after 6 hours, nothing else changes.
 */
async function resolveFromMirror(c: Context<AppEnv>, token: string, checkTerms: boolean): Promise<MirrorSession | null> {
  let userId: string;
  let authTime: number | undefined;
  try {
    ({ user_id: userId, auth_time: authTime } = await verifyToken('access', token, c.env));
  } catch (e) {
    if (e instanceof InvalidTokenError) return null;
    throw e;
  }
  const row = await c.env.DB.prepare(`SELECT id, email, role, is_active, is_banned, ${MIRROR_SELECT} FROM users WHERE id = ?1`)
    .bind(userId)
    .first<MirrorRow & { id: string; email: string; role: 'user' | 'staff' | 'admin'; is_active: number; is_banned: number }>();
  if (!row || !row.is_active || row.is_banned) return null;
  let m = rowToMirror(row.id, row);
  let raised = false;
  const now = Date.now();
  if (m.checkedAt === null || now - m.checkedAt > STANDING_MAX_AGE_MS) {
    const r = await revalidate(c.env, row.id);
    if (r.mirror) m = r.mirror;
    raised ||= r.tokenRaised;
  }
  let d = decide(m, now);
  if (checkTerms && d.termsOutdated) {
    const r = await revalidate(c.env, row.id, { force: true });
    if (r.mirror) {
      m = r.mirror;
      d = decide(m, now);
    }
    raised ||= r.tokenRaised;
  }
  if (d.gone || raised) await revokeAllTokensForUser(c.env, row.id);
  const a = authorityOfMirror(m, now);
  return {
    user: {
      id: row.id,
      email: row.email,
      role: a.role,
      isStaff: a.isStaff,
      isAdmin: a.isAdmin,
      managedRegions: a.managedRegions,
      authTime: typeof authTime === 'number' ? authTime : 0,
    },
    gone: d.gone,
    restriction: d.restriction,
    termsOutdated: d.termsOutdated,
  };
}

/**
 * Shadow mode (UA_STANDING=legacy): on a sample of requests, what the mirror would have decided is compared with what the old path
 * decided. Only logs. Rows never synced are skipped (nothing to compare yet).
 */
async function compareWithMirror(
  c: Context<AppEnv>,
  userId: string,
  legacy: { denied: boolean; consentsOutdated: boolean | null; authority: StaffAuthority | null },
): Promise<void> {
  if (!uniauthEnabled(c.env) || mirrorMode(c.env) || !sampled(c.env)) return;
  try {
    const m = await readMirror(c.env, userId);
    if (!m || m.version === null || m.checkedAt === null) return;
    const now = Date.now();
    const d = decide(m, now);
    const mine = authorityOfMirror(m, now);
    const was = legacy.authority ?? NO_STAFF_AUTHORITY;
    const differences: string[] = [];
    if (legacy.denied !== (d.gone || d.restriction !== null))
      differences.push(`denied legacy=${legacy.denied} mirror=${d.gone || d.restriction !== null}`);
    if (legacy.consentsOutdated !== null && legacy.consentsOutdated !== d.termsOutdated)
      differences.push(`terms legacy=${legacy.consentsOutdated} mirror=${d.termsOutdated}`);
    if (was.role !== mine.role || JSON.stringify(was.managedRegions) !== JSON.stringify(mine.managedRegions))
      differences.push(
        `staff legacy=${was.role}/${JSON.stringify(was.managedRegions)} mirror=${mine.role}/${JSON.stringify(mine.managedRegions)}`,
      );
    if (differences.length) console.warn('[standing] mismatch', userId, differences.join('; '));
  } catch (e) {
    console.warn('[standing] shadow comparison failed', e instanceof Error ? e.message : 'unknown');
  }
}

/**
 * In-memory map bounding write volume to Workers Analytics Engine.
 * Key: userId, Value: timestamp ms of last recorded activity on this isolate.
 *
 * Why this does not distort daily active counts:
 * DAU and MAU metrics count distinct active accounts over a calendar bucket (day or month).
 * As long as an active user generates at least one recorded data point within the period,
 * their unique participation is counted. Limiting writes to at most once per 5 minutes per
 * user per isolate keeps write volume and CPU overhead low while capturing every day the user
 * is active with zero distortion of distinct daily or monthly counts.
 */
const ACTIVITY_THROTTLE_MS = 5 * 60_000;
const MAX_THROTTLE_ENTRIES = 10_000;
const activityThrottle = new Map<string, number>();

/** For unit tests. */
export function _resetActivityThrottle(): void {
  activityThrottle.clear();
}

function shouldThrottleUser(userId: string, now: number): boolean {
  const last = activityThrottle.get(userId);
  if (last !== undefined && now - last < ACTIVITY_THROTTLE_MS) {
    return true;
  }
  if (activityThrottle.size >= MAX_THROTTLE_ENTRIES) {
    for (const [id, ts] of activityThrottle.entries()) {
      if (now - ts >= ACTIVITY_THROTTLE_MS) {
        activityThrottle.delete(id);
      }
    }
  }
  activityThrottle.set(userId, now);
  return false;
}

/**
 * Filter out traffic that should not count as active user participation:
 * 1. Staff admin API calls (/api/v1/admin/*): staff performing administrative actions
 *    must not inflate consumer marketplace activity.
 * 2. Token refresh (/api/v1/auth/refresh): the client SessionRefreshService automatically
 *    refreshes access tokens in the background on timers. Counting refresh would cause
 *    an unattended open browser tab to register as active forever.
 * 3. Chat/hub endpoints (/api/chat/*): chat hub WebSockets (/api/chat/hub) and snapshot
 *    checks (/api/chat/hub/snapshot) maintain long-lived or automated background connections
 *    with automated pings/reconnects without user action.
 */
export function shouldRecordActivity(path: string): boolean {
  if (path.startsWith('/api/v1/admin')) return false;
  if (path === '/api/v1/auth/refresh' || path.endsWith('/auth/refresh') || path.endsWith('/refresh')) return false;
  if (path.startsWith('/api/chat')) return false;
  return true;
}

function recordActivity(c: Parameters<MiddlewareHandler<AppEnv>>[0], user: AuthUser): void {
  try {
    const dataset = c.env.ACTIVITY_EVENTS;
    if (!dataset) return;
    if (!shouldRecordActivity(c.req.path)) return;
    const now = Date.now();
    if (shouldThrottleUser(user.id, now)) return;
    const regionCode = (c.get('region') ?? c.req.query('region') ?? c.req.header('X-Region') ?? getCookie(c, 'region') ?? '')
      .trim()
      .toUpperCase();
    dataset.writeDataPoint({
      indexes: [user.id],
      blobs: [regionCode || '', user.id],
      doubles: [1],
    });
  } catch {
    // Activity recording must never throw or affect the request path
  }
}

function setUser(c: Parameters<MiddlewareHandler<AppEnv>>[0], { authTime, ...user }: AuthUser & { authTime: number }) {
  c.set('user', user);
  c.set('userId', user.id);
  c.set('authTime', authTime);
  recordActivity(c, user);
}

/**
 * Terms gate (AUTH_BACKEND=uniauth): a signed-in user whose consents at UniAuth are outdated gets 403
 * auth.errTermsRequired from every authenticated route except the allow-list, so the check does not depend on the
 * client redirecting. Never blocked: GET/POST /auth/terms (to accept), GET /auth/me (the client needs the profile),
 * /auth/logout and /auth/config (neither uses authMiddleware, listed for clarity). Public routes are untouched.
 *
 * Cost and failure behaviour: see services/accounts/uniauthStanding.ts (one cached checkSession a minute per user per
 * isolate, shared with the lock check; "outdated" is never remembered; fail open when UniAuth cannot answer).
 */
/** For unit tests. */
export function _resetTermsCache(): void {
  _resetStandingCache();
}

function termsExempt(c: Context<AppEnv>): boolean {
  const path = c.req.path.replace(/\/+$/, '');
  const method = c.req.method;
  if (/\/auth\/terms$/.test(path)) return method === 'GET' || method === 'POST';
  if (/\/auth\/me$/.test(path)) return method === 'GET';
  return /\/auth\/(logout|config)$/.test(path);
}

async function assertTermsAccepted(c: Context<AppEnv>, standing: { consentsOutdated: boolean }): Promise<void> {
  if (!uniauthEnabled(c.env) || !c.env.AUTH || termsExempt(c)) return;
  if (standing.consentsOutdated) apiError(403, 'auth.errTermsRequired');
}

/**
 * UniAuth's own verdict (lock, deletion), through the cached uniauthStanding: access tokens of a locked account stop
 * working within STANDING_TTL_MS. Its refresh tokens are ended here too, so the client's refresh finds nothing.
 * Returns the standing; `denied` is for the caller to turn into a 401 (required auth) or anonymous (optional auth).
 */
async function standingOf(c: Context<AppEnv>, userId: string) {
  const standing = await uniauthStanding(c.env, userId);
  if (standing.denied) await revokeAllTokensForUser(c.env, userId);
  return standing;
}

/** 401 {"error":{"code":"auth.errNotLoggedIn"}} without a valid access token. */
export const authMiddleware = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const token = accessTokenFrom(c);
  if (token && mirrorMode(c.env)) {
    const s = await resolveFromMirror(c, token, uniauthEnabled(c.env) && !termsExempt(c));
    if (!s) apiError(401, 'auth.errNotLoggedIn');
    if (s.gone) apiError(401, 'auth.errAccountDisabled');
    // The person is told what they may be told (kind, public note, end, where to appeal): the app shows it instead of "signed out".
    if (s.restriction) apiError(403, 'auth.errAccountDisabled', { restriction: s.restriction });
    if (s.termsOutdated && !termsExempt(c)) apiError(403, 'auth.errTermsRequired');
    setUser(c, s.user);
    await next();
    return;
  }
  const user = token ? await resolveUser(c, token) : null;
  if (!user) apiError(401, 'auth.errNotLoggedIn');
  const standing = await standingOf(c, user.id);
  if (standing.denied) apiError(401, 'auth.errAccountDisabled');
  await assertTermsAccepted(c, standing);
  await compareWithMirror(c, user.id, {
    denied: standing.denied,
    consentsOutdated: standing.consentsOutdated,
    authority:
      user.managedRegions !== undefined
        ? { role: user.role, isStaff: user.isStaff, isAdmin: user.isAdmin, managedRegions: user.managedRegions }
        : null,
  });
  setUser(c, user);
  await next();
};

/** OptionalJWTAuthentication: a bad or absent token just means anonymous. */
export const optionalAuthMiddleware = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const token = accessTokenFrom(c);
  if (token && mirrorMode(c.env)) {
    const s = await resolveFromMirror(c, token, false);
    if (s && !s.gone && !s.restriction) setUser(c, s.user);
    await next();
    return;
  }
  const user = token ? await resolveUser(c, token) : null;
  if (user && !(await standingOf(c, user.id)).denied) setUser(c, user);
  await next();
};

/** Staff only (403 otherwise). Use after authMiddleware. */
export const requireStaff = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (!c.get('user')?.isStaff) apiError(403, 'admin.errForbiddenAction');
  await next();
};

/** Admin only. Use after authMiddleware. */
export const requireAdmin = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (!c.get('user')?.isAdmin) apiError(403, 'admin.errForbiddenAction');
  await next();
};

/** How recent a sign-in must be for changes that add or remove a way into the account. */
export const RECENT_SIGN_IN_SECONDS = 15 * 60;

/**
 * 403 auth.errReauthRequired unless the user signed in (password, Google or
 * passkey) within RECENT_SIGN_IN_SECONDS. A session alone — possibly a stolen
 * one, kept alive by refreshes — must not be able to plant a passkey, take one
 * away, or delete the account. Use after authMiddleware.
 */
export const requireRecentSignIn = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  assertRecentSignIn(c);
  await next();
};

/** requireRecentSignIn() for a handler that needs it only on some inputs. */
export function assertRecentSignIn(c: Context<AppEnv>): void {
  const authTime = c.get('authTime') ?? 0;
  if (Math.floor(Date.now() / 1000) - authTime > RECENT_SIGN_IN_SECONDS) apiError(403, 'auth.errReauthRequired');
}
