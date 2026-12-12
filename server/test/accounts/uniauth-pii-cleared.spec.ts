import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleUniAuthEvents } from '../../src/queues/uniauthEvents';
import type { UniAuthEventMessage } from '../../src/lib/uniauth';
import { createUser, seedReference } from './helpers';
import { countingAuth, deliver, legacyEnv, mirrorEnv } from './standing-helpers';

const PAST = new Date(Date.now() - 100 * 86_400_000).toISOString();
const FUTURE = new Date(Date.now() + 100 * 86_400_000).toISOString();
const NOW = new Date().toISOString();

async function verification(userId: string, region: string, school: number, email: string, number: string | null, over: { active: number; expires: string | null }) {
  await env.DB.prepare(
    `INSERT INTO region_verifications (user_id, region_code, school_id, edu_email, method, student_number, verified_at, expires_at, is_active, created_at)
     VALUES (?, ?, ?, ?, 'email', ?, ?, ?, ?, ?)`,
  )
    .bind(userId, region, school, email, number, NOW, over.expires, over.active, NOW)
    .run();
}
const rows = (userId: string) =>
  env.DB.prepare('SELECT region_code, edu_email, student_number, method, is_active FROM region_verifications WHERE user_id = ? ORDER BY region_code')
    .bind(userId)
    .all<{ region_code: string; edu_email: string | null; student_number: string | null; method: string; is_active: number }>()
    .then((r) => r.results);

beforeEach(seedReference);

describe('school.pii_cleared', () => {
  it('clears the copies of an inactive and of an expired verification, keeps the rows, a live one and other people', async () => {
    const a = await createUser('pii-a@example.com');
    const b = await createUser('pii-b@example.com');
    await verification(a, 'TW', 1, 'a@ntu.edu.tw', 'B01', { active: 0, expires: FUTURE }); // revoked
    await verification(a, 'HK', 2, 'a@hku.hk', 'H02', { active: 1, expires: FUTURE }); // live
    await verification(b, 'TW', 1, 'b@ntu.edu.tw', 'B02', { active: 1, expires: PAST }); // expired, not renewed
    const auth = countingAuth();
    const res = await deliver(mirrorEnv(auth.AUTH), { type: 'school.pii_cleared', userId: a, clearedAt: Date.now() });
    expect(res.acked).toHaveLength(1);
    expect(await rows(a)).toEqual([
      { region_code: 'HK', edu_email: 'a@hku.hk', student_number: 'H02', method: 'email', is_active: 1 },
      { region_code: 'TW', edu_email: null, student_number: null, method: 'email', is_active: 0 },
    ]);
    // the other person is untouched until their own event
    expect((await rows(b))[0]).toMatchObject({ edu_email: 'b@ntu.edu.tw', student_number: 'B02' });
    await deliver(mirrorEnv(auth.AUTH), { type: 'school.pii_cleared', userId: b, clearedAt: Date.now() });
    expect(await rows(b)).toEqual([{ region_code: 'TW', edu_email: null, student_number: null, method: 'email', is_active: 1 }]);
    expect(auth.count()).toBe(0); // zero RPC
  });

  it('is idempotent on re-delivery and in legacy mode, and does not write the second time', async () => {
    const a = await createUser('pii-i@example.com');
    await verification(a, 'TW', 1, 'i@ntu.edu.tw', null, { active: 0, expires: null });
    const e = { type: 'school.pii_cleared' as const, userId: a, clearedAt: Date.now() };
    const auth = countingAuth();
    await deliver(legacyEnv(auth.AUTH), e);
    const again = await deliver(legacyEnv(auth.AUTH), e);
    expect(again.acked).toHaveLength(1);
    expect(await rows(a)).toMatchObject([{ edu_email: null, student_number: null }]);
    const { clearSchoolPii } = await import('../../src/services/accounts/schoolData');
    expect(await clearSchoolPii(env, a)).toBe(0);
    expect(auth.count()).toBe(0);
  });

  it('an unknown user, a user with nothing to clear and a message without a user are acked, not retried', async () => {
    const c = await createUser('pii-none@example.com');
    const r = await deliver(
      mirrorEnv(countingAuth().AUTH),
      { type: 'school.pii_cleared', userId: 'nobody', clearedAt: 1 },
      { type: 'school.pii_cleared', userId: c, clearedAt: 1 },
      { type: 'school.pii_cleared', clearedAt: 1 } as never,
    );
    expect(r.acked).toHaveLength(3);
    expect(r.retried).toHaveLength(0);
  });

  it('a database failure retries the message (so the DLQ takes it after max_retries)', async () => {
    const a = await createUser('pii-f@example.com');
    await verification(a, 'TW', 1, 'f@ntu.edu.tw', 'F1', { active: 0, expires: null });
    const failing = { ...env, DB: { prepare: () => { throw new Error('D1 down'); } } } as unknown as typeof env;
    const acked: string[] = [];
    const retried: string[] = [];
    const body: UniAuthEventMessage = { type: 'school.pii_cleared', userId: a, clearedAt: 1, eventId: crypto.randomUUID(), at: Date.now() };
    const msg = { body, ack: () => acked.push('a'), retry: () => retried.push('r') };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await handleUniAuthEvents({ queue: 'q', messages: [msg] } as unknown as MessageBatch<unknown>, failing);
    expect(acked).toHaveLength(0);
    expect(retried).toHaveLength(1);
    expect((await rows(a))[0]!.edu_email).toBe('f@ntu.edu.tw'); // not lost, a redelivery clears it
    await handleUniAuthEvents({ queue: 'q', messages: [msg] } as unknown as MessageBatch<unknown>, env);
    expect((await rows(a))[0]!.edu_email).toBeNull();
  });
});
