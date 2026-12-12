# Staff and admin roles under UniAuth (`AUTH_BACKEND=uniauth`)

Design on the UniAuth side: `UniAuth/docs/07-admin-roles.md` (roles, scopes, events) and `docs/02-rpc-api.md` §3.7. Migration tool: `UniAuth/docs/03-unibooks-migration.md`, section "員工角色".

## What changes

With `AUTH_BACKEND=uniauth`, who is a UniBooks admin or regional staff member is decided by UniAuth's staff roles. `users.role` and `staff_managed_regions` are **not read** (local mode is untouched and still reads them).

| UniAuth permission | Meaning here |
| --- | --- |
| `unibooks.admin` (global) | `role: 'admin'`, every region (the old `isAdmin`). Granted by the role `unibooks_admin`. |
| `unibooks.staff` | `role: 'staff'` (the old `isStaff`). `managed_regions` = the permission's `regions`; a global grant means every region (`null` inside the server). Granted by `unibooks_staff` per region. |

The code is `server/src/services/accounts/staffAuthority.ts`. `authMiddleware` asks `getStaffScopes({userId})` and puts `role`, `isStaff`, `isAdmin` and `managedRegions` on the request's user, so every existing check (`requireStaff`, `requireAdmin`, `scopeOf`, `managedRegionCodes`, `/auth/me`, the chat moderator check) keeps its shape and gets UniAuth's answer. The client sees the same `role` and `managed_regions` as before.

## Cache, events, and when UniAuth is down

- Isolate memory, per user, at most **60 s**, and only a **grant** (staff or admin) is kept. A "no powers" answer is never cached, so a fresh grant works on the next request and an outage cannot freeze a denial.
- A `staff.changed` event (and `account.locked` / `account.deleted`) drops that user's entry in the isolate that consumes the event. Other isolates catch up within the TTL, which is the longest a revoked grant can keep working.
- **Fail closed.** If `getStaffScopes` is refused, throws, or the binding is missing, that request has **no staff powers** (the admin API answers 403, `/auth/me` says `role: 'user'`). A cached grant is not used past its TTL. Normal user functions (listings, orders, chat, account) do not depend on it and keep working.
- Cost: every authenticated request of a non-staff user makes one `getStaffScopes` call (denials are not cached, as UniAuth's docs advise). It is a service binding in the same colo.
- Admin user lists show other people's role by the same call; that display copy (denials included) is cached 60 s and never used for a decision.

## What stays local

Ban and active flags, the organization/drive roles (`organization_admins`, `book_drive_staff`: not site staff), the `users.role` column itself (left as it was, ignored), `staff_managed_regions` (kept for rollback, no longer read or written in this mode).

## Role editing

`PATCH /admin/managers/:id` answers **409 `admin.errRolesAtUniauth`** (with `admin_url`) in this mode, and `GET /admin/users?role=managers` answers an empty page with `managed_by: 'uniauth'` and `admin_url`. The managers page shows a notice linking to <https://cycleuni.com/account/admin>. Student-ID review is the same: the notice there links to the admin app too (regional reviewers work there with the `student_id_reviewer` role).

## Second factor

UniAuth cannot enforce passkeys inside UniBooks (the RPC receives only a `userId`). UniBooks does **not** add a requirement for admin sessions: an admin or staff session is an ordinary UniBooks access token. The only existing protections are the sign-in itself (UniAuth, which can require a passkey per account, `passkeyRequired`), the 15-minute re-authentication for adding or removing sign-in methods (`requireRecentSignIn`), and that staff accounts cannot remove their password (local rule). A passkey requirement for admin sessions would be new work (UniCou has `requireSecondFactor` as a model).

## Cutover order

1. Import users and the school master into UniAuth first (`staff_roles` has foreign keys to users, regions and schools); see the account and school migrations.
2. Run the staff-role migration (`UniAuth/api/scripts/migrate-staff-roles.mjs` over `users WHERE role != 'user'` and `staff_managed_regions`), resolve every conflict, apply `staff-import.sql`, and check with `GET /admin/staff`. Staff with no managed region are not granted (they see nothing today): list them from the report notes. The tool does not make anyone a `platform_admin`; decide that by hand.
3. Deploy this UniBooks version **with `AUTH_BACKEND=local`** (nothing changes yet). Confirm the queue `uniauth-events-unibooks` is bound, so `staff.changed` reaches the consumer. Its consumer retries 5 times and then moves the message to the dead-letter queue `uniauth-events-unibooks-dlq`; create that queue before deploying (`wrangler queues create uniauth-events-unibooks-dlq`, once per account), otherwise the deploy fails.
4. Switch `AUTH_BACKEND=uniauth` only when step 2's grants are in place: from that request on the local role is ignored. A person without a UniAuth grant loses admin power immediately.
5. After the switch, change roles only in the UniAuth admin. Keep `users.role` and `staff_managed_regions` unchanged for a release as the rollback record.

Rollback (`AUTH_BACKEND=local`): the local columns are used again exactly as they were left; any role changes made at UniAuth since the cutover have to be repeated locally.

## Standing mirror (`UA_STANDING=mirror`): no UniAuth call on the request path

Everything above describes the **legacy** path (`UA_STANDING` unset or `legacy`, the default): `getStaffScopes` and `checkSession` per request behind 60 s caches. With `AUTH_BACKEND=uniauth` and `UA_STANDING=mirror` the request path asks UniAuth nothing. Design: `UniAuth/docs/11-standing-sync.md`.

Where the state lives: the `users` row (migration `0015_ua_standing`: `ua_version`, `ua_checked_at`, `ua_status`, `ua_restricted_until`, `ua_restriction`, `ua_staff`, `ua_terms`, `ua_token_version`) and one row in `ua_state` (the platform terms in force). `staffAuthority.ts` and `middleware/auth.ts` read it with the user row they already load. `services/accounts/standing.ts` is the only writer.

How it is kept current:

- Events carry a `standing` snapshot; it is applied only if `standing.version` is newer than the local one (equal is a duplicate, older is dropped). `tokenVersion` only moves up and is applied even when the snapshot is stale. Events without a snapshot (an older UniAuth, or one on its legacy event shapes) are a signal: `getStanding` is called and applied.
- Write-through: the sign-in/exchange result, `acceptConsents`, the school actions and passkey registration return a `standing`, applied at once. A raised `tokenVersion` ends this product's refresh tokens (a first sync does not).
- One `getStanding` at each refresh-token rotation, and when the row was never confirmed or is older than 30 minutes (one call per user per isolate at a time; after a failure, no new attempt for 15 s). A "terms outdated" verdict is confirmed with UniAuth once before the person is blocked, because accepting at UniAuth's own page sends no event.

Rules:

- A lock or sanction known locally is never cleared by a failed call. A suspension ends by this Worker's clock (`ua_restricted_until`).
- Dormant roles (staff with no passkey yet) give no power, but the account stays usable.
- Outage: staff powers last at most **6 hours** from the last successful confirmation; after that the person is an ordinary user until UniAuth answers. Everything else stays open.
- A lock answers 403 `auth.errAccountDisabled` with `restriction` (kind, reason code, public note, end time, appeal URL; a security lock never carries a note); a deleted account answers 401.
- Bans live at UniAuth (account_sanctions) and reach this product through the standing mirror (`ua_status`, `ua_restricted_until`); the local `users.is_banned` column is gone (migration 0016). `is_active` stays a local switch-off; platform and local denials are a union.
- A platform-restricted seller's listings are hidden by one SQL predicate (`services/accounts/restriction.ts`, mirror mode only) in the feed, books, search, subscriptions counts, waitlist/reminder jobs, mail, push and chat reachability. Unlock or expiry brings them back with no write; the listing feed's 300 s edge cache delays that by up to five minutes. Not filtered: sitemap, course counts, drives and organizations, order reminders, creating an order against a restricted seller.
- `UA_STANDING_SAMPLE` (default 0.01) is the share of legacy-mode requests compared with the mirror (`[standing] mismatch` in the logs). Turn the flag to `mirror` only after the mismatch log is quiet.

The legacy code (`uniauthStanding.ts`, the RPC path in `staffAuthority.ts`) stays until the flag is cleaned up (UniAuth `docs/11` section 11, step 5).

## Passkey and the hosted page (Firefox, passkey-only accounts)

`GET /auth/uniauth/start?next=/path[&require=passkey]` redirects to `https://cycleuni.com/account/authorize` (PKCE S256, `state`, `nonce`; the secrets are in one signed `__Host-ub_ua` cookie, HttpOnly, SameSite=Lax, 10 minutes). `GET /auth/uniauth/callback` redeems the code with `exchangeCode`, checks the nonce, and signs in like any UniAuth sign-in; failures go to `/login?sso_error=state|denied|failed|second_factor|disabled`. `next` is only ever a site path. The login page offers "Sign in with CycleUni" when the browser has no Related Origin Requests, or after `auth.errSecondFactorRequired` / `auth.errStaffPasskeyRequired`. **Operations:** register `https://<site>/api/v1/auth/uniauth/callback` as a `redirect_uri` of the `unibooks` client at UniAuth.
