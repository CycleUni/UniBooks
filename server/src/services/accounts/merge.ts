/**
 * Account merge, the UniBooks side of UniAuth's `account.merged` event (UniAuth docs/02-rpc-api.md, ackMerge):
 * everything UniBooks stores for `from` moves to `to`, then `from` is retired. One db.batch, so it is all or nothing;
 * the answer is ok:true (done, or already done: the event is at-least-once) or ok:false with a short reason and
 * nothing moved, after which UniAuth keeps both accounts.
 *
 * Refused (nothing moves):
 *   - the target is deactivated or deleted;
 *   - the source is banned and the target is not (a merge must not shed a ban);
 *   - the source has a higher role than the target (staff/admin rights never move silently; roles are resolved by hand);
 *   - any order or chat exists between the two accounts (it would become a trade with oneself);
 *   - both accounts hold an open order, or a chat, on the same listing as buyer, or both claim the same book in a drive
 *     (their unique indexes would collide).
 *
 * Per table:
 *   re-keyed to the target : listings, orders, order items, reviews, conversations, conversation listings, listing /
 *     chat / book reports, drive claims, audit actor, and every "by" column (reviewed/resolved/added/created/intake/pick-up).
 *   re-keyed, target wins on a clash (the source's clashing row is deleted, or cancelled/dismissed where it is a
 *     workflow row): declared schools, region verifications (an inactive target row yields to an active source row),
 *     pending student-ID verifications, pending school requests, open book reports, book requests (subscriptions), course
 *     wants, staff managed regions, organization admins, book-drive staff.
 *   deleted (per-account state): refresh tokens (revokeAllTokensForUser), one-time tokens, push devices, passkeys.
 *   not moved: chat message history inside the ChatRoom Durable Objects keeps the old sender id; R2 files stay at their
 *     old keys (URLs unchanged); the ads database only holds an optional advertiser link, which is moved when the
 *     target has none and cleared otherwise.
 *   target row: if it does not exist yet it is created from the source (name, role, avatar, ban, preferences) with the
 *     placeholder e-mail merged-target+<id>@invalid.unibooks, which the target's next UniAuth sign-in overwrites.
 *   source row: kept but retired (inactive, e-mail merged+<id>@invalid.unibooks, no password, no Google id).
 */
import type { Env } from '../../env';
import { nowIso } from '../../lib/time';
import { revokeAllTokensForUser } from './tokens';
import { restrictedNow } from './restriction';

export type MergeResult = { ok: true } | { ok: false; reason: string };

interface Row {
  id: string;
  email: string;
  role: string;
  is_active: number;
  ua_status: string | null;
  ua_restricted_until: number | null;
  deleted_at: string | null;
}

const RANK: Record<string, number> = { user: 0, staff: 1, admin: 2 };
const OPEN = "('pending','accepted','handed_over')";

export async function mergeAccounts(env: Env, from: string, to: string): Promise<MergeResult> {
  if (from === to) return { ok: true };
  const db = env.DB;
  const getRow = (id: string) =>
    db
      .prepare('SELECT id, email, role, is_active, ua_status, ua_restricted_until, deleted_at FROM users WHERE id = ?')
      .bind(id)
      .first<Row>();
  const src = await getRow(from);
  // Gone, deleted or already retired by an earlier delivery: nothing left to move.
  if (!src || src.deleted_at || (!src.is_active && src.email.startsWith('merged+'))) return { ok: true };
  const dst = await getRow(to);
  if (dst && (dst.deleted_at || !dst.is_active)) return { ok: false, reason: 'unibooks target account is closed' };
  if (dst && restrictedNow(src) && !restrictedNow(dst)) return { ok: false, reason: 'unibooks source account is restricted' };
  if (dst && (RANK[src.role] ?? 0) > (RANK[dst.role] ?? 0)) return { ok: false, reason: 'unibooks source account has a higher role' };

  const hit = async (sql: string) => (await db.prepare(sql).bind(from, to).first()) !== null;
  if (
    await hit(
      `SELECT 1 FROM orders WHERE (buyer_id = ?1 AND seller_id = ?2) OR (buyer_id = ?2 AND seller_id = ?1)
       UNION ALL SELECT 1 FROM conversations WHERE (buyer_id = ?1 AND seller_id = ?2) OR (buyer_id = ?2 AND seller_id = ?1) LIMIT 1`,
    )
  )
    return { ok: false, reason: 'unibooks has orders or chats between the two accounts' };
  if (
    await hit(
      `SELECT 1 FROM order_items a JOIN order_items b ON a.listing_id = b.listing_id
         WHERE a.buyer_id = ?1 AND b.buyer_id = ?2 AND a.is_open = 1 AND b.is_open = 1
       UNION ALL SELECT 1 FROM orders a JOIN orders b ON a.listing_id = b.listing_id
         WHERE a.buyer_id = ?1 AND b.buyer_id = ?2 AND a.status IN ${OPEN} AND b.status IN ${OPEN}
       UNION ALL SELECT 1 FROM conversations a JOIN conversations b ON a.listing_id = b.listing_id
         WHERE a.buyer_id = ?1 AND b.buyer_id = ?2 LIMIT 1`,
    )
  )
    return { ok: false, reason: 'unibooks both accounts have an order or chat on the same listing' };
  if (
    await hit(
      `SELECT 1 FROM drive_claims a JOIN drive_claims b ON a.drive_id = b.drive_id AND a.book_id = b.book_id
         WHERE a.user_id = ?1 AND b.user_id = ?2 LIMIT 1`,
    )
  )
    return { ok: false, reason: 'unibooks both accounts claim the same book in a book drive' };

  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];
  // ?1 = source, ?2 = target, ?3 = extra; bind only as many as the statement names.
  const run = (sql: string, ...extra: unknown[]) => {
    const n = Math.max(...[...sql.matchAll(/\?(\d)/g)].map((m) => Number(m[1])));
    stmts.push(db.prepare(sql).bind(...[from, to, ...extra].slice(0, n)));
  };

  if (!dst) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO users (id, email, name, first_name, last_name, avatar_url, show_avatar, role, is_active, ban_reason,
             notify_new_message_email, notify_push, email_language, site_language, site_region, created_at, updated_at)
           SELECT ?2, ?3, name, first_name, last_name, avatar_url, show_avatar, role, 1, ban_reason,
             notify_new_message_email, notify_push, email_language, site_language, site_region, created_at, ?4
           FROM users WHERE id = ?1`,
        )
        .bind(from, to, `merged-target+${to}@invalid.unibooks`, now),
    );
  }

  // Per-account state: deleted (sessions are revoked after the batch).
  for (const t of ['one_time_tokens', 'push_devices', 'passkeys']) run(`DELETE FROM ${t} WHERE user_id = ?1`);

  if (env.AUTH_BACKEND === 'uniauth') {
    // School data is UniAuth's and it moves it itself when the merge commits, then re-sends school.verified and
    // school.declared for the surviving account (docs/06 §9), which refreshes that account's mirror here. Only the
    // retired account's mirror rows go. Its legacy student-ID rows stay as they are (read-only).
    run('DELETE FROM user_schools WHERE user_id = ?1');
    run('DELETE FROM region_verifications WHERE user_id = ?1');
  } else {
    // Rows keyed by (user, x): the target keeps its own row on a clash, the source's moves otherwise.
    run('DELETE FROM user_schools WHERE user_id = ?1 AND region_code IN (SELECT region_code FROM user_schools WHERE user_id = ?2)');
    run('UPDATE user_schools SET user_id = ?2 WHERE user_id = ?1');
    run(
      `DELETE FROM region_verifications WHERE user_id = ?2 AND is_active = 0
         AND region_code IN (SELECT region_code FROM region_verifications WHERE user_id = ?1 AND is_active = 1)`,
    );
    run(
      'DELETE FROM region_verifications WHERE user_id = ?1 AND region_code IN (SELECT region_code FROM region_verifications WHERE user_id = ?2)',
    );
    run('UPDATE region_verifications SET user_id = ?2 WHERE user_id = ?1');
    run(
      `UPDATE student_id_verifications SET status = 'cancelled', updated_at = ?3
         WHERE user_id = ?1 AND status = 'pending'
           AND region_code IN (SELECT region_code FROM student_id_verifications WHERE user_id = ?2 AND status = 'pending')`,
      now,
    );
    run('UPDATE student_id_verifications SET user_id = ?2 WHERE user_id = ?1');
    run('UPDATE student_id_verifications SET reviewed_by_id = ?2 WHERE reviewed_by_id = ?1');
  }
  run(
    `DELETE FROM school_requests WHERE user_id = ?1 AND status = 'pending' AND EXISTS (
       SELECT 1 FROM school_requests o WHERE o.user_id = ?2 AND o.status = 'pending'
         AND o.region_code = school_requests.region_code AND lower(o.school_name) = lower(school_requests.school_name))`,
  );
  run('UPDATE school_requests SET user_id = ?2 WHERE user_id = ?1');
  run('DELETE FROM subscriptions WHERE user_id = ?1 AND book_id IN (SELECT book_id FROM subscriptions WHERE user_id = ?2)');
  run('UPDATE subscriptions SET user_id = ?2 WHERE user_id = ?1');
  run(
    `DELETE FROM course_wants WHERE user_id = ?1 AND EXISTS (
       SELECT 1 FROM course_wants o WHERE o.user_id = ?2 AND o.school_id = course_wants.school_id AND o.course_key = course_wants.course_key)`,
  );
  run('UPDATE course_wants SET user_id = ?2 WHERE user_id = ?1');
  run(
    'DELETE FROM staff_managed_regions WHERE user_id = ?1 AND region_code IN (SELECT region_code FROM staff_managed_regions WHERE user_id = ?2)',
  );
  run('UPDATE staff_managed_regions SET user_id = ?2 WHERE user_id = ?1');
  run(
    'DELETE FROM organization_admins WHERE user_id = ?1 AND organization_id IN (SELECT organization_id FROM organization_admins WHERE user_id = ?2)',
  );
  run('UPDATE organization_admins SET user_id = ?2 WHERE user_id = ?1');
  run('DELETE FROM book_drive_staff WHERE user_id = ?1 AND drive_id IN (SELECT drive_id FROM book_drive_staff WHERE user_id = ?2)');
  run('UPDATE book_drive_staff SET user_id = ?2 WHERE user_id = ?1');
  run(
    `UPDATE book_reports SET status = 'dismissed' WHERE reporter_id = ?1 AND status = 'open'
       AND book_id IN (SELECT book_id FROM book_reports WHERE reporter_id = ?2 AND status = 'open')`,
  );

  // Everything else is re-keyed as is.
  const rekey: [string, string][] = [
    ['drive_claims', 'user_id'],
    ['listings', 'seller_id'],
    ['listings', 'locked_by_id'],
    ['orders', 'buyer_id'],
    ['orders', 'seller_id'],
    ['order_items', 'buyer_id'],
    ['reviews', 'reviewer_id'],
    ['reviews', 'reviewee_id'],
    ['conversations', 'buyer_id'],
    ['conversations', 'seller_id'],
    ['conversation_listings', 'added_by_id'],
    ['reports', 'reporter_id'],
    ['reports', 'seller_id'],
    ['chat_reports', 'reporter_id'],
    ['chat_reports', 'reported_party_id'],
    ['book_reports', 'reporter_id'],
    ['book_reports', 'resolved_by_id'],
    ['books', 'reviewed_by_id'],
    ['audit_events', 'actor_id'],
    ['organization_admins', 'added_by_id'],
    ['book_drives', 'created_by_id'],
    ['book_drive_staff', 'added_by_id'],
    ['drive_copies', 'intake_by_id'],
    ['drive_copies', 'picked_up_by_id'],
  ];
  for (const [t, c] of rekey) run(`UPDATE ${t} SET ${c} = ?2 WHERE ${c} = ?1`);

  stmts.push(
    db
      .prepare(
        `INSERT INTO audit_events (actor_id, action, target_type, target_id, details, created_at) VALUES (?1, 'account.merged', 'user', ?2, ?3, ?4)`,
      )
      .bind(to, from, JSON.stringify({ from, to }), now),
  );
  // Retire the source: its address is freed, it cannot sign in.
  stmts.push(
    db
      .prepare(
        `UPDATE users SET is_active = 0, email = ?3, password_hash = NULL, google_id = NULL, passkey_2fa = 0, updated_at = ?4
         WHERE id = ?1`,
      )
      .bind(from, to, `merged+${from}@invalid.unibooks`, now),
  );
  await db.batch(stmts);

  await revokeAllTokensForUser(env, from);
  // The ads database is separate (not part of the batch); repeating this is harmless.
  await env.DB_ADS.batch([
    env.DB_ADS.prepare(
      'UPDATE advertisers SET user_id = ?2 WHERE user_id = ?1 AND NOT EXISTS (SELECT 1 FROM advertisers WHERE user_id = ?2)',
    ).bind(from, to),
    env.DB_ADS.prepare('UPDATE advertisers SET user_id = NULL WHERE user_id = ?1').bind(from),
  ]);
  return { ok: true };
}
