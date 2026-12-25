import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { deleteAccount } from '../../src/services/accounts/users';
import { purgeExpiredStudentIdVerifications } from '../../src/jobs';
import { seedConversation, seedListing, seedRegion } from '../messaging/helpers';
import { createUser, seedReference } from './helpers';

const now = () => new Date().toISOString();
const rows = async (sql: string, ...args: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...args)
      .all<Record<string, unknown>>()
  ).results;

let n = 0;

/** An account someone else has a conversation with, so deleting it keeps an anonymized row. */
async function accountOthersKnow() {
  const id = await createUser(`gone-${++n}@example.com`, { first: '小明', last: '王' });
  const seller = await createUser(`seller-${n}@example.com`);
  await seedConversation(id, seller, await seedListing(seller));
  return id;
}

async function studentId(userId: string, number: string, status: string, imageKey: string | null = null) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO student_id_verifications (id, user_id, region_code, school_id, student_number, image_key, status, created_at, updated_at)
     VALUES (?, ?, 'TW', 1, ?, ?, ?, ?, ?)`,
  )
    .bind(id, userId, number, imageKey, status, now(), now())
    .run();
  if (imageKey) await env.R2_PRIVATE.put(imageKey, new Uint8Array([1]));
  return id;
}

describe('deleting an account that others have history with', () => {
  beforeEach(async () => {
    await seedReference();
    await seedRegion();
  });

  it('deletes its student ID records, whatever was decided on them, and their photos', async () => {
    const id = await accountOthersKnow();
    const photo = `student-ids/${id}/card.jpg`;
    await studentId(id, `A${n}01`, 'approved');
    await studentId(id, `A${n}02`, 'rejected');
    await studentId(id, `A${n}03`, 'pending', photo);

    await deleteAccount(env, id);

    expect(await rows('SELECT name, deleted_at IS NOT NULL AS gone FROM users WHERE id = ?', id)).toEqual([
      { name: 'Deleted account', gone: 1 },
    ]);
    expect(await rows('SELECT * FROM student_id_verifications WHERE user_id = ?', id)).toEqual([]);
    expect(await env.R2_PRIVATE.head(photo)).toBeNull();
  });

  it('keeps no student number when a photo cannot be deleted yet, and the nightly cleanup deletes the photo', async () => {
    const id = await createUser(`photo-${++n}@example.com`);
    const photo = `student-ids/${id}/card.jpg`;
    await studentId(id, `B${n}01`, 'pending', photo);
    const failing = {
      ...env,
      R2_PRIVATE: { delete: async () => Promise.reject(new Error('R2 is down')) },
    } as unknown as typeof env;

    await deleteAccount(failing, id);
    expect(await rows('SELECT status, student_number, image_key FROM student_id_verifications WHERE user_id = ?', id)).toEqual([
      { status: 'cancelled', student_number: '', image_key: photo },
    ]);

    await purgeExpiredStudentIdVerifications(env);
    expect(await env.R2_PRIVATE.head(photo)).toBeNull();
  });

  it('deletes its book drive registrations and course requests', async () => {
    const id = await accountOthersKnow();
    const other = await createUser(`other-${n}@example.com`);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO books (id, region_code, title, source, created_at) VALUES (?1, 'TW', 'Calculus', 'manual', ?2)`).bind(
        `book-${n}`,
        now(),
      ),
      env.DB.prepare(
        `INSERT INTO organizations (id, region_code, school_id, name, created_at, updated_at) VALUES (?1, 'TW', 1, ?1, ?2, ?2)`,
      ).bind(`org-${n}`, now()),
      env.DB.prepare(
        `INSERT INTO book_drives (id, organization_id, region_code, title, created_at, updated_at) VALUES (?1, ?2, 'TW', 'Drive', ?3, ?3)`,
      ).bind(`drive-${n}`, `org-${n}`, now()),
      ...[id, other].map((user) =>
        env.DB.prepare(
          `INSERT INTO drive_claims (id, drive_id, book_id, user_id, student_number, department, grade, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'C001', '資訊管理學系', 2, ?5, ?5)`,
        ).bind(crypto.randomUUID(), `drive-${n}`, `book-${n}`, user, now()),
      ),
      ...[id, other].map((user) =>
        env.DB.prepare(
          `INSERT INTO course_wants (id, region_code, user_id, school_id, course_key, course_name, created_at)
           VALUES (?, 'TW', ?, 1, 'calculus', 'Calculus', ?)`,
        ).bind(crypto.randomUUID(), user, now()),
      ),
    ]);

    await deleteAccount(env, id);

    expect(await rows('SELECT user_id FROM drive_claims WHERE drive_id = ?', `drive-${n}`)).toEqual([{ user_id: other }]);
    expect(await rows('SELECT user_id FROM course_wants WHERE user_id IN (?, ?)', id, other)).toEqual([{ user_id: other }]);
  });
});
