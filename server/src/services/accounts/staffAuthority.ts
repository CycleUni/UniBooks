/**
 * Who is UniBooks staff or admin, when AUTH_BACKEND=uniauth: UniAuth's staff roles, not `users.role` or
 * `staff_managed_regions` (UniAuth docs/07-admin-roles.md §6). Local mode never comes here.
 *
 *   unibooks.admin -> role 'admin' (needs global scope: every region)
 *   unibooks.staff -> role 'staff'; managedRegions = scope.global ? null : scope.regions (null = every region)
 *
 * Cache: isolate memory, per user, at most STAFF_TTL_MS, and only a *grant* (staff or admin) is kept. A "no powers" answer is never
 * remembered, so a new grant works on the next request and a UniAuth outage cannot freeze a denial in place. A `staff.changed`
 * event (queues/uniauthEvents.ts) drops the user's entry in the isolate that consumes it; every other isolate catches up
 * within the TTL, which is the longest a revoked grant can keep working.
 *
 * Fail closed: if UniAuth cannot answer (RPC error, exception, binding missing) the person has NO staff powers for that
 * request (a stale entry is not used past its TTL) but everything else they do as a normal user is unaffected.
 */
import type { Env } from '../../env';
import type { UniAuthPermissionScope, UniAuthStaffScopes } from '../../lib/uniauth';

export const STAFF_TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;

export interface StaffAuthority {
  role: 'user' | 'staff' | 'admin';
  isStaff: boolean;
  isAdmin: boolean;
  /** null: every region. */
  managedRegions: string[] | null;
}

export const NO_STAFF_AUTHORITY: StaffAuthority = Object.freeze({ role: 'user', isStaff: false, isAdmin: false, managedRegions: [] });

const grants = new Map<string, { until: number; value: StaffAuthority }>();

/**
 * What the admin lists *show* for other people's role (never what anyone may do): kept for the TTL whatever the answer, so a page
 * of users costs at most one RPC per user per minute instead of one per view. No decision reads it.
 */
const shown = new Map<string, { until: number; value: StaffAuthority }>();

/** Forget a user's cached authority (a staff.changed / account event). */
export function dropStaffCache(userId: string): void {
  grants.delete(userId);
  shown.delete(userId);
}

/** For unit tests. */
export function _resetStaffCache(): void {
  grants.clear();
  shown.clear();
}

const held = (s: UniAuthPermissionScope | undefined): s is UniAuthPermissionScope => !!s && (s.global || s.regions.length > 0);

/** The authority a getStaffScopes answer gives. Pure. */
export function authorityFromScopes(data: UniAuthStaffScopes | null | undefined): StaffAuthority {
  const perms = data?.permissions ?? {};
  const admin = perms['unibooks.admin'];
  if (admin?.global) return { role: 'admin', isStaff: true, isAdmin: true, managedRegions: null };
  const staff = perms['unibooks.staff'];
  if (!held(staff)) return NO_STAFF_AUTHORITY;
  const regions = staff.global ? null : [...new Set(staff.regions.map((r) => r.toUpperCase()))].sort();
  return { role: 'staff', isStaff: true, isAdmin: false, managedRegions: regions };
}

/**
 * The person's UniBooks authority, or null when UniAuth could not say (callers that must tell "no powers" from "unknown"
 * use this; most use effectiveStaff).
 */
export async function staffAuthorityOf(env: Env, userId: string): Promise<StaffAuthority | null> {
  if (!env.AUTH) return null;
  const now = Date.now();
  const hit = grants.get(userId);
  if (hit && hit.until > now) return hit.value;
  grants.delete(userId);
  try {
    const r = await env.AUTH.getStaffScopes({ userId });
    if (!r.ok) {
      console.warn('[staff-authority] getStaffScopes refused, no staff powers for this request', r.code, r.status);
      return null;
    }
    const value = authorityFromScopes(r.data);
    if (value.isStaff) {
      if (grants.size >= MAX_ENTRIES) {
        for (const [id, e] of grants) if (e.until <= now) grants.delete(id);
        if (grants.size >= MAX_ENTRIES) grants.clear();
      }
      grants.set(userId, { until: now + STAFF_TTL_MS, value });
    }
    return value;
  } catch (e) {
    console.warn('[staff-authority] getStaffScopes failed, no staff powers for this request', e instanceof Error ? e.message : 'unknown');
    return null;
  }
}

/** The authority to act on: UniAuth's, or none when it cannot be read. Null outside uniauth mode (the local row decides). */
export async function effectiveStaff(env: Env, userId: string): Promise<StaffAuthority | null> {
  if (env.AUTH_BACKEND !== 'uniauth') return null; // not services/accounts/uniauth: that imports users.ts, which imports this
  return (await staffAuthorityOf(env, userId)) ?? NO_STAFF_AUTHORITY;
}

/** For the admin lists: the authority to display for another person (cached, denials too). Null outside uniauth mode. Not for decisions. */
export async function staffAuthorityToShow(env: Env, userId: string): Promise<StaffAuthority | null> {
  if (env.AUTH_BACKEND !== 'uniauth') return null;
  const now = Date.now();
  const hit = shown.get(userId);
  if (hit && hit.until > now) return hit.value;
  const answer = await staffAuthorityOf(env, userId);
  if (!answer) return NO_STAFF_AUTHORITY; // could not be read: shown as none, and not remembered
  if (shown.size >= MAX_ENTRIES) shown.clear();
  shown.set(userId, { until: now + STAFF_TTL_MS, value: answer });
  return answer;
}
