/**
 * Which way a request learns about a person's standing at UniAuth (docs/uniauth-standing.md), from the UA_STANDING var:
 *   - 'legacy' (the default, also when unset): the pre-mirror path. Every access-token request is checked through the
 *     60 s isolate caches (checkSession, getStaffScopes) and that answer is the one acted on. The mirror in `users.ua_*` is kept
 *     up to date as well (events, refresh, sign-in) and, on a small sample of requests, compared with it ("shadow mode":
 *     a difference is logged as `[standing] mismatch`, nothing changes for anybody).
 *   - 'mirror': the request path reads only the local row and makes no UniAuth call.
 * Local mode (AUTH_BACKEND other than 'uniauth') never reaches either: nothing here applies.
 * Kept in its own module so the school data code can ask without importing users.ts.
 */
import type { Env } from '../../env';

export const uniauthEnabled = (env: Env): boolean => env.AUTH_BACKEND === 'uniauth';

/** True when the request path is to be answered by the mirror (uniauth mode and UA_STANDING=mirror). */
export const mirrorMode = (env: Env): boolean => uniauthEnabled(env) && env.UA_STANDING === 'mirror';
