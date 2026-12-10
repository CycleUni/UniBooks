import type { Env } from '../env';
import type { UniAuthEventMessage } from '../lib/uniauth';
import { deleteAccount, getUser } from '../services/accounts/users';
import { revokeAllTokensForUser } from '../services/accounts/tokens';
import { mergeAccounts } from '../services/accounts/merge';

/**
 * UNIAUTH_EVENTS consumer (UniAuth docs/02-rpc-api.md §5). Delivery is at-least-once, so each eventId is handled once
 * (KV mark, 2 days). A failure retries the message; the mark is written only after success.
 *   account.deleted : the person deleted the CycleUni account → empty the row like a self-deletion.
 *   account.locked  : UniAuth locked it → end every session here; the next sign-in goes through UniAuth and is refused.
 *   account.merged  : move this product's data from one account to the other (services/accounts/merge.ts), then ack
 *                     ok:true; when a rule refuses it, ack ok:false with the reason and UniAuth keeps both.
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
    case 'account.deleted':
      if (await getUser(env, event.userId)) await deleteAccount(env, event.userId);
      return;
    case 'account.locked':
      await revokeAllTokensForUser(env, event.userId);
      return;
    case 'account.merged':
      if (env.AUTH) {
        const r = await mergeAccounts(env, event.fromUserId, event.toUserId);
        await env.AUTH.ackMerge({ requestId: event.requestId, ...r });
      }
      return;
    default:
      return;
  }
}
