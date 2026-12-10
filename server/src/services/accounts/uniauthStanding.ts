/**
 * The person's standing at UniAuth (AUTH_BACKEND=uniauth), from one cached checkSession, so a lock or deletion there
 * reaches this product within STANDING_TTL_MS even when the account.locked event is late or lost:
 *   - the access-token middleware denies a locked/deleted/unknown account (and ends its refresh tokens),
 *   - rotateRefreshToken refuses to rotate for it,
 *   - the terms gate reads `consentsOutdated` from the same answer.
 * Only a good standing ("ok", terms accepted) and a denial are remembered, per user per isolate; "terms outdated" is
 * never remembered so accepting takes effect on the next request. A UniAuth that cannot answer fails open (nothing is
 * remembered, the next request asks again): an outage must not lock everybody out. Other isolates catch up within the TTL;
 * the events (queues/uniauthEvents.ts) drop this isolate's entry at once.
 * The local row stays authoritative for a local denial (isActive, isBanned, deletedAt): this check only adds UniAuth's.
 */
import type { Env } from '../../env';

export const STANDING_TTL_MS = 60_000;
const MAX_ENTRIES = 10_000;
const remembered = new Map<string, { until: number; denied: boolean }>();

export interface Standing {
  /** UniAuth says locked, deleted or unknown. */
  denied: boolean;
  /** Terms at UniAuth are outdated (never remembered). */
  consentsOutdated: boolean;
}

/** For unit tests. */
export function _resetStandingCache(): void {
  remembered.clear();
}

/** An event or a local change made the remembered answer stale. */
export function dropStanding(userId: string): void {
  remembered.delete(userId);
}

export async function uniauthStanding(env: Env, userId: string): Promise<Standing> {
  const ok: Standing = { denied: false, consentsOutdated: false };
  if (env.AUTH_BACKEND !== 'uniauth' || !env.AUTH) return ok;
  const now = Date.now();
  const hit = remembered.get(userId);
  if (hit && hit.until > now) return { denied: hit.denied, consentsOutdated: false };
  let standing: Standing;
  try {
    const r = await env.AUTH.checkSession({ userId });
    if (!r.ok) {
      if (r.code === 'auth.errAccountDisabled') {
        standing = { denied: true, consentsOutdated: false };
      } else {
        console.warn('[standing] checkSession refused, letting the request through', r.code, r.status);
        return ok;
      }
    } else {
      standing = { denied: r.data.status !== 'ok', consentsOutdated: r.data.status === 'ok' && r.data.consentsOutdated === true };
    }
  } catch (e) {
    console.warn('[standing] checkSession failed, letting the request through', e);
    return ok;
  }
  if (standing.consentsOutdated) {
    remembered.delete(userId);
    return standing;
  }
  if (remembered.size >= MAX_ENTRIES) {
    for (const [id, v] of remembered) if (v.until <= now) remembered.delete(id);
    if (remembered.size >= MAX_ENTRIES) remembered.clear();
  }
  remembered.set(userId, { until: now + STANDING_TTL_MS, denied: standing.denied });
  return standing;
}
