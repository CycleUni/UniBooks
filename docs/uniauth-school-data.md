# School data under UniAuth (`AUTH_BACKEND=uniauth`)

Design on the UniAuth side: `UniAuth/docs/06-school-verification.md` (rules, errors, events) and `docs/02-rpc-api.md` §3.6.

## Who owns what

| UniBooks keeps (policy) | UniAuth owns (facts) |
| --- | --- |
| `schools.requires_verification`, `allows_student_id_verification`, `student_email_domain`; `school_requests`; who may sell or buy (`assertMayTrade`) | school e-mail verification (e-mail and campus Google), student-ID requests, review and images, the declared school and the "already asked" stamp, expiry, reminder mails |

UniBooks checks its policy BEFORE calling UniAuth: campus-address shape and known school (`acct.errEduEmail` vs `acct.errSchoolNotSupported`), the school being an active UniBooks school, `allows_student_id_verification`. Everything else is UniAuth's answer and its error codes (`school.err*`) pass through unchanged, 409s included (local mode keeps its 400s). The client branches on the `code`, never on the status.

## Cutover order

1. Freeze school writes in UniBooks (maintenance mode) and export: `schools`, `users`, `region_verifications`, `student_id_verifications`, `user_schools`.
2. Import into UniAuth with `UniAuth/api/scripts/migrate-unibooks-school.mjs` (SQL, report, photo list; see `UniAuth/docs/03-unibooks-migration.md`, section "School verification data"). Resolve every conflict in the report first, apply the SQL, move the pending photos.
3. Prerequisites at UniAuth: the hosted page `/account/verify-school-email` (the link in the verification e-mail) and an admin screen for student-ID review (`/admin/student-id-requests` is API only until web ships it; UniBooks' admin notice links to `/account`); region-scoped UniBooks staff cannot review there (UniAuth has platform admins only). Register UniBooks' Google client id in `google_audiences` (campus Google verification is checked there) and confirm the `uniauth-events-unibooks` queue and its dead-letter queue exist (`wrangler queues create uniauth-events-unibooks` and `wrangler queues create uniauth-events-unibooks-dlq`; the consumer in `server/wrangler.jsonc` names both).
4. Deploy UniBooks, then set `AUTH_BACKEND=uniauth`. The three old tables are not dropped.
5. First reads refresh the local copy from UniAuth (see below), so nothing has to be copied back. A user's copy is replaced on their next `/me`, on any `school.*` event, or on the next page that probes it.

Links in verification e-mails sent by UniBooks before the cutover (24 h) stop working: `POST /auth/verify` answers 404 under uniauth, new links open UniAuth's page `/account/verify-school-email`.

Rolling back (`AUTH_BACKEND=local`): after the cutover `region_verifications`, `user_schools` and `school_prompted_at` hold UniAuth-derived data (see the local copy below), and `student_id_verifications` is stale. To go back, restore the three tables from the step-1 export, and accept that anything verified or reviewed at UniAuth after the export has to be re-entered by hand.

## Where UniBooks reads from afterwards

| Data | Source |
| --- | --- |
| Own status (`/me`, `GET /auth/verify/student-id`, the verification page) | `getSchoolStatus`, uncached, written through to the local copy |
| Declared school, skip, clear | `declareSchool` (PUT `/auth/me/school`); the lock by a live verification is UniAuth's `school.errLockedByVerification` |
| Start / renew / Google / unbind | `startSchoolEmailVerification`, `verifySchoolEmailWithGoogle`, `unbindSchoolVerification` |
| Student-ID upload, status, cancel | `submitStudentIdVerification`, `getSchoolStatus`, `cancelStudentIdVerification` |
| Student number for a drive claim (`drives/claims`) | `getSchoolStatus`, uncached |
| Other people's badges, schools, trade checks (`isVerifiedIn`, `assertMayTrade`, listings, orders, chats) | the local copy, checked against `getSchoolStatuses` (one call per 200 users) |
| Review, approve, reject, revoke | UniAuth's admin API only. UniBooks' admin student-ID screen shows a notice and a link, and its routes answer 409 `admin.errManagedAtUniauth`; staff-made verification edits in the admin user PATCH answer 409 `admin.errSchoolDataAtUniauth` |

Because of that derivation, the admin school edits that would orphan verifications are refused under uniauth: changing a school's `code` or `region` (PATCH `/admin/schools/:id`, and a changed code in the bulk import) answers 409 `admin.errSchoolIdAtUniauth`; other edits (names, domains, the policy flags) work. Merge or rename schools at UniAuth first, then here.

School ids: UniAuth's are `<REGION>-<CODE>` (`TW-NTU`). UniBooks has no stored `auth_school_id` column; the id is derived from `schools.region_code` and `schools.code` (the same rule the import tool uses) and mapped back through every school row, inactive ones included (`services/accounts/schoolData.ts`). A UniAuth school with no UniBooks row is skipped in the copy.

## The local copy ("mirror") and why it exists

`region_verifications`, `user_schools` and `users.school_prompted_at` stay in use as a derived copy, because SQL cannot call an RPC: seller badges and school names on a page of listings, orders and chats, the admin user filters (the region-manager scope is an authorization filter), school user counts and stats, the waitlist counts. Under uniauth UniBooks never decides into these tables; they are only overwritten with UniAuth's answer:

- `syncSchoolMirror`: a `getSchoolStatus` answer replaces the user's rows. Used by `/me`, write-through after each school RPC, and the events.
- `probeSchoolMirror`: for the users of a page, one `getSchoolStatuses` call (isolate memory throttle, one minute per user) is compared with the copy; only users that differ get a full `getSchoolStatus`. An RPC failure serves the copy and logs. Expiry is judged at read time from `expires_at`: it sends no event.
- Events (`school.verified`, `school.verification_revoked`, `school.declared`, `school.student_id_decided`) are a signal: the consumer re-reads `getSchoolStatus` and overwrites. A failed read retries the message. Duplicates are dropped by `eventId`.
- `student_id_verifications` is not copied: requests, numbers and images are read from UniAuth when needed. The old table is legacy and read-only.

Switched off under uniauth so nothing runs twice: the 30-day expiry reminder and the 30-day student-ID cleanup cron (UniAuth runs both), the account-merge moves of the three tables (UniAuth moves them and re-sends `school.verified` / `school.declared` for the surviving account; only the retired account's copy is dropped), the old two-step student-ID upload routes, and `POST /auth/verify`.

## Student-ID upload and the size limit

`POST /auth/verify/student-id` takes `multipart/form-data` (`school`, `student_number`, `image`). The route refuses a declared `Content-Length` above 5 MiB plus 64 KiB before reading the body, then checks the file (at most 5 MiB, magic bytes) and forwards the bytes in one `submitStudentIdVerification` call. Nothing is written to UniBooks' R2. The Workers RPC message size limit over a service binding has not been measured with a real 5 MiB payload; if it proves too small the fallback named in the UniAuth doc is a `ReadableStream`.

## Fixed errors

`UNIAUTH_SCHOOL_ERRORS` in `services/accounts/uniauthSchool.ts` lists the codes UniAuth sends through, so the client i18n key scan sees them; each has a text in en, zh-TW and zh-HK.

## With `UA_STANDING=mirror`

The standing snapshot (`school`: `promptedAt`, declared schools, verifications without e-mail or student number) is applied to the same mirror tables by `schoolMirrorStatements` under the version gate (an older snapshot cannot undo a newer one; unchanged rows are not written; `edu_email` and `student_number` are kept, because the snapshot does not carry them). In this mode:

- `probeSchoolMirror` and the `/me` `getSchoolStatus` refresh do nothing; the events, the sign-in result and the school RPC results carry the snapshot.
- The school actions (`declareSchool`, verification start/Google/unbind) apply the returned `standing`, then still read `getSchoolStatus` once, because that is where the campus address and student number come from. That is a user action, not the request path. The drive claim still reads `getSchoolStatus` at claim time.
- School events no longer cause a `getSchoolStatus` read; an event without a snapshot (older UniAuth) is answered by `getStanding`.
- Expiry is still judged at read time from `expires_at`.

In the default `legacy` mode everything in the sections above is unchanged; the snapshot is applied to the mirror in addition (kept warm), but the probes and reads decide.
