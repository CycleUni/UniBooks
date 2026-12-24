import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { deleteAccount } from '../../src/services/accounts/users';
import { handleScheduled } from '../../src/jobs/index';
import { createUser, seedReference } from './helpers';

/** env with a raffle site that records the ids it is told to erase, failing while `down`. */
function withRaffles(down = false) {
  const site = { down, erased: [] as string[] };
  const erase = async (userId: string) => {
    if (site.down) throw new Error('raffle site is down');
    site.erased.push(userId);
    return 1;
  };
  return { site, raffleEnv: { ...env, EVENT: { erase } } as unknown as typeof env };
}

const nightly = (e: typeof env) => handleScheduled({ cron: '0 3 * * *' }, e);

describe("a deleted account's raffle records", () => {
  beforeEach(seedReference);

  it('are erased along with the account', async () => {
    const id = await createUser('raffle-gone@example.com');
    const { site, raffleEnv } = withRaffles();

    await deleteAccount(raffleEnv, id);
    expect(site.erased).toEqual([id]);

    // Nothing is left for the nightly run to do.
    await nightly(raffleEnv);
    expect(site.erased).toEqual([id]);
  });

  it('are erased by a later nightly run when the raffle site could not be reached', async () => {
    const id = await createUser('raffle-later@example.com');
    const { site, raffleEnv } = withRaffles(true);

    await deleteAccount(raffleEnv, id);
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(id).first()).toBeNull();

    await nightly(raffleEnv);
    expect(site.erased).toEqual([]);

    site.down = false;
    await nightly(raffleEnv);
    await nightly(raffleEnv);
    expect(site.erased).toEqual([id]);
  });

  it('are reached through the binding in wrangler.jsonc', async () => {
    expect(await env.EVENT!.erase(crypto.randomUUID())).toBe(0);
  });
});
