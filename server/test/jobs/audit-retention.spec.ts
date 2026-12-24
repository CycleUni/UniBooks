import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { AUDIT_RETENTION_DAYS, handleScheduled } from '../../src/jobs/index';

const DAY = 86_400_000;
const daysAgo = (d: number) => new Date(Date.now() - d * DAY).toISOString();

async function event(action: string, createdAt: string) {
  await env.DB.prepare(
    `INSERT INTO audit_events (action, target_type, target_id, ip_address, user_agent, details, created_at)
     VALUES (?, 'user', 'u1', '203.0.113.7', 'Test browser', '{}', ?)`,
  )
    .bind(action, createdAt)
    .run();
}

describe('audit log retention', () => {
  it('keeps records for as long as the privacy policy says', () => {
    expect(AUDIT_RETENTION_DAYS).toBe(365);
  });

  it('the nightly run deletes records older than that, and only those', async () => {
    await event('test.old', daysAgo(366));
    await event('test.within', daysAgo(364));
    await event('test.new', daysAgo(0));

    await handleScheduled({ cron: '0 3 * * *' }, env);

    const { results } = await env.DB.prepare("SELECT action FROM audit_events WHERE action LIKE 'test.%' ORDER BY id").all();
    expect(results.map((r) => r.action)).toEqual(['test.within', 'test.new']);
  });
});
