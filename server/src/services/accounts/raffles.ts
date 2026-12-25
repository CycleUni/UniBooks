import type { Env } from '../../env';

/** KV: accounts whose raffle records are still to be erased, one key each. */
const PENDING_PREFIX = 'raffle-erase:';

async function erase(env: Env, userId: string): Promise<void> {
  if (!env.EVENT) throw new Error('The EVENT service binding is not configured');
  await env.EVENT.erase(userId);
}

/**
 * Have the raffle site (UniBooks-Event, a database of its own) take a deleted
 * account out of its draw records, which hold the name and masked email of
 * whoever drew. Its being down does not hold up the deletion: the nightly
 * cleanup tries again.
 */
export async function eraseRaffleRecords(env: Env, userId: string): Promise<void> {
  try {
    await erase(env, userId);
  } catch (e) {
    console.error(`[deleteAccount] raffle records of ${userId} left for the nightly cleanup`, e);
    await env.KV.put(PENDING_PREFIX + userId, '1');
  }
}

/** Erase what eraseRaffleRecords could not; returns how many accounts were done. */
export async function retryRaffleErasures(env: Env): Promise<number> {
  let done = 0;
  const { keys } = await env.KV.list({ prefix: PENDING_PREFIX });
  for (const { name } of keys) {
    try {
      await erase(env, name.slice(PENDING_PREFIX.length));
      await env.KV.delete(name);
      done++;
    } catch (e) {
      console.error(`[RaffleErasure] ${name} failed again`, e);
    }
  }
  return done;
}
