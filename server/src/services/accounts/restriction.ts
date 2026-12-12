/**
 * Who may be seen selling, once the mirror is the authority (UA_STANDING=mirror; UniAuth docs/08 §D.3, decision C4).
 * A seller is hidden while their account is switched off in UniBooks, or while UniAuth's platform restriction (a ban, a
 * suspension or a security lock, whichever kind) is in force by this Worker's clock:
 *
 *   users.ua_status = 'locked' AND (users.ua_restricted_until IS NULL OR users.ua_restricted_until > :now)
 *
 * Nothing is written to a listing: the predicate reads the seller's row, so unlocking (the mirror changes) or the end of a
 * suspension (time passes) brings the listings back by itself, without an event or a schedule. Orders already under way are left to
 * their own flow. Outside mirror mode (local mode, or UniAuth mode while UA_STANDING is "legacy") the predicate is `1`: nothing
 * about which listings show changes until the flag is on. Public pages are edge-cached for a few minutes (publicEdgeCache), so a
 * listing comes back up to that long after an unlock.
 */
import { getTableName, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { Env } from '../../env';
import { mirrorMode } from './standingMode';

/** The platform-restriction test on a `users` row aliased `alias` (the SQL of docs/08 §D.3, `now` in ms). */
export const platformRestrictedSql = (alias: string, now: number): string =>
  `(${alias}.ua_status = 'locked' AND (${alias}.ua_restricted_until IS NULL OR ${alias}.ua_restricted_until > ${Math.trunc(now)}))`;

/**
 * True (as SQL text) when the user whose id `idExpr` names may be shown selling. `idExpr` is a column reference such as
 * `l.seller_id`. `1` outside mirror mode.
 */
export function sellerShownSql(env: Env, idExpr: string, now: number = Date.now()): string {
  if (!mirrorMode(env)) return '1';
  return `NOT EXISTS (SELECT 1 FROM users sv WHERE sv.id = ${idExpr} AND (sv.is_active = 0 OR ${platformRestrictedSql('sv', now)}))`;
}

/** The same for a Drizzle column (`listings.sellerId`). */
export function sellerShown(env: Env, sellerId: AnyColumn): SQL {
  return sql.raw(sellerShownSql(env, outerRef(sellerId)));
}

function outerRef(column: AnyColumn): string {
  // `"listings"."seller_id"`, qualified so the subquery over users cannot capture it.
  return `"${getTableName(column.table)}"."${column.name}"`;
}

/** `alias.status = 'active'` and the seller may be shown: the one test every public listing read uses. */
export const activeListingSql = (env: Env, alias: string): string =>
  `${alias}.status = 'active' AND ${sellerShownSql(env, `${alias}.seller_id`)}`;

/** Whether this user's row says UniAuth has them restricted now (mail, push and scheduled jobs skip them). Pure on the row. */
export function restrictedNow(row: { ua_status: string | null; ua_restricted_until: number | null }, now: number = Date.now()): boolean {
  return row.ua_status === 'locked' && (row.ua_restricted_until === null || row.ua_restricted_until > now);
}

/** A scheduled mail does not go to a person UniAuth has restricted now (mirror mode; `1` otherwise). For queries over `users`. */
export const notRestricted = (env: Env, now: number = Date.now()): SQL =>
  mirrorMode(env) ? sql.raw(`NOT ${platformRestrictedSql('users', now)}`) : sql`1`;

/**
 * Whether a full `users` row says UniAuth has the person restricted now, in mirror mode (`false` outside it: nothing about who may
 * be picked or shown changes until UA_STANDING=mirror). The check for a single row read through Drizzle.
 */
export const userRestricted = (
  env: Env,
  row: { uaStatus: string | null; uaRestrictedUntil: number | null },
  now: number = Date.now(),
): boolean => mirrorMode(env) && restrictedNow({ ua_status: row.uaStatus, ua_restricted_until: row.uaRestrictedUntil }, now);
