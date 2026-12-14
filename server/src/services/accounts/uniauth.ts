/**
 * Sign-in through UniAuth (the CycleUni account), behind AUTH_BACKEND=uniauth (default: UniBooks' own).
 * UniAuth verifies the credential; UniBooks keeps its row per user (same id: the migration kept every id) for what is
 * UniBooks' own — role, bans, schools, listings — and issues its own session tokens as before.
 *   - The row is found by UniAuth id; else created (role user, active, no password). A row with the same e-mail but
 *     another id cannot be merged here: 409 auth.errAccountMergePending until the two accounts are merged through UniAuth.
 *   - Bans stay here (accountDisabled on the row); UniAuth's own lock arrives as an error from the RPC.
 */
import { eq } from 'drizzle-orm';
import { createDb, users, type User } from '../../db';
import type { Env } from '../../env';
import { isUniqueViolation } from '../../lib/db';
import { apiError } from '../../lib/http';
import { nowIso } from '../../lib/time';
import type { UniAuthResult, UniAuthSessionCheck, UniAuthUser } from '../../lib/uniauth';
import { getUser, getUserByEmail, nameColumns } from './users';

export const uniauthEnabled = (env: Env): boolean => env.AUTH_BACKEND === 'uniauth';

/** The data of a successful RPC, or the API error for its code. */
export function unwrapAuth<T>(r: UniAuthResult<T>): T {
  if (r.ok) return r.data;
  return apiError((r.status >= 400 && r.status < 600 ? r.status : 503) as 400, r.code, r.extra);
}

export async function mirrorUser(env: Env, au: UniAuthUser): Promise<User> {
  const db = createDb(env.DB);
  const email = au.email.trim().toLowerCase();
  const existing = await getUser(env, au.id);
  if (existing) {
    if (existing.email.toLowerCase() === email && existing.name === au.displayName) return existing;
    try {
      await db.update(users).set({ email, name: au.displayName, updatedAt: nowIso() }).where(eq(users.id, au.id)).run();
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      apiError(409, 'auth.errAccountMergePending');
    }
    return (await getUser(env, au.id)) ?? existing;
  }
  if (await getUserByEmail(env, email)) apiError(409, 'auth.errAccountMergePending');
  const now = nowIso();
  try {
    await db
      .insert(users)
      .values({
        id: au.id,
        email,
        ...nameColumns(au.givenName ?? '', au.familyName ?? ''),
        name: au.displayName,
        passwordHash: null,
        avatarUrl: au.avatarUrl ?? '',
        role: 'user',
        isActive: 1,
        isBanned: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } catch (e) {
    if (!isUniqueViolation(e)) throw e; // a concurrent first sign-in created it
  }
  const row = await getUser(env, au.id);
  if (!row) apiError(409, 'auth.errAccountMergePending');
  return row;
}

/**
 * The refresh-time check (tokens.ts StandingCheck): a locked CycleUni account is 403 auth.errAccountDisabled, a
 * deleted or unknown one 401 auth.errTokenRevoked; otherwise its token version. UniAuth unreachable or refusing the
 * call: undefined, and the refresh goes on for STANDING_GRACE_SECONDS after the chain's last successful check (an
 * outage there does not sign everyone out here at once).
 */
export async function uniauthStanding(env: Env, userId: string): Promise<number | undefined> {
  let r: UniAuthResult<UniAuthSessionCheck>;
  try {
    r = await env.AUTH!.checkSession({ userId });
  } catch (e) {
    console.error('[uniauth] checkSession unreachable', e);
    return undefined;
  }
  if (!r.ok) {
    console.error(`[uniauth] checkSession refused: ${r.code}`);
    return undefined;
  }
  if (r.data.status === 'locked') apiError(403, 'auth.errAccountDisabled');
  if (r.data.status !== 'ok') apiError(401, 'auth.errTokenRevoked');
  // A name or e-mail changed in the account centre reaches the mirror here, not only at the next sign-in.
  if (r.data.user) {
    try {
      await mirrorUser(env, r.data.user);
    } catch (e) {
      console.error('[uniauth] could not update the mirror at refresh', e);
    }
  }
  return r.data.tokenVersion;
}
