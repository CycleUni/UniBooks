/**
 * The person's standing at UniAuth, mirrored in their own `users` row (AUTH_BACKEND=uniauth; UniAuth docs/11-standing-sync.md).
 * A request reads the row and decides locally; UniAuth is asked at refresh-token rotation and when the row is old.
 *
 * What the row holds (migration 0015_ua_standing): the version of the last snapshot applied (`ua_version`), when UniAuth last
 * confirmed it by RPC (`ua_checked_at`), the account status, a lock's end by UniAuth's clock, the public restriction, this
 * product's staff roles, the terms versions the person has accepted, and UniAuth's tokenVersion. The current terms versions
 * (platform-wide) live in `ua_state`. School data goes to the tables the SQL joins read (schoolData.ts).
 *
 * Sources, one gate: a snapshot from an event, a sign-in, a write-through RPC answer or getStanding is applied only when its
 * `version` is newer than the row's (events: strictly; an RPC answer may repeat the version it already holds), whole: a late
 * or repeated snapshot does nothing, and nothing needs a lookup to be understood. tokenVersion only goes up and ignores the gate.
 *
 * Decisions (`decide`) are pure and use the clock of this Worker:
 *   - a lock holds until its own `expiresAt` and never lapses because the row is old or UniAuth cannot answer;
 *   - staff powers need a snapshot confirmed by RPC within STANDING_GRACE_MS (6 h), and a roles snapshot that is not dormant;
 *   - everything an ordinary person does stays open whatever the age of the row.
 */
import type { User } from '../../db';
import type { Env } from '../../env';
import type {
  UniAuthConsentDocument,
  UniAuthRestriction,
  UniAuthStanding,
  UniAuthStandingResult,
  UniAuthStandingStaff,
} from '../../lib/uniauth';
import { authorityFromScopes, NO_STAFF_AUTHORITY, type StaffAuthority } from './staffAuthority';
import { schoolMirrorStatements } from './schoolData';

/** A row older than this is confirmed by getStanding on the request that finds it. */
export const STANDING_MAX_AGE_MS = 30 * 60_000;
/** Without a successful confirmation for this long, staff powers drop (a known lock never does). */
export const STANDING_GRACE_MS = 6 * 3600_000;
/** After a failed getStanding, this isolate does not ask again for this user for a while (an outage must not cost an RPC per request). */
const FAILURE_BACKOFF_MS = 15_000;
/** The terms check that is forced (the row says "outdated") is repeated at most this often per user per isolate. */
const FORCED_SPACING_MS = 2_000;
const MAX_TRACKED = 5_000;

export type TermsAccepted = Partial<Record<UniAuthConsentDocument, string | null>>;
export type TermsCurrent = Partial<Record<UniAuthConsentDocument, { version: string; publishedAt: number }>>;

export interface Mirror {
  userId: string;
  /** NULL: never synced. */
  version: number | null;
  checkedAt: number | null;
  status: 'ok' | 'locked' | 'deleted' | null;
  restrictedUntil: number | null;
  restriction: UniAuthRestriction | null;
  staff: UniAuthStandingStaff | null;
  accepted: TermsAccepted | null;
  /** The platform's current versions; null when no snapshot or consent.changed has told us yet. */
  termsCurrent: TermsCurrent | null;
  tokenVersion: number | null;
}

/** The users columns the mirror is read from, plus the current terms as a scalar subquery (one statement, no extra round trip). */
export const MIRROR_SELECT = `ua_version, ua_checked_at, ua_status, ua_restricted_until, ua_restriction, ua_staff, ua_terms, ua_token_version,
  (SELECT value FROM ua_state WHERE key = 'terms') AS terms_current`;

export interface MirrorRow {
  id?: string;
  ua_version: number | null;
  ua_checked_at: number | null;
  ua_status: string | null;
  ua_restricted_until: number | null;
  ua_restriction: string | null;
  ua_staff: string | null;
  ua_terms: string | null;
  ua_token_version: number | null;
  terms_current: string | null;
}

function parse<T>(text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function rowToMirror(userId: string, row: MirrorRow): Mirror {
  const status = row.ua_status === 'ok' || row.ua_status === 'locked' || row.ua_status === 'deleted' ? row.ua_status : null;
  return {
    userId,
    version: row.ua_version,
    checkedAt: row.ua_checked_at,
    status,
    restrictedUntil: row.ua_restricted_until,
    restriction: parse<UniAuthRestriction>(row.ua_restriction),
    staff: parse<UniAuthStandingStaff>(row.ua_staff),
    accepted: parse<TermsAccepted>(row.ua_terms),
    termsCurrent: parse<TermsCurrent>(row.terms_current),
    tokenVersion: row.ua_token_version,
  };
}

/** The mirror of a row already loaded (admin lists): the terms in force are not part of it. */
export function mirrorOfUser(u: User): Mirror {
  return rowToMirror(u.id, {
    ua_version: u.uaVersion,
    ua_checked_at: u.uaCheckedAt,
    ua_status: u.uaStatus,
    ua_restricted_until: u.uaRestrictedUntil,
    ua_restriction: u.uaRestriction,
    ua_staff: u.uaStaff,
    ua_terms: u.uaTerms,
    ua_token_version: u.uaTokenVersion,
    terms_current: null,
  });
}

export async function readMirror(env: Env, userId: string): Promise<Mirror | null> {
  const row = await env.DB.prepare(`SELECT ${MIRROR_SELECT} FROM users WHERE id = ?1`).bind(userId).first<MirrorRow>();
  return row ? rowToMirror(userId, row) : null;
}

/** What a person may be told about their restriction: a security lock never carries a public note. */
export function publicRestriction(r: UniAuthRestriction): UniAuthRestriction {
  return {
    kind: r.kind,
    reasonCode: r.reasonCode,
    publicNote: r.kind === 'security_lock' ? null : r.publicNote,
    expiresAt: r.expiresAt,
    appealUrl: r.appealUrl,
  };
}

export interface Decision {
  /** Deleted (or unknown) at UniAuth: no access, and the sessions end. */
  gone: boolean;
  /** The restriction in force now, null when none (a suspension past its end is none). */
  restriction: UniAuthRestriction | null;
  /** The person holds staff roles that count now. */
  staffActive: boolean;
  /** The terms the row says are current are not the ones accepted. */
  termsOutdated: boolean;
}

/** True when the mirror says the roles may be used: confirmed by RPC within the grace period, not dormant, at least one role. */
export function staffCounts(m: Mirror, now: number, grace = STANDING_GRACE_MS): boolean {
  if (!m.staff || m.staff.dormant || m.staff.roles.length === 0) return false;
  if (m.status !== 'ok') return false;
  return m.checkedAt !== null && now - m.checkedAt <= grace;
}

export function decide(m: Mirror, now: number, grace = STANDING_GRACE_MS): Decision {
  if (m.status === 'deleted') return { gone: true, restriction: null, staffActive: false, termsOutdated: false };
  let restriction: UniAuthRestriction | null = null;
  if (m.status === 'locked' && (m.restrictedUntil === null || m.restrictedUntil > now)) {
    restriction = publicRestriction(
      m.restriction ?? { kind: 'security_lock', reasonCode: 'security', publicNote: null, expiresAt: m.restrictedUntil, appealUrl: null },
    );
  }
  // Locked but past its end (by our clock): treated as ok. The roles were emptied while locked and come back with the next snapshot.
  const lapsed = m.status === 'locked' && restriction === null;
  const staffActive = !restriction && (m.status === 'ok' || lapsed) && staffCounts({ ...m, status: 'ok' }, now, grace);
  return { gone: false, restriction, staffActive, termsOutdated: termsOutdated(m) };
}

/** Accepted is not the current version of some document. Unknown current versions (nothing synced yet) never count as outdated. */
export function termsOutdated(m: Mirror): boolean {
  const current = m.termsCurrent;
  if (!current) return false;
  const docs = Object.keys(current) as UniAuthConsentDocument[];
  if (docs.length === 0) return false;
  return docs.some((d) => (m.accepted?.[d] ?? null) !== current[d]!.version);
}

/** The authority the mirror gives right now (NO_STAFF_AUTHORITY when the powers do not count). */
export function authorityOfMirror(m: Mirror | null, now: number = Date.now()): StaffAuthority {
  if (!m || !decide(m, now).staffActive) return NO_STAFF_AUTHORITY;
  return authorityFromScopes({ roles: m.staff!.roles, permissions: m.staff!.permissions });
}

/** Whether the mirror says the person holds roles here, powers active or not (dormant counts). Null: never synced, unknown. */
export function holdsStaffRole(m: Mirror | null): boolean | null {
  if (!m || m.version === null || !m.staff) return null;
  return m.staff.dormant || m.staff.roles.length > 0;
}

// ---------------------------------------------------------------------------- applying --

const msOrNull = (n: number | null | undefined): number | null => (typeof n === 'number' ? n : null);

/** `current` terms: the newer `publishedAt` of each document wins. */
function mergeCurrent(have: TermsCurrent | null, incoming: TermsCurrent | undefined): TermsCurrent {
  const out: TermsCurrent = { ...(have ?? {}) };
  for (const [doc, v] of Object.entries(incoming ?? {}) as [UniAuthConsentDocument, { version: string; publishedAt: number }][]) {
    const was = out[doc];
    if (!was || v.publishedAt > was.publishedAt) out[doc] = { version: v.version, publishedAt: v.publishedAt };
  }
  return out;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A consent.changed event: put the new current version in place unless a newer one is already known. */
export async function applyCurrentTerms(env: Env, change: { document: string; version: string; publishedAt?: number }): Promise<void> {
  const row = await env.DB.prepare("SELECT value FROM ua_state WHERE key = 'terms'").first<{ value: string }>();
  const have = parse<TermsCurrent>(row?.value);
  // An event from a UniAuth that sends no publishedAt cannot be ordered: it counts as 'now' (the last word we heard).
  const merged = mergeCurrent(have, { [change.document]: { version: change.version, publishedAt: change.publishedAt ?? Date.now() } });
  if (sameJson(have, merged)) return;
  await env.DB.prepare(
    `INSERT INTO ua_state (key, value, updated_at) VALUES ('terms', ?1, ?2)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(JSON.stringify(merged), Date.now())
    .run();
}

export interface Applied {
  /** The person has a row here (an event for somebody who never signed in is ignored). */
  exists: boolean;
  /** The snapshot passed the gate and the row now says what it says. */
  applied: boolean;
  /** UniAuth's tokenVersion went up past the one held (not for the first sync): the person's sessions here must end. */
  tokenRaised: boolean;
}

/**
 * Make the person's row say what the snapshot says. One batch: school rows (gated), the terms currently in force (ordered by
 * their own publication time), tokenVersion and, for an RPC answer, `ua_checked_at` (neither gated), and last the gated `users`
 * update. `source` 'event' needs a strictly newer version; 'rpc' (sign-in, write-through, getStanding) may repeat the one held.
 * A snapshot that says deleted or unknown always applies (it cannot be undone).
 */
export async function applyStanding(env: Env, s: UniAuthStanding | UniAuthStandingResult, source: 'event' | 'rpc'): Promise<Applied> {
  const userId = s.userId;
  const [rowRes, stateRes] = await env.DB.batch([
    env.DB.prepare('SELECT ua_version, ua_token_version, ua_locale, name, avatar_url, email FROM users WHERE id = ?1').bind(userId),
    env.DB.prepare("SELECT value FROM ua_state WHERE key = 'terms'"),
  ]);
  const row = (
    rowRes.results as {
      ua_version: number | null;
      ua_token_version: number | null;
      ua_locale: string | null;
      name: string;
      avatar_url: string | null;
      email: string;
    }[]
  )[0];
  if (!row) return { exists: false, applied: false, tokenRaised: false };

  const terminal = s.status === 'deleted' || s.status === 'not_found';
  const gate = terminal ? undefined : { below: source === 'event' ? s.version : s.version + 1 };
  const tokenRaised = row.ua_token_version !== null && s.tokenVersion > row.ua_token_version;
  const now = Date.now();

  const stmts: D1PreparedStatement[] = [];
  if (!terminal) {
    stmts.push(...(await schoolMirrorStatements(env, userId, s.school, gate)));
    const have = parse<TermsCurrent>((stateRes.results as { value: string }[])[0]?.value);
    const merged = mergeCurrent(have, s.terms.current);
    if (!sameJson(have, merged)) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO ua_state (key, value, updated_at) VALUES ('terms', ?1, ?2)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).bind(JSON.stringify(merged), now),
      );
    }
  }
  // tokenVersion (and the time of the confirmation) are not behind the gate: both only ever move forward.
  if (source === 'rpc') {
    stmts.push(
      env.DB.prepare('UPDATE users SET ua_token_version = MAX(COALESCE(ua_token_version, 0), ?2), ua_checked_at = ?3 WHERE id = ?1').bind(
        userId,
        s.tokenVersion,
        now,
      ),
    );
  } else if (row.ua_token_version === null || s.tokenVersion > row.ua_token_version) {
    stmts.push(
      env.DB.prepare('UPDATE users SET ua_token_version = MAX(COALESCE(ua_token_version, 0), ?2) WHERE id = ?1').bind(
        userId,
        s.tokenVersion,
      ),
    );
  }
  const locked = s.status === 'locked';
  const status = s.status === 'not_found' ? 'deleted' : s.status;
  const restriction = locked && s.restriction ? JSON.stringify(s.restriction) : null;
  const gateSql = terminal ? '' : ` AND (ua_version IS NULL OR ua_version < ${Math.trunc(gate!.below)})`;
  stmts.push(
    env.DB.prepare(
      `UPDATE users SET ua_version = ?2, ua_status = ?3, ua_restricted_until = ?4, ua_restriction = ?5, ua_staff = ?6, ua_terms = ?7
       WHERE id = ?1${gateSql}`,
    ).bind(
      userId,
      s.version,
      status,
      locked ? msOrNull(s.restriction?.expiresAt) : null,
      restriction,
      JSON.stringify(s.staff),
      JSON.stringify(s.terms.accepted),
    ),
  );
  const results = await env.DB.batch(stmts);
  const applied = (results[results.length - 1]?.meta.changes ?? 0) === 1;

  const user = 'user' in s ? s.user : undefined;
  if (applied && user) {
    await mirrorProfile(env, row, user);
    await mirrorLocale(env, userId, row.ua_locale, user.locale);
  }
  return { exists: true, applied, tokenRaised };
}

/** Name, picture and address are UniAuth's (docs/08 B1): follow them. Best effort: an address another row holds is left alone. */
async function mirrorProfile(
  env: Env,
  row: { name: string; avatar_url: string | null; email: string },
  user: { id: string; email: string; displayName: string; avatarUrl: string | null },
): Promise<void> {
  const email = user.email.trim().toLowerCase();
  const avatar = user.avatarUrl ?? '';
  if (row.name === user.displayName && (row.avatar_url ?? '') === avatar && row.email.toLowerCase() === email) return;
  try {
    await env.DB.prepare('UPDATE users SET name = ?2, avatar_url = ?3, email = ?4, updated_at = ?5 WHERE id = ?1')
      .bind(user.id, user.displayName, avatar, email, new Date().toISOString())
      .run();
  } catch (e) {
    console.warn('[standing] profile not mirrored', e instanceof Error ? e.message : 'unknown');
  }
}

/**
 * UniAuth's `users.locale` is the one source of the person's language (docs/08 B4; docs/uniauth-locale.md). `ua_locale` is the value
 * last seen: only when UniAuth's value differs from it (NULL counts) does it replace `site_language`, so a language chosen in the
 * app stays until UniAuth's own changes. Best effort. `held` is `ua_locale` as the caller read it.
 */
export async function mirrorLocale(env: Env, userId: string, held: string | null, incoming: string | null | undefined): Promise<void> {
  if (incoming !== 'zh-TW' && incoming !== 'zh-HK' && incoming !== 'en') return;
  if (held === incoming) return;
  try {
    await env.DB.prepare('UPDATE users SET ua_locale = ?2, site_language = ?2 WHERE id = ?1').bind(userId, incoming).run();
  } catch (e) {
    console.warn('[standing] locale not mirrored', e instanceof Error ? e.message : 'unknown');
  }
}

// ------------------------------------------------------------------------- revalidating --

export interface Revalidated {
  /** The row after the answer, null when UniAuth could not answer (keep what the row says). */
  mirror: Mirror | null;
  tokenRaised: boolean;
}

const inflight = new Map<string, Promise<Revalidated>>();
const failedUntil = new Map<string, number>();
const forcedAt = new Map<string, number>();

/** For unit tests. */
export function _resetStandingState(): void {
  inflight.clear();
  failedUntil.clear();
  forcedAt.clear();
}

function remember(map: Map<string, number>, key: string, value: number): void {
  if (map.size >= MAX_TRACKED) map.clear();
  map.set(key, value);
}

const NOTHING: Revalidated = { mirror: null, tokenRaised: false };

/**
 * Ask UniAuth (getStanding), apply the answer, read the row again. One call at a time per user in this isolate (concurrent requests
 * share it); after a failure none for FAILURE_BACKOFF_MS. `force` is the terms check made because the row says outdated: it is
 * not repeated within FORCED_SPACING_MS. Never throws: an answer that cannot be had is `{ mirror: null }` and the row stands.
 * This is the ONLY place a request makes a UniAuth call (docs/11 S6).
 */
export function revalidate(env: Env, userId: string, opts: { force?: boolean } = {}): Promise<Revalidated> {
  const running = inflight.get(userId);
  if (running) return running;
  const now = Date.now();
  if ((failedUntil.get(userId) ?? 0) > now) return Promise.resolve(NOTHING);
  if (opts.force && now - (forcedAt.get(userId) ?? 0) < FORCED_SPACING_MS) return Promise.resolve(NOTHING);
  if (opts.force) remember(forcedAt, userId, now);
  const p = fetchAndApply(env, userId).finally(() => inflight.delete(userId));
  if (inflight.size >= MAX_TRACKED) inflight.clear();
  inflight.set(userId, p);
  return p;
}

/** getStanding + applyStanding; throws when UniAuth cannot answer (a queue consumer retries the message). */
export async function getAndApply(env: Env, userId: string): Promise<Revalidated> {
  if (!env.AUTH || typeof env.AUTH.getStanding !== 'function') throw new Error('getStanding unavailable');
  const r = await env.AUTH.getStanding({ userId });
  if (!r.ok || !r.data || typeof r.data.version !== 'number') throw new Error(`getStanding ${r.ok ? 'no standing' : r.code}`);
  const applied = await applyStanding(env, r.data, 'rpc');
  return { mirror: await readMirror(env, userId), tokenRaised: applied.tokenRaised };
}

/** getAndApply that never throws, and does not ask again for a while after a failure. Refresh rotation and the terms page use it. */
export async function fetchAndApply(env: Env, userId: string): Promise<Revalidated> {
  try {
    const r = await getAndApply(env, userId);
    failedUntil.delete(userId);
    return r;
  } catch (e) {
    const missing = e instanceof Error && e.message === 'getStanding unavailable';
    if (!missing) console.warn('[standing] getStanding failed, the mirror stands', e instanceof Error ? e.message : 'unknown');
    remember(failedUntil, userId, Date.now() + FAILURE_BACKOFF_MS);
    return NOTHING;
  }
}

/**
 * Write-through: the answer of an RPC that changed the person's standing carries the new one. Never throws (the action it
 * belongs to has already happened); returns whether the sessions must end.
 */
export async function applyFromRpc(env: Env, standing: UniAuthStanding | undefined | null): Promise<boolean> {
  if (!standing || typeof standing.version !== 'number') return false;
  try {
    return (await applyStanding(env, standing, 'rpc')).tokenRaised;
  } catch (e) {
    console.warn('[standing] write-through not applied', e instanceof Error ? e.message : 'unknown');
    return false;
  }
}

// -------------------------------------------------------------------------- shadow mode --

/** The sample of requests compared with the mirror in legacy mode (docs/11 §11 step 2). */
export function sampled(env: Env): boolean {
  const rate = env.UA_STANDING_SAMPLE === undefined ? 0.01 : Number(env.UA_STANDING_SAMPLE);
  return Number.isFinite(rate) && rate > 0 && Math.random() < rate;
}
