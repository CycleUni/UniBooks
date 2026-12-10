import type { Env } from '../env';
import type { UniAuthEventMessage } from '../lib/uniauth';
import { deleteAccount, getUser } from '../services/accounts/users';
import { revokeAllTokensForUser } from '../services/accounts/tokens';
import { mergeAccounts } from '../services/accounts/merge';
import { markSchoolFresh, syncSchoolMirror } from '../services/accounts/schoolData';
import { uniauthEnabled } from '../services/accounts/uniauth';
import { dropStaffCache } from '../services/accounts/staffAuthority';
import { dropStanding } from '../services/accounts/uniauthStanding';

/**
 * UNIAUTH_EVENTS consumer (UniAuth docs/02-rpc-api.md §5). Delivery is at-least-once, so each eventId is handled once
 * (KV mark, 2 days). A failure retries the message; the mark is written only after success.
 *   account.deleted : the person deleted the CycleUni account → empty the row like a self-deletion.
 *   account.locked  : UniAuth locked it → end every refresh token and forget the cached checkSession answer; the next request
 *                     asks UniAuth again (services/accounts/uniauthStanding.ts) and the next sign-in is refused there.
 *   account.merged  : move this product's data from one account to the other (services/accounts/merge.ts), then ack
 *                     ok:true; when a rule refuses it, ack ok:false with the reason and UniAuth keeps both.
 *   school.verified / school.verification_revoked / school.declared / school.student_id_decided : the person's school
 *                     data changed at UniAuth. A signal only (unordered, maybe repeated): read getSchoolStatus again and
 *                     overwrite the local mirror (services/accounts/schoolData.ts). A failed read retries the message.
 *                     UniAuth mails the review result itself, so student_id_decided needs nothing more than the refresh.
 *   staff.changed   : the person's UniBooks staff roles changed at UniAuth → drop the cached authority (services/accounts/staffAuthority.ts);
 *                     the next request asks getStaffScopes. Other isolates catch up within the 60 s cache TTL.
 *   school.changed / consent.changed : not used here yet.
 */
export async function handleUniAuthEvents(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    const event = msg.body as UniAuthEventMessage;
    const mark = `uniauth-event:${event.eventId}`;
    try {
      if (await env.KV.get(mark)) {
        msg.ack();
        continue;
      }
      await apply(event, env);
      await env.KV.put(mark, '1', { expirationTtl: 2 * 24 * 3600 });
      msg.ack();
    } catch (e) {
      console.error(`[uniauth-events] ${event.type} failed`, e instanceof Error ? e.message : 'unknown');
      msg.retry();
    }
  }
}

async function apply(event: UniAuthEventMessage, env: Env): Promise<void> {
  switch (event.type) {
    case 'staff.changed':
      dropStaffCache(event.userId);
      return;
    case 'account.deleted':
      dropStaffCache(event.userId);
      dropStanding(event.userId);
      if (await getUser(env, event.userId)) await deleteAccount(env, event.userId);
      await revokeAllTokensForUser(env, event.userId);
      return;
    case 'account.locked':
      dropStaffCache(event.userId);
      dropStanding(event.userId);
      await revokeAllTokensForUser(env, event.userId);
      return;
    case 'account.merged':
      if (env.AUTH) {
        const r = await mergeAccounts(env, event.fromUserId, event.toUserId);
        await env.AUTH.ackMerge({ requestId: event.requestId, ...r });
      }
      return;
    case 'school.verified':
    case 'school.verification_revoked':
    case 'school.declared':
    case 'school.student_id_decided':
      await refreshFromUniauth(env, event.userId);
      return;
    default:
      return;
  }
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
