/**
 * Sign-in through UniAuth (the CycleUni account), behind AUTH_BACKEND=uniauth (default: UniBooks' own).
 * UniAuth verifies the credential; UniBooks keeps its row per user (same id: the migration kept every id) for what is
 * UniBooks' own — role, bans, schools, listings — and issues its own session tokens as before.
 *   - The row is found by UniAuth id; else created (role user, active, no password). A row with the same e-mail but
 *     another id cannot be merged here: 409 until the two accounts are merged through UniAuth.
 *   - Bans stay here (accountDisabled on the row); UniAuth's own lock arrives as an error from the RPC.
 */
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { createDb, users, type User } from '../../db';
import type { AppEnv, Env } from '../../env';
import { isUniqueViolation } from '../../lib/db';
import { apiError } from '../../lib/http';
import { nowIso } from '../../lib/time';
import type { UniAuthResult, UniAuthStanding, UniAuthUser } from '../../lib/uniauth';
import { applyFromRpc, mirrorLocale, publicRestriction } from './standing';
import { revokeAllTokensForUser } from './tokens';
import { uniauthEnabled as enabled } from './standingMode';
import { normalizeLanguage, requestedLanguage } from './i18n';
import { getUser, getUserByEmail, nameColumns } from './users';

export const uniauthEnabled = enabled;

/**
 * The language to pass as `locale` to the UniAuth RPCs that can send a mail (register, requestPasswordReset, changePassword,
 * verifyPasskeyRegistration, startSchoolEmailVerification), as one of UniAuth's: 'zh-TW' | 'zh-HK' | 'en'.
 * `undefined` when the request names no language (no ?lang=, no Accept-Language) or one UniAuth has no mail for: UniAuth
 * then uses the account's stored locale, then 'en'.
 */
export function uniauthLocale(c: Context<AppEnv>): 'zh-TW' | 'zh-HK' | 'en' | undefined {
  const requested = requestedLanguage(c);
  if (!requested) return undefined;
  // Not clamped to the region's languages: the mail goes to the person, in the language their app is showing.
  const lang = normalizeLanguage(requested);
  if (lang === 'zh-HK' || lang === 'zh-TW' || lang === 'en') return lang;
  return undefined;
}

/** The data of a successful RPC, or the API error for its code. */
export function unwrapAuth<T>(r: UniAuthResult<T>): T {
  if (r.ok) return r.data;
  return apiError((r.status >= 400 && r.status < 600 ? r.status : 503) as 400, r.code, errorExtra(r.code, r.extra));
}

/**
 * A sign-in UniAuth refused because of a sanction (`auth.errAccountRestricted`) carries its kind, reason code, public note, end and
 * appeal address flat. The app reads the same `restriction` object a locked session gets (`auth.errAccountDisabled` + `restriction`),
 * and a security lock never shows a public note, whatever came in.
 */
function errorExtra(code: string, extra: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (code !== 'auth.errAccountRestricted' || !extra) return extra;
  const kind = extra.kind === 'ban' || extra.kind === 'suspension' || extra.kind === 'security_lock' ? extra.kind : 'security_lock';
  return {
    restriction: publicRestriction({
      kind,
      reasonCode: typeof extra.reasonCode === 'string' ? extra.reasonCode : 'other',
      publicNote: typeof extra.publicNote === 'string' ? extra.publicNote : null,
      expiresAt: typeof extra.expiresAt === 'number' ? extra.expiresAt : null,
      appealUrl: typeof extra.appealUrl === 'string' ? extra.appealUrl : null,
    }),
  };
}

/**
 * The person's row for a sign-in UniAuth accepted. `standing` (the exchange result carries it) is written to the mirror in the same
 * step, so the first request after the sign-in needs no UniAuth call; if it shows UniAuth's tokenVersion went up since the mirror
 * last saw it, the person's other sessions here end before the new one starts.
 */
export async function mirrorUser(env: Env, au: UniAuthUser, standing?: UniAuthStanding): Promise<User> {
  const row = await mirrorRow(env, au);
  if (standing && (await applyFromRpc(env, standing))) await revokeAllTokensForUser(env, au.id);
  return standing ? ((await getUser(env, au.id)) ?? row) : row;
}

async function mirrorRow(env: Env, au: UniAuthUser): Promise<User> {
  const db = createDb(env.DB);
  const email = au.email.trim().toLowerCase();
  const existing = await getUser(env, au.id);
  if (existing) {
    if (existing.email.toLowerCase() !== email || existing.name !== au.displayName) {
      try {
        await db.update(users).set({ email, name: au.displayName, updatedAt: nowIso() }).where(eq(users.id, au.id)).run();
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        apiError(409, 'common.errConflict');
      }
    }
    await mirrorLocale(env, au.id, existing.uaLocale, au.locale);
    return (await getUser(env, au.id)) ?? existing;
  }
  if (await getUserByEmail(env, email)) apiError(409, 'common.errConflict');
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
        siteLanguage: au.locale,
        uaLocale: au.locale,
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
  if (!row) apiError(409, 'common.errConflict');
  return row;
}
