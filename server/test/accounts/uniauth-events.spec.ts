import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { handleUniAuthEvents } from '../../src/queues/uniauthEvents';
import type { UniAuthEvent, UniAuthEventMessage, UniAuthRpc } from '../../src/lib/uniauth';
import { call, createUser, login } from './helpers';

function batch(...bodies: UniAuthEventMessage[]) {
  const acked: string[] = [];
  const retried: string[] = [];
  const messages = bodies.map((body) => ({ body, ack: () => acked.push(body.eventId), retry: () => retried.push(body.eventId) }));
  return { b: { queue: 'uniauth-events-unibooks', messages } as unknown as MessageBatch<unknown>, acked, retried };
}
const ev = (e: UniAuthEvent): UniAuthEventMessage => ({ eventId: crypto.randomUUID(), at: Date.now(), ...e });

describe('UniAuth events', () => {
  it('account.locked ends every session of that user', async () => {
    await createUser('lock@example.com');
    const { refresh } = await login('lock@example.com');
    const id = (await env.DB.prepare("SELECT id FROM users WHERE email = 'lock@example.com'").first<{ id: string }>())!.id;
    const { b, acked } = batch(ev({ type: 'account.locked', userId: id }));
    await handleUniAuthEvents(b, env);
    expect(acked).toHaveLength(1);
    expect((await call('/api/v1/auth/refresh', { body: { refresh_token: refresh } })).status).toBe(401);
  });

  it('account.deleted empties the account once, even when the event arrives twice', async () => {
    const id = await createUser('gone@example.com');
    const e = ev({ type: 'account.deleted', userId: id });
    const first = batch(e);
    await handleUniAuthEvents(first.b, env);
    const again = batch(e);
    await handleUniAuthEvents(again.b, env);
    expect(first.acked).toHaveLength(1);
    expect(again.acked).toHaveLength(1);
    expect(await env.DB.prepare('SELECT id FROM users WHERE id = ? AND email = ?').bind(id, 'gone@example.com').first()).toBeNull();
  });

  it('account.merged is answered "not supported" so UniAuth keeps both accounts', async () => {
    const ackMerge = vi.fn().mockResolvedValue({ ok: true, data: { status: 'failed' } });
    const { b, acked } = batch(ev({ type: 'account.merged', requestId: 'r1', fromUserId: 'a', toUserId: 'b' }));
    await handleUniAuthEvents(b, { ...env, AUTH: { ackMerge } as unknown as UniAuthRpc });
    expect(ackMerge).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'r1', ok: false }));
    expect(acked).toHaveLength(1);
  });

  it('a failing handler retries instead of acknowledging', async () => {
    const ackMerge = vi.fn().mockRejectedValue(new Error('down'));
    const { b, acked, retried } = batch(ev({ type: 'account.merged', requestId: 'r2', fromUserId: 'a', toUserId: 'b' }));
    await handleUniAuthEvents(b, { ...env, AUTH: { ackMerge } as unknown as UniAuthRpc });
    expect(acked).toHaveLength(0);
    expect(retried).toHaveLength(1);
  });
});
