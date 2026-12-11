/**
 * School verification through UniAuth (AUTH_BACKEND=uniauth): campus e-mail, campus Google account, unbinding, student ID
 * and the declared school. The routes in routes/accounts.ts keep their paths and response shapes; under uniauth mode
 * they call these handlers instead of writing region_verifications / student_id_verifications / user_schools.
 *
 * What stays UniBooks' decision and is checked BEFORE the RPC: that an address looks like a campus address
 * (acct.errEduEmail vs acct.errSchoolNotSupported), that a school is one of its active schools, and that it opens student-ID
 * verification (schools.allows_student_id_verification). Everything about who is verified, address ownership, expiry,
 * limits and the review is UniAuth's; its refusals pass through unchanged (unwrapAuth), 409s included.
 * Docs: docs/uniauth-school-data.md.
 */
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { apiError, fieldErrors, readJson } from '../../lib/http';
import { challengeStore } from './passkeys';
import { MAX_IMAGE_BYTES, IMAGE_CONTENT_TYPES, sniffImage } from '../../lib/media';
import { normalizeStudentNumber } from '../../lib/studentNumber';
import { isPlainEmail, isValidEduEmail, resolveSchoolFromEmail } from './edu';
import { authSchoolId, localSchoolId, refreshSchoolMirror, syncSchoolMirror } from './schoolData';
import { uniauthLocale, unwrapAuth } from './uniauth';
import { activeRegions, getRegion } from '../../lib/region';
import type { UniAuthSchoolStatus, UniAuthStanding, UniAuthStudentIdRequestView } from '../../lib/uniauth';
import { applyFromRpc } from './standing';

type C = Context<AppEnv>;

/**
 * The refusals UniAuth's school methods pass through (unwrapAuth). They are not raised in this repo, so they are listed
 * here: the app has a text for each (client/src/app/core/i18n) and its key-usage check reads the server source.
 */
export const UNIAUTH_SCHOOL_ERRORS = [
  'school.errUnknownSchool',
  'school.errNotSupported',
  'school.errEmailTaken',
  'school.errAlreadyVerified',
  'school.errNotVerified',
  'school.errPending',
  'school.errNoPending',
  'school.errInvalidStudentNumber',
  'school.errLockedByVerification',
  'school.errNoEmailToRenew',
  'school.errImageType',
  'school.errImageTooLarge',
  'school.errImageInvalid',
  'school.errGoogleDomain',
  'school.errAlreadyDecided',
  'school.errStudentNumberTaken',
  // From verifySchoolEmailWithGoogle (the token itself).
  'auth.errIdTokenInvalid',
  'auth.errEmailUnverified',
] as const;

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const userIdOf = (c: C): string => c.get('user')!.id;

/**
 * After a call that changed their status: write it through, so the next read of the mirror is current. The answer's `standing`
 * (docs/11 S9) moves the version and the staff/terms/school mirror at once; the status read that follows brings what a standing
 * does not carry (the campus address, the student number). It is the person's own action, never the request path.
 */
const writeThrough = async (c: C, standing?: UniAuthStanding) => {
  await applyFromRpc(c.env, standing);
  await refreshSchoolMirror(c.env, userIdOf(c)).catch((e) =>
    console.error('[school] write-through failed', e instanceof Error ? e.message : 'unknown'),
  );
};

/** What every start-of-verification answers: the link was sent, or the address was the confirmed sign-in address and is verified. */
async function startAnswer(c: C, input: { eduEmail?: string; regionCode?: string }) {
  const r = unwrapAuth(await c.env.AUTH!.startSchoolEmailVerification({ userId: userIdOf(c), ...input, locale: uniauthLocale(c) }));
  if (r.status === 'verified') {
    await writeThrough(c, r.standing);
    return c.json({ code: 'acct.verifySuccess', edu_email: r.eduEmail });
  }
  return c.json({ code: 'acct.sentVerification', edu_email: r.eduEmail });
}

/** POST /verify/request: the campus checks stay here, UniAuth sends the link (it opens UniAuth's page, not this app). */
export async function uniauthVerifyRequest(c: C) {
  const raw = (await readJson(c.req)).edu_email;
  if (!raw || typeof raw !== 'string') apiError(400, 'acct.errEduEmail');
  const eduEmail = raw.trim().toLowerCase();
  if (!isPlainEmail(eduEmail) || !(await isValidEduEmail(c.env, eduEmail))) apiError(400, 'acct.errEduEmail');
  if (!(await resolveSchoolFromEmail(c.env, eduEmail))) apiError(400, 'acct.errSchoolNotSupported');
  return startAnswer(c, { eduEmail });
}

/** POST /verify/auto: verify with the sign-in address. UniAuth verifies at once only when that address is confirmed there; else it mails a link. */
export async function uniauthVerifyAuto(c: C) {
  const email = c.get('user')!.email.trim().toLowerCase();
  if (!(await isValidEduEmail(c.env, email))) apiError(400, 'acct.errEduEmail');
  if (!(await resolveSchoolFromEmail(c.env, email))) apiError(400, 'acct.errSchoolNotSupported');
  return startAnswer(c, { eduEmail: email });
}

/** POST /verify/renew: the address bound in the request's region is renewed; the client names none, UniAuth reads its own. */
export async function uniauthVerifyRenew(c: C) {
  const region = await getRegion(c);
  if (!region) apiError(400, 'sys.errUnknownRegion');
  return startAnswer(c, { regionCode: region.code });
}

/** The `nonce` claim of an ID token, read WITHOUT checking the signature (UniAuth does that); only used to find our own challenge. */
function unverifiedNonce(credential: string): string | null {
  try {
    const payload = credential.split('.')[1];
    if (!payload) return null;
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const nonce = (JSON.parse(json) as { nonce?: unknown }).nonce;
    return typeof nonce === 'string' && nonce ? nonce : null;
  } catch {
    return null;
  }
}

/**
 * POST /verify/google: UniBooks' own single-use nonce still ties the token to this user and stops a replay (the challenge is
 * taken here); UniAuth then verifies the token against the Google client ids registered for UniBooks, and the campus rules.
 */
export async function uniauthVerifyGoogle(c: C) {
  const userId = userIdOf(c);
  const { credential } = await readJson(c.req);
  if (!credential || typeof credential !== 'string') apiError(400, 'auth.errMissingCredential');
  const nonce = unverifiedNonce(credential);
  if (!nonce) apiError(400, 'auth.errInvalidToken');
  const chal = await challengeStore(c.env, nonce).take();
  if (!chal || chal.type !== 'google_verify' || chal.userId !== userId || chal.challenge !== nonce) apiError(400, 'auth.errInvalidToken');
  const v = unwrapAuth(await c.env.AUTH!.verifySchoolEmailWithGoogle({ userId, credential, nonce }));
  await writeThrough(c, v.standing);
  return c.json({ code: 'acct.verifySuccess', edu_email: v.eduEmail });
}

/** POST /verify/unbind */
export async function uniauthUnbind(c: C) {
  const region = await getRegion(c);
  if (!region) apiError(400, 'sys.errUnknownRegion');
  const unbound = unwrapAuth(await c.env.AUTH!.unbindSchoolVerification({ userId: userIdOf(c), regionCode: region.code }));
  await writeThrough(c, unbound.standing);
  return c.json({ code: 'acct.unbindSuccess' });
}

// ------------------------------------------------------------------------- student ID --

/** Room in the multipart body for the fields and boundaries around the image. */
const MULTIPART_OVERHEAD = 64 * 1024;

const TYPE_OF_EXT = IMAGE_CONTENT_TYPES;

/**
 * POST /verify/student-id with multipart/form-data (school, student_number, image). UniBooks keeps the policy (is the school one
 * of its schools, does it take student-ID verification), checks the picture's size and magic bytes, and forwards the bytes in
 * ONE RPC call: nothing is written to this app's R2. Responds in the shape of the local route.
 */
export async function uniauthSubmitStudentId(c: C) {
  const region = await getRegion(c);
  if (!region) apiError(400, 'sys.errUnknownRegion');
  const userId = userIdOf(c);
  if (!(c.req.header('Content-Type') ?? '').toLowerCase().startsWith('multipart/form-data'))
    fieldErrors({ image: ['common.errValidation'] });
  // Refuse by the declared size before formData() reads the body into memory.
  const declared = Number(c.req.header('Content-Length'));
  if (!Number.isFinite(declared) || declared <= 0) apiError(411, 'common.errValidation');
  if (declared > MAX_IMAGE_BYTES + MULTIPART_OVERHEAD) apiError(413, 'school.errImageTooLarge');

  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return apiError(400, 'common.errValidation');
  }
  const schoolCode = typeof form.get('school') === 'string' ? (form.get('school') as string).trim().toUpperCase() : '';
  if (!schoolCode) fieldErrors({ school: ['common.errValidation'] });
  const row = await c.env.DB.prepare(
    'SELECT id, code, allows_student_id_verification AS allows FROM schools WHERE region_code = ? AND code = ? AND is_active = 1',
  )
    .bind(region.code, schoolCode)
    .first<{ id: number; code: string; allows: number }>();
  if (!row) apiError(400, 'acct.errSchoolNotSupported');
  if (!row.allows) apiError(400, 'acct.errStudentIdVerificationNotAllowed');
  const studentNumber = normalizeStudentNumber(form.get('student_number'));
  if (!studentNumber) apiError(400, 'acct.errInvalidStudentNumber');

  const file = form.get('image');
  if (!file || typeof file === 'string') fieldErrors({ image: ['common.errValidation'] });
  if (file.size === 0) apiError(400, 'school.errImageInvalid');
  if (file.size > MAX_IMAGE_BYTES) apiError(413, 'school.errImageTooLarge');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const ext = sniffImage(bytes);
  if (!ext) apiError(400, 'school.errImageType');

  const view = unwrapAuth(
    await c.env.AUTH!.submitStudentIdVerification({
      userId,
      schoolId: authSchoolId(region.code, row.code),
      studentNumber,
      contentType: TYPE_OF_EXT[ext] as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
      image: bytes,
    }),
  );
  return c.json({
    id: view.id,
    status: view.status,
    school: row.code,
    student_number: view.studentNumber,
    created_at: iso(view.createdAt),
  });
}

async function schoolLabel(c: C, authId: string): Promise<{ code: string; name: string }> {
  const id = await localSchoolId(c.env, authId);
  const row =
    id === null
      ? null
      : await c.env.DB.prepare('SELECT code, name FROM schools WHERE id = ?').bind(id).first<{ code: string; name: string }>();
  return row ?? { code: authId.split('-').slice(1).join('-'), name: '' };
}

/** GET /verify/student-id: the person's latest request in the region, read at UniAuth (uncached) and the mirror refreshed with it. */
export async function uniauthStudentIdStatus(c: C) {
  const region = await getRegion(c);
  if (!region) apiError(400, 'sys.errUnknownRegion');
  const status: UniAuthSchoolStatus = unwrapAuth(await c.env.AUTH!.getSchoolStatus({ userId: userIdOf(c) }));
  await syncSchoolMirror(c.env, userIdOf(c), status).catch((e) =>
    console.error('[school] write-through failed', e instanceof Error ? e.message : 'unknown'),
  );
  const req: UniAuthStudentIdRequestView | undefined = status.studentIdRequests.find((r) => r.regionCode.toUpperCase() === region.code);
  if (!req) return c.json({ request: null });
  const school = await schoolLabel(c, req.schoolId);
  return c.json({
    request: {
      id: req.id,
      status: req.status,
      school: school.code,
      school_name: school.name,
      student_number: req.studentNumber,
      reject_reason: req.rejectReason,
      created_at: iso(req.createdAt),
      updated_at: iso(req.updatedAt),
      reviewed_at: iso(req.reviewedAt),
    },
  });
}

/** DELETE /verify/student-id */
export async function uniauthCancelStudentId(c: C) {
  const region = await getRegion(c);
  if (!region) apiError(400, 'sys.errUnknownRegion');
  unwrapAuth(await c.env.AUTH!.cancelStudentIdVerification({ userId: userIdOf(c), regionCode: region.code }));
  return c.json({ ok: true, status: 'cancelled' });
}

// ------------------------------------------------------------------------ declared school --

/** PUT /me/school: UniAuth keeps the declared school, the "already asked" stamp and the lock a live verification puts on it. */
export async function uniauthDeclareSchool(c: C) {
  const { region, school, skip } = await readJson(c.req);
  if (typeof region !== 'string' || !region) fieldErrors({ region: ['common.errValidation'] });
  const regionCode = region.toUpperCase();
  if (!(await activeRegions(c.env)).has(regionCode)) fieldErrors({ region: ['common.errValidation'] });
  const userId = userIdOf(c);

  if (skip === true) {
    const declared = unwrapAuth(await c.env.AUTH!.declareSchool({ userId, regionCode, schoolId: null, skip: true }));
    await writeThrough(c, declared.standing);
    return c.json({ ok: true });
  }
  if (school === null) {
    const cleared = unwrapAuth(await c.env.AUTH!.declareSchool({ userId, regionCode, schoolId: null }));
    await writeThrough(c, cleared.standing);
    return c.json({ ok: true, school: null });
  }
  if (typeof school !== 'string' || !school.trim()) fieldErrors({ school: ['common.errValidation'] });
  // Policy side: only one of this product's active schools can be declared.
  const code = school.trim().toUpperCase();
  const row = await c.env.DB.prepare('SELECT id, code FROM schools WHERE region_code = ? AND code = ? AND is_active = 1')
    .bind(regionCode, code)
    .first<{ id: number; code: string }>();
  if (!row) fieldErrors({ school: ['common.errValidation'] });
  const set = unwrapAuth(await c.env.AUTH!.declareSchool({ userId, regionCode, schoolId: authSchoolId(regionCode, row.code) }));
  await writeThrough(c, set.standing);
  return c.json({ ok: true, school: row.code });
}
