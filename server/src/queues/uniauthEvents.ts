import type { Env } from '../env';
import type { UniAuthEventMessage } from '../lib/uniauth';
import { deleteAccount, getUser } from '../services/accounts/users';
import { revokeAllTokensForUser } from '../services/accounts/tokens';
import { mergeAccounts } from '../services/accounts/merge';
import { clearSchoolPii, markSchoolFresh, syncSchoolMirror } from '../services/accounts/schoolData';
import { uniauthEnabled } from '../services/accounts/uniauth';
import { mirrorMode } from '../services/accounts/standingMode';
import { applyCurrentTerms, applyStanding, getAndApply } from '../services/accounts/standing';
import { dropStaffCache } from '../services/accounts/staffAuthority';
import { dropStanding } from '../services/accounts/uniauthStanding';

/**
 * UNIAUTH_EVENTS consumer (UniAuth docs/02-rpc-api.md §5, docs/11-standing-sync.md §6, §7.1). Delivery is at-least-once and unordered.
 *
 * An event about one person carries that person's whole standing and its version: it is applied to the mirror only when the version
 * is newer than the one held (services/accounts/standing.ts), so a duplicate, a late or a re-sent event changes nothing and needs no
 * de-duplication. Only `account.merged` and `account.deleted` (they move or remove data) are marked in KV by eventId (2 days);
 * in legacy mode (the default, see standingMode.ts) every event is, as before.
 * A failure retries the message; the KV mark is written only after success.
 *
 *   account.locked / account.unlocked / sanction.created / sanction.lifted / standing.changed / staff.changed / school.* :
 *                     apply the standing. UniAuth's tokenVersion going up past the mirror's ends this product's refresh tokens
 *                     (a lock, a password change, a staff member's first passkey). An event without `standing` (a UniAuth on
 *                     UA_STANDING=legacy) is only a signal: in mirror mode getStanding is asked and applied; in legacy mode the
 *                     old handling below runs, which is also what keeps the legacy path correct beside the mirror.
 *   account.deleted : the person deleted the CycleUni account → empty the row like a self-deletion.
 *   account.merged  : move this product's data from one account to the other (services/accounts/merge.ts), then ack
 *                     ok:true; when a rule refuses it, ack ok:false with the reason and UniAuth keeps both.
 *   consent.changed : the platform's current terms version (ordered by `publishedAt`): mirrored, so a request can tell the
 *                     person's accepted version is out of date without asking.
 *   school.pii_cleared : UniAuth's 90-day clearing wiped this person's inactive school PII: the mirror's copies of it (edu_email,
 *                     student_number of inactive or expired region_verifications rows) are set to NULL in one UPDATE. No snapshot, no
 *                     RPC, no standing change; idempotent, and a person with nothing to clear (or no row) is simply acked.
 *   school.changed  : not used here yet.
 * Legacy mode only (UA_STANDING unset or "legacy"): `account.locked` also ends the refresh tokens and every event drops the
 * isolate's cached authority and standing answers; `school.*` re-read getSchoolStatus and overwrite the mirror.
 */
export async function handleUniAuthEvents(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    const event = msg.body as UniAuthEventMessage;
    // Mirror mode: applying a snapshot is idempotent. Legacy mode keeps the old once-per-eventId mark for every event.
    const once = event.type === 'account.merged' || event.type === 'account.deleted' || !mirrorMode(env);
    const mark = `uniauth-event:${event.eventId}`;
    try {
      if (once && (await env.KV.get(mark))) {
        msg.ack();
        continue;
      }
      await apply(event, env);
      if (once) await env.KV.put(mark, '1', { expirationTtl: 2 * 24 * 3600 });
      msg.ack();
    } catch (e) {
      console.error(`[uniauth-events] ${event.type} failed`, e instanceof Error ? e.message : 'unknown');
      msg.retry();
    }
  }
}

async function apply(event: UniAuthEventMessage, env: Env): Promise<void> {
  switch (event.type) {
    case 'account.deleted':
      dropStaffCache(event.userId);
      dropStanding(event.userId);
      if (await getUser(env, event.userId)) await deleteAccount(env, event.userId);
      await revokeAllTokensForUser(env, event.userId);
      return;
    case 'account.merged':
      if (env.AUTH) {
        const r = await mergeAccounts(env, event.fromUserId, event.toUserId);
        await env.AUTH.ackMerge({ requestId: event.requestId, ...r });
      }
      return;
    case 'consent.changed':
      if (uniauthEnabled(env)) await applyCurrentTerms(env, event);
      return;
    case 'school.pii_cleared':
      // A message without a person id (malformed) is acked and ignored, as an unknown type is: a retry cannot fix it.
      if (typeof event.userId === 'string' && event.userId) await clearSchoolPii(env, event.userId);
      return;
    case 'account.locked':
    case 'account.unlocked':
    case 'sanction.created':
    case 'sanction.lifted':
    case 'standing.changed':
    case 'staff.changed':
    case 'school.verified':
    case 'school.verification_revoked':
    case 'school.declared':
    case 'school.student_id_decided':
      await applyPerson(event, env);
      return;
    default:
      return;
  }
}

type PersonEvent = Exclude<Extract<UniAuthEventMessage, { userId: string }>, { type: 'school.pii_cleared' }>;

async function applyPerson(event: PersonEvent, env: Env): Promise<void> {
  const userId = event.userId;
  const mirror = mirrorMode(env);
  let raised = false;
  if (uniauthEnabled(env)) {
    if (event.standing) {
      raised = (await applyStanding(env, event.standing, 'event')).tokenRaised;
    } else if (mirror && (await getUser(env, userId))) {
      // The event is only a signal (an older UniAuth): ask. A call that fails retries the message.
      raised = (await getAndApply(env, userId)).tokenRaised;
    }
  }
  if (mirror) {
    if (raised) await revokeAllTokensForUser(env, userId);
    return;
  }
  // Legacy path, as it was: the caches are dropped, a lock ends the refresh tokens, school events re-read the status.
  dropStaffCache(userId);
  if (event.type === 'account.locked') {
    dropStanding(userId);
    await revokeAllTokensForUser(env, userId);
    return;
  }
  if (event.type.startsWith('school.')) await refreshFromUniauth(env, userId);
}

/** Re-read the person's school status and overwrite the mirror. Local mode has no mirror to overwrite; an unknown person has no row. */
async function refreshFromUniauth(env: Env, userId: string): Promise<void> {
  if (!uniauthEnabled(env) || !env.AUTH) return;
  if (!(await getUser(env, userId))) return;
  const r = await env.AUTH.getSchoolStatus({ userId });
  if (!r.ok) {
    if (r.status === 404) return; // gone at UniAuth too
    throw new Error(`getSchoolStatus ${r.code}`);
  }
  await syncSchoolMirror(env, userId, r.data);
  markSchoolFresh(userId);
}
