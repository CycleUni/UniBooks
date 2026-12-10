import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/index';
import { challengeStore } from '../../src/services/accounts/passkeys';
import { assertMayTrade, isVerifiedIn } from '../../src/lib/region';
import { runVerificationExpiryReminder, purgeExpiredStudentIdVerifications } from '../../src/jobs';
import { handleUniAuthEvents } from '../../src/queues/uniauthEvents';
import { mergeAccounts } from '../../src/services/accounts/merge';
import { schoolInfosIn } from '../../src/services/messaging/people';
import { _resetSchoolThrottles } from '../../src/services/accounts/schoolData';
import type { UniAuthEvent, UniAuthEventMessage, UniAuthRpc, UniAuthSchoolStatus, UniAuthVerificationView } from '../../src/lib/uniauth';
import { _resetTermsCache } from '../../src/middleware/auth';
import { createUser, login, seedReference } from './helpers';

const DAY = 24 * 3600 * 1000;
const status = (over: Partial<UniAuthSchoolStatus> = {}): UniAuthSchoolStatus => ({
  userId: 'x',
  promptedAt: null,
  declared: [],
  verifications: [],
  studentIdRequests: [],
  ...over,
});
const verification = (over: Partial<UniAuthVerificationView> = {}): UniAuthVerificationView => ({
  id: 'v1',
  regionCode: 'TW',
  schoolId: 'TW-NTU',
  method: 'email',
  eduEmail: 'student@ntu.edu.tw',
  studentNumber: null,
  verifiedAt: Date.now() - DAY,
  lastReverifiedAt: null,
  expiresAt: Date.now() + 700 * DAY,
  active: true,
  live: true,
  ...over,
});
const ok = <T>(data: T) => ({ ok: true as const, data });
const refuse = (code: string, status = 409) => ({ ok: false as const, code, status });

/** A fake AUTH: every school method is a spy (override what a test needs); the session check always passes. */
function fakeAuth(over: Record<string, unknown> = {}) {
  const auth = {
    checkSession: vi.fn().mockResolvedValue(ok({ status: 'ok', tokenVersion: 0, consentsOutdated: false })),
    getSchoolStatus: vi.fn().mockResolvedValue(ok(status())),
    getSchoolStatuses: vi.fn().mockResolvedValue(ok({})),
    declareSchool: vi.fn().mockResolvedValue(ok({ declared: null, promptedAt: Date.now() })),
    startSchoolEmailVerification: vi.fn(),
    verifySchoolEmailWithGoogle: vi.fn(),
    unbindSchoolVerification: vi.fn(),
    submitStudentIdVerification: vi.fn(),
    cancelStudentIdVerification: vi.fn(),
    // Staff power comes from UniAuth in this mode: every user here is a UniAuth admin, so the admin routes under test are reachable.
    getStaffScopes: vi
      .fn()
      .mockResolvedValue(ok({ roles: [], permissions: { 'unibooks.admin': { global: true, regions: [], schools: [] } } })),
    ...over,
  };
  return { auth, env: { ...env, AUTH_BACKEND: 'uniauth', AUTH: auth as unknown as UniAuthRpc } as typeof env };
}

/** In local mode no UniAuth method may run: any call throws. */
const throwingAuth = new Proxy(
  {},
  {
    get: (_t, name) => () => {
      throw new Error(`AUTH.${String(name)} must not be called in local mode`);
    },
  },
) as UniAuthRpc;

async function req(
  path: string,
  e: typeof env,
  token: string,
  init: { method?: string; body?: unknown; raw?: BodyInit; headers?: Record<string, string> } = {},
): Promise<Response> {
  const ctx = createExecutionContext();
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await app.request(
    `http://x${path}`,
    {
      method: init.method ?? (init.body !== undefined || init.raw ? 'POST' : 'GET'),
      headers,
      body: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    },
    e,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** A multipart body with its Content-Length (a browser sets it; app.request does not). */
async function multipart(fields: Record<string, string>, image?: Uint8Array, type = 'image/webp') {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (image) fd.append('image', new File([image], 'student-id.webp', { type }));
  const r = new Response(fd);
  const raw = await r.arrayBuffer();
  return { raw, headers: { 'Content-Type': r.headers.get('Content-Type')!, 'Content-Length': String(raw.byteLength) } };
}
const png = (size: number) => {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return b;
};
const MIB = 1024 * 1024;

async function newMember(email: string) {
  const id = await createUser(email);
  const { access } = await login(email);
  return { id, token: access };
}
const mirror = (id: string) =>
  env.DB.prepare('SELECT region_code, school_id, edu_email, method, is_active FROM region_verifications WHERE user_id = ?').bind(id).all();

beforeEach(async () => {
  _resetSchoolThrottles();
  _resetTermsCache();
  await seedReference();
  await env.DB.prepare('UPDATE schools SET allows_student_id_verification = 1, requires_verification = 0 WHERE id = 1').run();
  await env.DB.prepare("UPDATE schools SET email_domain = 'ntu.edu.tw', google_domains = '[\"ntu.edu.tw\"]' WHERE id = 1").run();
});

describe('school data through UniAuth', () => {
  describe('e-mail verification', () => {
    it('/verify/request checks the campus address BEFORE calling UniAuth', async () => {
      const m = await newMember('chk@example.com');
      const f = fakeAuth();
      const notEdu = await req('/api/v1/auth/verify/request?region=TW', f.env, m.token, { body: { edu_email: 'a@gmail.com' } });
      expect(notEdu.status).toBe(400);
      expect(((await notEdu.json()) as any).error.code).toBe('acct.errEduEmail');
      const unknown = await req('/api/v1/auth/verify/request?region=TW', f.env, m.token, { body: { edu_email: 'a@nowhere.edu.tw' } });
      expect(((await unknown.json()) as any).error.code).toBe('acct.errSchoolNotSupported');
      expect(f.auth.startSchoolEmailVerification).not.toHaveBeenCalled();
    });

    it('/verify/request sends the address and the language; UniAuth sends the mail', async () => {
      const m = await newMember('req@example.com');
      const f = fakeAuth({
        startSchoolEmailVerification: vi.fn().mockResolvedValue(ok({ status: 'sent', eduEmail: 'a@ntu.edu.tw', schoolId: 'TW-NTU' })),
      });
      const res = await req('/api/v1/auth/verify/request?region=TW&lang=zh-HK', f.env, m.token, { body: { edu_email: ' A@NTU.edu.tw ' } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).code).toBe('acct.sentVerification');
      expect(f.auth.startSchoolEmailVerification).toHaveBeenCalledWith({
        userId: m.id,
        eduEmail: 'a@ntu.edu.tw',
        locale: 'zh-HK',
      });
    });

    it('/verify/request without any language sends none: UniAuth uses the stored one', async () => {
      const m = await newMember('nolang@example.com');
      const f = fakeAuth({
        startSchoolEmailVerification: vi.fn().mockResolvedValue(ok({ status: 'sent', eduEmail: 'a@ntu.edu.tw', schoolId: 'TW-NTU' })),
      });
      await req('/api/v1/auth/verify/request?region=TW', f.env, m.token, { body: { edu_email: 'a@ntu.edu.tw' } });
      expect((f.auth.startSchoolEmailVerification as any).mock.calls[0][0].locale).toBeUndefined();
    });

    it('UniAuth refusals pass through with their own status and code', async () => {
      const m = await newMember('taken@example.com');
      const f = fakeAuth({ startSchoolEmailVerification: vi.fn().mockResolvedValue(refuse('school.errEmailTaken', 409)) });
      const res = await req('/api/v1/auth/verify/request?region=TW', f.env, m.token, { body: { edu_email: 'a@ntu.edu.tw' } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: { code: 'school.errEmailTaken' } });
    });

    it('/verify/auto: a confirmed sign-in address verifies at once and is written through to the mirror', async () => {
      const m = await newMember('auto@ntu.edu.tw');
      const f = fakeAuth({
        startSchoolEmailVerification: vi
          .fn()
          .mockResolvedValue(ok({ status: 'verified', eduEmail: 'auto@ntu.edu.tw', schoolId: 'TW-NTU' })),
        getSchoolStatus: vi.fn().mockResolvedValue(
          ok(
            status({
              promptedAt: Date.now(),
              verifications: [verification({ eduEmail: 'auto@ntu.edu.tw' })],
              declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: Date.now() }],
            }),
          ),
        ),
      });
      const res = await req('/api/v1/auth/verify/auto?region=TW', f.env, m.token, { body: {} });
      expect(((await res.json()) as any).code).toBe('acct.verifySuccess');
      const rows = (await mirror(m.id)).results;
      expect(rows).toEqual([{ region_code: 'TW', school_id: 1, edu_email: 'auto@ntu.edu.tw', method: 'email', is_active: 1 }]);
      expect(await env.DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ?').bind(m.id).first()).toEqual({ school_id: 1 });
      expect(
        (await env.DB.prepare('SELECT school_prompted_at AS p FROM users WHERE id = ?').bind(m.id).first<{ p: string }>())!.p,
      ).toBeTruthy();
    });

    it('/verify/auto: an unconfirmed sign-in address gets a link (status sent) and is not marked verified', async () => {
      const m = await newMember('auto2@ntu.edu.tw');
      const f = fakeAuth({
        startSchoolEmailVerification: vi.fn().mockResolvedValue(ok({ status: 'sent', eduEmail: 'auto2@ntu.edu.tw', schoolId: 'TW-NTU' })),
      });
      const res = await req('/api/v1/auth/verify/auto?region=TW', f.env, m.token, { body: {} });
      expect(((await res.json()) as any).code).toBe('acct.sentVerification');
      expect((await mirror(m.id)).results).toHaveLength(0);
    });

    it('/verify/renew names the region and no address', async () => {
      const m = await newMember('renew@example.com');
      const f = fakeAuth({
        startSchoolEmailVerification: vi.fn().mockResolvedValue(ok({ status: 'sent', eduEmail: 'r@ntu.edu.tw', schoolId: 'TW-NTU' })),
      });
      const res = await req('/api/v1/auth/verify/renew?region=TW', f.env, m.token, {
        body: {},
        headers: { 'Accept-Language': 'en-US,en;q=0.9' },
      });
      expect(await res.json()).toMatchObject({ code: 'acct.sentVerification', edu_email: 'r@ntu.edu.tw' });
      expect(f.auth.startSchoolEmailVerification).toHaveBeenCalledWith({ userId: m.id, regionCode: 'TW', locale: 'en' });
    });

    it("the old confirmation route is gone: links open UniAuth's page", async () => {
      const f = fakeAuth();
      const ctx = createExecutionContext();
      const res = await app.request(
        'http://x/api/v1/auth/verify',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"token":"t"}' },
        f.env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(404);
    });
  });

  describe('campus Google account', () => {
    const idToken = (nonce: string) => `h.${btoa(JSON.stringify({ nonce })).replace(/=+$/, '')}.s`;

    it("takes UniBooks' own nonce challenge, then lets UniAuth verify the token", async () => {
      const m = await newMember('g1@example.com');
      const nonce = crypto.randomUUID();
      await challengeStore(env, nonce).put({ challenge: nonce, type: 'google_verify', userId: m.id }, 300);
      const f = fakeAuth({ verifySchoolEmailWithGoogle: vi.fn().mockResolvedValue(ok(verification({ method: 'google' }))) });
      const res = await req('/api/v1/auth/verify/google?region=TW', f.env, m.token, { body: { credential: idToken(nonce) } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ code: 'acct.verifySuccess', edu_email: 'student@ntu.edu.tw' });
      expect(f.auth.verifySchoolEmailWithGoogle).toHaveBeenCalledWith({ userId: m.id, credential: idToken(nonce), nonce });
      // The challenge is single use: a replay never reaches UniAuth.
      const again = await req('/api/v1/auth/verify/google?region=TW', f.env, m.token, { body: { credential: idToken(nonce) } });
      expect(again.status).toBe(400);
      expect(f.auth.verifySchoolEmailWithGoogle).toHaveBeenCalledTimes(1);
    });

    it("a token without our nonce, or with another user's, never reaches UniAuth", async () => {
      const m = await newMember('g2@example.com');
      const other = await createUser('g2other@example.com');
      const nonce = crypto.randomUUID();
      await challengeStore(env, nonce).put({ challenge: nonce, type: 'google_verify', userId: other }, 300);
      const f = fakeAuth();
      expect((await req('/api/v1/auth/verify/google', f.env, m.token, { body: { credential: 'h.e30.s' } })).status).toBe(400);
      expect((await req('/api/v1/auth/verify/google', f.env, m.token, { body: { credential: idToken(nonce) } })).status).toBe(400);
      expect(f.auth.verifySchoolEmailWithGoogle).not.toHaveBeenCalled();
    });
  });

  describe('unbind', () => {
    it('calls UniAuth, then the mirror shows it unbound; a refusal passes through', async () => {
      const m = await newMember('unb@example.com');
      await env.DB.prepare(
        "INSERT INTO region_verifications (user_id, region_code, school_id, edu_email, method, verified_at, expires_at, is_active) VALUES (?, 'TW', 1, 'unb@ntu.edu.tw', 'email', ?, ?, 1)",
      )
        .bind(m.id, new Date().toISOString(), new Date(Date.now() + 700 * DAY).toISOString())
        .run();
      const f = fakeAuth({
        unbindSchoolVerification: vi.fn().mockResolvedValue(ok({ status: 'unbound' })),
        getSchoolStatus: vi
          .fn()
          .mockResolvedValue(ok(status({ verifications: [verification({ eduEmail: 'unb@ntu.edu.tw', active: false, live: false })] }))),
      });
      const res = await req('/api/v1/auth/verify/unbind?region=TW', f.env, m.token, { body: {} });
      expect(await res.json()).toEqual({ code: 'acct.unbindSuccess' });
      expect(f.auth.unbindSchoolVerification).toHaveBeenCalledWith({ userId: m.id, regionCode: 'TW' });
      expect((await mirror(m.id)).results[0]).toMatchObject({ is_active: 0 });

      const g = fakeAuth({ unbindSchoolVerification: vi.fn().mockResolvedValue(refuse('school.errNotVerified')) });
      const no = await req('/api/v1/auth/verify/unbind?region=TW', g.env, m.token, { body: {} });
      expect(no.status).toBe(409);
      expect(((await no.json()) as any).error.code).toBe('school.errNotVerified');
    });
  });

  describe('student ID', () => {
    const submitOk = () =>
      vi.fn().mockResolvedValue(
        ok({
          id: 'req-1',
          regionCode: 'TW',
          schoolId: 'TW-NTU',
          studentNumber: 'B01234567',
          status: 'pending',
          rejectReason: '',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          reviewedAt: null,
        }),
      );

    it('the school policy is checked BEFORE the RPC', async () => {
      const m = await newMember('sid1@example.com');
      await env.DB.prepare('UPDATE schools SET allows_student_id_verification = 0 WHERE id = 1').run();
      const f = fakeAuth({ submitStudentIdVerification: submitOk() });
      const body = await multipart({ school: 'NTU', student_number: 'b01234567' }, png(100));
      const res = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: body.raw, headers: body.headers });
      expect(((await res.json()) as any).error.code).toBe('acct.errStudentIdVerificationNotAllowed');
      const unknown = await multipart({ school: 'ZZZ', student_number: 'b01234567' }, png(100));
      const res2 = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: unknown.raw, headers: unknown.headers });
      expect(((await res2.json()) as any).error.code).toBe('acct.errSchoolNotSupported');
      expect(f.auth.submitStudentIdVerification).not.toHaveBeenCalled();
    });

    it('forwards the multipart upload as bytes in one RPC; nothing is written to R2', async () => {
      const m = await newMember('sid2@example.com');
      const f = fakeAuth({ submitStudentIdVerification: submitOk() });
      const before = await env.R2_PRIVATE.list({ prefix: 'tmp/student-ids/' });
      const body = await multipart({ school: 'ntu', student_number: ' b01234567 ' }, png(2048));
      const res = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: body.raw, headers: body.headers });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: 'req-1',
        status: 'pending',
        school: 'NTU',
        student_number: 'B01234567',
        created_at: '2023-11-14T22:13:20.000Z',
      });
      const call = f.auth.submitStudentIdVerification.mock.calls[0][0];
      expect(call).toMatchObject({ userId: m.id, schoolId: 'TW-NTU', studentNumber: 'B01234567', contentType: 'image/png' });
      expect(call.image).toBeInstanceOf(Uint8Array);
      expect(call.image.byteLength).toBe(2048);
      expect((await env.R2_PRIVATE.list({ prefix: 'tmp/student-ids/' })).objects.length).toBe(before.objects.length);
      expect((await env.R2_PRIVATE.list({ prefix: 'student-ids/' })).objects.filter((o) => o.key.includes(m.id))).toHaveLength(0);
    });

    it('exactly 5 MiB is forwarded; one byte more is refused before the RPC', async () => {
      const m = await newMember('sid3@example.com');
      const f = fakeAuth({ submitStudentIdVerification: submitOk() });
      const exact = await multipart({ school: 'NTU', student_number: 'B01234567' }, png(5 * MIB));
      const res = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: exact.raw, headers: exact.headers });
      expect(res.status).toBe(200);
      expect(f.auth.submitStudentIdVerification.mock.calls[0][0].image.byteLength).toBe(5 * MIB);

      const over = await multipart({ school: 'NTU', student_number: 'B01234567' }, png(5 * MIB + 1));
      const big = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: over.raw, headers: over.headers });
      expect(big.status).toBe(413);
      expect(((await big.json()) as any).error.code).toBe('school.errImageTooLarge');
      expect(f.auth.submitStudentIdVerification).toHaveBeenCalledTimes(1);

      // A declared length far beyond the cap is refused without reading the body at all.
      const huge = await multipart({ school: 'NTU', student_number: 'B01234567' }, png(10));
      const refused = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, {
        raw: huge.raw,
        headers: { ...huge.headers, 'Content-Length': String(20 * MIB) },
      });
      expect(refused.status).toBe(413);
    });

    it('a file that is not an image, a missing file, and a JSON body are refused before the RPC', async () => {
      const m = await newMember('sid4@example.com');
      const f = fakeAuth({ submitStudentIdVerification: submitOk() });
      const text = await multipart({ school: 'NTU', student_number: 'B01234567' }, new TextEncoder().encode('not an image at all'));
      expect(
        (
          (await (
            await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: text.raw, headers: text.headers })
          ).json()) as any
        ).error.code,
      ).toBe('school.errImageType');
      const none = await multipart({ school: 'NTU', student_number: 'B01234567' });
      expect((await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: none.raw, headers: none.headers })).status).toBe(
        400,
      );
      const badNumber = await multipart({ school: 'NTU', student_number: '1' }, png(50));
      expect(
        (
          (await (
            await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: badNumber.raw, headers: badNumber.headers })
          ).json()) as any
        ).error.code,
      ).toBe('acct.errInvalidStudentNumber');
      const json = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, {
        body: { school: 'NTU', student_number: 'B01234567', image: 'x' },
      });
      expect(json.status).toBe(400);
      expect(f.auth.submitStudentIdVerification).not.toHaveBeenCalled();
    });

    it('UniAuth refusals pass through (pending request, number taken)', async () => {
      const m = await newMember('sid5@example.com');
      const body = await multipart({ school: 'NTU', student_number: 'B01234567' }, png(50));
      for (const code of ['school.errPending', 'school.errAlreadyVerified', 'school.errStudentNumberTaken', 'common.errThrottled']) {
        const f = fakeAuth({
          submitStudentIdVerification: vi.fn().mockResolvedValue(refuse(code, code === 'common.errThrottled' ? 429 : 409)),
        });
        const res = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { raw: body.raw, headers: body.headers });
        expect(res.status).toBe(code === 'common.errThrottled' ? 429 : 409);
        expect(((await res.json()) as any).error.code).toBe(code);
      }
    });

    it('the old two-step upload routes are closed', async () => {
      const m = await newMember('sid6@example.com');
      const f = fakeAuth();
      expect(
        (
          await req('/api/v1/auth/verify/student-id/uploads?region=TW', f.env, m.token, {
            body: { content_type: 'image/png', content_length: 10 },
          })
        ).status,
      ).toBe(404);
      expect((await req('/api/v1/auth/verify/student-id/uploads/file?token=x', f.env, m.token, { method: 'PUT', raw: 'x' })).status).toBe(
        404,
      );
    });

    it('GET maps the latest request of the region (ISO times, UniBooks school code); DELETE cancels at UniAuth', async () => {
      const m = await newMember('sid7@example.com');
      const f = fakeAuth({
        getSchoolStatus: vi.fn().mockResolvedValue(
          ok(
            status({
              studentIdRequests: [
                {
                  id: 'req-9',
                  regionCode: 'TW',
                  schoolId: 'TW-NTU',
                  studentNumber: 'B01234567',
                  status: 'rejected',
                  rejectReason: 'blurry',
                  createdAt: 1_700_000_000_000,
                  updatedAt: 1_700_000_100_000,
                  reviewedAt: 1_700_000_100_000,
                },
              ],
            }),
          ),
        ),
        cancelStudentIdVerification: vi.fn().mockResolvedValue(ok({ status: 'cancelled' })),
      });
      const res = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token);
      expect(await res.json()).toEqual({
        request: {
          id: 'req-9',
          status: 'rejected',
          school: 'NTU',
          school_name: 'National Taiwan University',
          student_number: 'B01234567',
          reject_reason: 'blurry',
          created_at: '2023-11-14T22:13:20.000Z',
          updated_at: '2023-11-14T22:15:00.000Z',
          reviewed_at: '2023-11-14T22:15:00.000Z',
        },
      });
      const none = fakeAuth();
      expect(await (await req('/api/v1/auth/verify/student-id?region=TW', none.env, m.token)).json()).toEqual({ request: null });

      const del = await req('/api/v1/auth/verify/student-id?region=TW', f.env, m.token, { method: 'DELETE' });
      expect(await del.json()).toEqual({ ok: true, status: 'cancelled' });
      expect(f.auth.cancelStudentIdVerification).toHaveBeenCalledWith({ userId: m.id, regionCode: 'TW' });
      const gone = fakeAuth({ cancelStudentIdVerification: vi.fn().mockResolvedValue(refuse('school.errNoPending')) });
      expect((await req('/api/v1/auth/verify/student-id?region=TW', gone.env, m.token, { method: 'DELETE' })).status).toBe(409);
    });
  });

  describe('declared school', () => {
    it('skip, clear and choose go to UniAuth; the school must be an active UniBooks school first', async () => {
      const m = await newMember('decl@example.com');
      const f = fakeAuth({
        declareSchool: vi.fn().mockResolvedValue(ok({ declared: { regionCode: 'TW', schoolId: 'TW-NTU' }, promptedAt: Date.now() })),
        getSchoolStatus: vi
          .fn()
          .mockResolvedValue(
            ok(status({ promptedAt: Date.now(), declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: Date.now() }] })),
          ),
      });
      const put = (body: unknown) => req('/api/v1/auth/me/school', f.env, m.token, { method: 'PUT', body });

      expect(await (await put({ region: 'tw', skip: true })).json()).toEqual({ ok: true });
      expect(f.auth.declareSchool).toHaveBeenLastCalledWith({ userId: m.id, regionCode: 'TW', schoolId: null, skip: true });

      expect(await (await put({ region: 'TW', school: 'ntu' })).json()).toEqual({ ok: true, school: 'NTU' });
      expect(f.auth.declareSchool).toHaveBeenLastCalledWith({ userId: m.id, regionCode: 'TW', schoolId: 'TW-NTU' });
      expect(await env.DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ?').bind(m.id).first()).toEqual({ school_id: 1 });

      expect(await (await put({ region: 'TW', school: null })).json()).toEqual({ ok: true, school: null });
      expect(f.auth.declareSchool).toHaveBeenLastCalledWith({ userId: m.id, regionCode: 'TW', schoolId: null });

      const calls = f.auth.declareSchool.mock.calls.length;
      expect((await put({ region: 'TW', school: 'NOPE' })).status).toBe(400);
      expect((await put({ region: 'XX', school: 'NTU' })).status).toBe(400);
      expect(f.auth.declareSchool).toHaveBeenCalledTimes(calls);
    });

    it("the lock by a live verification is UniAuth's answer and passes through", async () => {
      const m = await newMember('lock@example.com');
      const f = fakeAuth({ declareSchool: vi.fn().mockResolvedValue(refuse('school.errLockedByVerification')) });
      const res = await req('/api/v1/auth/me/school', f.env, m.token, { method: 'PUT', body: { region: 'TW', school: null } });
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).error.code).toBe('school.errLockedByVerification');
    });
  });

  describe('reads', () => {
    it('/me reads the status at UniAuth (uncached) and shows it', async () => {
      const m = await newMember('me@example.com');
      const f = fakeAuth({
        getSchoolStatus: vi.fn().mockResolvedValue(
          ok(
            status({
              promptedAt: Date.now(),
              declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: Date.now() }],
              verifications: [verification()],
            }),
          ),
        ),
      });
      const me = (await (await req('/api/v1/auth/me?region=TW', f.env, m.token)).json()) as any;
      expect(me.is_verified).toBe(true);
      expect(me.school_code).toBe('NTU');
      expect(me.school_prompted).toBe(true);
      expect(me.verified_at).toBeTruthy();
      expect(f.auth.getSchoolStatus).toHaveBeenCalledWith({ userId: m.id });
    });

    it('/config tells the app where school verification lives', async () => {
      const f = fakeAuth();
      const ctx = createExecutionContext();
      const res = await app.request('http://x/api/v1/auth/config', {}, f.env, ctx);
      await waitOnExecutionContext(ctx);
      expect(((await res.json()) as any).school_verification.provider).toBe('uniauth');
    });

    it('a page of people costs ONE batch call; only a user whose mirror drifted costs a full read; the answer is then cached', async () => {
      const a = await createUser('p1@example.com');
      const b = await createUser('p2@example.com');
      const c = await createUser('p3@example.com');
      const f = fakeAuth({
        getSchoolStatuses: vi.fn().mockResolvedValue(
          ok({
            [a]: {
              declared: [{ regionCode: 'TW', schoolId: 'TW-NTU' }],
              verifications: [{ regionCode: 'TW', schoolId: 'TW-NTU', method: 'email', expiresAt: Date.now() + 700 * DAY }],
            },
          }),
        ),
        getSchoolStatus: vi.fn().mockImplementation(async ({ userId }: { userId: string }) =>
          ok(
            status({
              userId,
              declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: Date.now() }],
              verifications: [verification()],
            }),
          ),
        ),
      });
      const infos = await schoolInfosIn(f.env, [a, b, c], 'TW');
      expect(f.auth.getSchoolStatuses).toHaveBeenCalledTimes(1);
      expect(f.auth.getSchoolStatuses.mock.calls[0][0].userIds.sort()).toEqual([a, b, c].sort());
      // Only `a` differs from the (empty) mirror.
      expect(f.auth.getSchoolStatus).toHaveBeenCalledTimes(1);
      expect(f.auth.getSchoolStatus).toHaveBeenCalledWith({ userId: a });
      expect(infos.get(a)).toEqual({ schoolName: 'National Taiwan University', isVerified: true });
      expect(infos.get(b)?.isVerified).toBe(false);
      // Within the minute: no second call at all.
      await schoolInfosIn(f.env, [a, b, c], 'TW');
      expect(f.auth.getSchoolStatuses).toHaveBeenCalledTimes(1);
    });

    it('a revoked verification is dropped from the mirror by the next batch check; an RPC outage serves the mirror', async () => {
      const a = await createUser('rev@example.com');
      await env.DB.prepare(
        "INSERT INTO region_verifications (user_id, region_code, school_id, edu_email, method, verified_at, expires_at, is_active) VALUES (?, 'TW', 1, 'rev@ntu.edu.tw', 'email', ?, ?, 1)",
      )
        .bind(a, new Date().toISOString(), new Date(Date.now() + 700 * DAY).toISOString())
        .run();
      const down = fakeAuth({ getSchoolStatuses: vi.fn().mockResolvedValue(refuse('common.errInternal', 500)) });
      expect(await isVerifiedIn(down.env, a, 'TW')).toBe(true);

      _resetSchoolThrottles();
      const f = fakeAuth({
        getSchoolStatuses: vi.fn().mockResolvedValue(ok({})),
        getSchoolStatus: vi.fn().mockResolvedValue(ok(status())),
      });
      expect(await isVerifiedIn(f.env, a, 'TW')).toBe(false);
      expect(f.auth.getSchoolStatus).toHaveBeenCalledWith({ userId: a });
    });

    it('the trade policy stays here: requires_verification is decided by UniBooks, the fact comes from UniAuth', async () => {
      const a = await createUser('trade@example.com');
      await env.DB.prepare('UPDATE schools SET requires_verification = 1 WHERE id = 1').run();
      const declaredOnly = status({ declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: Date.now() }] });
      const f = fakeAuth({
        getSchoolStatuses: vi
          .fn()
          .mockResolvedValue(ok({ [a]: { declared: [{ regionCode: 'TW', schoolId: 'TW-NTU' }], verifications: [] } })),
        getSchoolStatus: vi.fn().mockResolvedValue(ok(declaredOnly)),
      });
      const fakeCtx = { get: (k: string) => (k === 'userId' ? a : undefined), env: f.env } as never;
      await expect(assertMayTrade(fakeCtx, 'TW')).rejects.toMatchObject({ status: 403 });

      _resetSchoolThrottles();
      const g = fakeAuth({
        getSchoolStatuses: vi.fn().mockResolvedValue(
          ok({
            [a]: {
              declared: [{ regionCode: 'TW', schoolId: 'TW-NTU' }],
              verifications: [{ regionCode: 'TW', schoolId: 'TW-NTU', method: 'email', expiresAt: Date.now() + DAY }],
            },
          }),
        ),
        getSchoolStatus: vi
          .fn()
          .mockResolvedValue(
            ok(status({ declared: declaredOnly.declared, verifications: [verification({ expiresAt: Date.now() + DAY })] })),
          ),
      });
      const allowed = await assertMayTrade({ get: (k: string) => (k === 'userId' ? a : undefined), env: g.env } as never, 'TW');
      expect(allowed).toMatchObject({ isVerified: true, schoolCode: 'NTU' });
    });
  });

  describe('events', () => {
    const msg = (e: UniAuthEvent): UniAuthEventMessage => ({ eventId: crypto.randomUUID(), at: Date.now(), ...e });
    function run(e: typeof env, ...events: UniAuthEventMessage[]) {
      const acked: string[] = [];
      const retried: string[] = [];
      const batch = {
        queue: 'uniauth-events-unibooks',
        messages: events.map((body) => ({ body, ack: () => acked.push(body.eventId), retry: () => retried.push(body.eventId) })),
      } as unknown as MessageBatch<unknown>;
      return handleUniAuthEvents(batch, e).then(() => ({ acked, retried }));
    }

    it('school.verified re-reads the status and overwrites the mirror; a repeat of the same eventId is dropped', async () => {
      const id = await createUser('ev1@example.com');
      const f = fakeAuth({
        getSchoolStatus: vi.fn().mockResolvedValue(
          ok(
            status({
              userId: id,
              verifications: [verification()],
              declared: [{ regionCode: 'TW', schoolId: 'TW-NTU', updatedAt: Date.now() }],
            }),
          ),
        ),
      });
      const e = msg({
        type: 'school.verified',
        userId: id,
        regionCode: 'TW',
        schoolId: 'TW-NTU',
        method: 'email',
        verifiedAt: Date.now(),
        expiresAt: null,
      });
      expect((await run(f.env, e)).acked).toHaveLength(1);
      expect((await mirror(id)).results).toEqual([
        { region_code: 'TW', school_id: 1, edu_email: 'student@ntu.edu.tw', method: 'email', is_active: 1 },
      ]);
      await run(f.env, e);
      expect(f.auth.getSchoolStatus).toHaveBeenCalledTimes(1);
    });

    it('revoked, declared and student_id_decided each refresh; a revoked row goes inactive', async () => {
      const id = await createUser('ev2@example.com');
      await env.DB.prepare(
        "INSERT INTO region_verifications (user_id, region_code, school_id, edu_email, method, verified_at, expires_at, is_active) VALUES (?, 'TW', 1, 'ev2@ntu.edu.tw', 'email', ?, ?, 1)",
      )
        .bind(id, new Date().toISOString(), new Date(Date.now() + DAY).toISOString())
        .run();
      const f = fakeAuth({ getSchoolStatus: vi.fn().mockResolvedValue(ok(status({ userId: id }))) });
      const out = await run(
        f.env,
        msg({ type: 'school.verification_revoked', userId: id, regionCode: 'TW', schoolId: 'TW-NTU', reason: 'admin' }),
        msg({ type: 'school.declared', userId: id, regionCode: 'TW', schoolId: null }),
        msg({ type: 'school.student_id_decided', userId: id, regionCode: 'TW', requestId: 'r', status: 'rejected', rejectReason: 'x' }),
      );
      expect(out.acked).toHaveLength(3);
      expect(f.auth.getSchoolStatus).toHaveBeenCalledTimes(3);
      expect((await mirror(id)).results[0]).toMatchObject({ is_active: 0 });
    });

    it('a failed read retries the message; an unknown user is skipped; local mode never calls UniAuth', async () => {
      const id = await createUser('ev3@example.com');
      const failing = fakeAuth({ getSchoolStatus: vi.fn().mockResolvedValue(refuse('common.errInternal', 500)) });
      const e = msg({ type: 'school.declared', userId: id, regionCode: 'TW', schoolId: null });
      expect((await run(failing.env, e)).retried).toEqual([e.eventId]);

      const none = fakeAuth();
      const unknown = msg({ type: 'school.declared', userId: 'nobody', regionCode: 'TW', schoolId: null });
      expect((await run(none.env, unknown)).acked).toHaveLength(1);
      expect(none.auth.getSchoolStatus).not.toHaveBeenCalled();

      const local = msg({ type: 'school.declared', userId: id, regionCode: 'TW', schoolId: null });
      const out = await run({ ...env, AUTH_BACKEND: 'local', AUTH: throwingAuth } as typeof env, local);
      expect(out.acked).toEqual([local.eventId]);
    });
  });

  describe('admin and housekeeping', () => {
    it('the admin student-ID list points to UniAuth and every action is refused; user PATCH of verification/school is refused', async () => {
      const adminId = await createUser('adm@example.com', { role: 'admin' });
      void adminId;
      const { access } = await login('adm@example.com');
      const f = fakeAuth();
      const list = (await (await req('/api/v1/admin/student-id-verifications', f.env, access)).json()) as any;
      expect(list).toMatchObject({ count: 0, results: [], pending_count: 0, managed_by: 'uniauth' });
      expect(list.review_url).toMatch(/^https:\/\//);
      const approve = await req('/api/v1/admin/student-id-verifications/abc/approve', f.env, access, { body: {} });
      expect(approve.status).toBe(409);
      expect(((await approve.json()) as any).error.code).toBe('admin.errManagedAtUniauth');

      const target = await createUser('target@example.com');
      const patch = await req(`/api/v1/admin/users/${target}`, f.env, access, { method: 'PATCH', body: { verified: true, region: 'TW' } });
      expect(patch.status).toBe(409);
      expect(((await patch.json()) as any).error.code).toBe('admin.errSchoolDataAtUniauth');
    });

    it('the student-ID notice middleware does not leak onto admin routes mounted after it', async () => {
      await createUser('adm2@example.com', { role: 'admin' });
      const { access } = await login('adm2@example.com');
      const f = fakeAuth();
      expect((await req('/api/v1/admin/schools', f.env, access)).status).toBe(200);
      expect((await req('/api/v1/admin/organizations', f.env, access)).status).toBe(200);
    });

    it('a school code or region cannot change while UniAuth files verifications under it; other edits still work', async () => {
      await createUser('adm3@example.com', { role: 'admin' });
      const { access } = await login('adm3@example.com');
      const f = fakeAuth();
      const code = await req('/api/v1/admin/schools/1', f.env, access, { method: 'PATCH', body: { code: 'NEWCODE' } });
      expect(code.status).toBe(409);
      expect(((await code.json()) as any).error.code).toBe('admin.errSchoolIdAtUniauth');
      const move = await req('/api/v1/admin/schools/1', f.env, access, { method: 'PATCH', body: { region: 'HK' } });
      expect(move.status).toBe(409);
      const policy = await req('/api/v1/admin/schools/1', f.env, access, { method: 'PATCH', body: { requires_verification: true } });
      expect(policy.status).toBe(200);
    });

    it('the expiry reminder and the student-ID cleanup do not run (UniAuth does them)', async () => {
      const f = fakeAuth();
      expect(await runVerificationExpiryReminder(f.env)).toEqual({ reminded: 0, more_remain: false });
      expect(await purgeExpiredStudentIdVerifications(f.env)).toBe(0);
    });

    it("a merge does not move school rows (UniAuth does, then re-sends events); the retired account's mirror goes", async () => {
      await seedReference();
      const from = await createUser('mf@example.com');
      const to = await createUser('mt@example.com');
      await env.DB.prepare(
        "INSERT INTO region_verifications (user_id, region_code, school_id, edu_email, method, verified_at, expires_at, is_active) VALUES (?, 'TW', 1, 'mf@ntu.edu.tw', 'email', ?, ?, 1)",
      )
        .bind(from, new Date().toISOString(), new Date(Date.now() + DAY).toISOString())
        .run();
      expect(await mergeAccounts({ ...env, AUTH_BACKEND: 'uniauth' } as typeof env, from, to)).toEqual({ ok: true });
      expect((await mirror(from)).results).toHaveLength(0);
      expect((await mirror(to)).results).toHaveLength(0);
    });
  });

  describe('local mode is untouched', () => {
    it('school routes work on the local tables and never call AUTH', async () => {
      const m = await newMember('loc@example.com');
      const e = { ...env, AUTH_BACKEND: 'local', AUTH: throwingAuth } as typeof env;
      const put = await req('/api/v1/auth/me/school', e, m.token, { method: 'PUT', body: { region: 'TW', school: 'NTU' } });
      expect(put.status).toBe(200);
      expect(await put.json()).toEqual({ ok: true, school: 'NTU' });
      expect(await env.DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ?').bind(m.id).first()).toEqual({ school_id: 1 });
      const sid = await req('/api/v1/auth/verify/student-id?region=TW', e, m.token);
      expect(await sid.json()).toEqual({ request: null });
      const bad = await req('/api/v1/auth/verify/request?region=TW', e, m.token, { body: { edu_email: 'a@gmail.com' } });
      expect(((await bad.json()) as any).error.code).toBe('acct.errEduEmail');
      const me = await req('/api/v1/auth/me?region=TW', e, m.token);
      expect(me.status).toBe(200);
      expect(await isVerifiedIn(e, m.id, 'TW')).toBe(false);
      await schoolInfosIn(e, [m.id], 'TW');
      // The local job still runs its own logic.
      expect(await runVerificationExpiryReminder(e)).toHaveProperty('more_remain');
      const cfg = await app.request('http://x/api/v1/auth/config', {}, e, createExecutionContext());
      expect(((await cfg.json()) as any).school_verification).toEqual({ provider: 'local' });
    });
  });
});
