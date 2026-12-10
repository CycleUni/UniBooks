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
3. Deploy this UniBooks version **with `AUTH_BACKEND=local`** (nothing changes yet). Confirm the queue `uniauth-events-unibooks` is bound, so `staff.changed` reaches the consumer.
4. Switch `AUTH_BACKEND=uniauth` only when step 2's grants are in place: from that request on the local role is ignored. A person without a UniAuth grant loses admin power immediately.
5. After the switch, change roles only in the UniAuth admin. Keep `users.role` and `staff_managed_regions` unchanged for a release as the rollback record.

Rollback (`AUTH_BACKEND=local`): the local columns are used again exactly as they were left; any role changes made at UniAuth since the cutover have to be repeated locally.
