/**
 * Typed seam to UniAuth (the CycleUni account; design in the UniAuth repo, docs/02-rpc-api.md).
 * Every method returns a Result: `ok` with data, or an error code plus optional extras. Inputs are `unknown` on
 * the wire (UniAuth validates them), so these types describe what UniBooks sends, not what UniAuth trusts.
 */
export type UniAuthResult<T> = { ok: true; data: T } | { ok: false; code: string; status: number; extra?: Record<string, unknown> };

export interface UniAuthUser {
  id: string;
  email: string;
  emailVerified: boolean;
  username: string | null;
  displayName: string;
  givenName: string | null;
  familyName: string | null;
  avatarUrl: string | null;
  locale: 'zh-TW' | 'zh-HK' | 'en';
  tokenVersion: number;
  profileVersion: number;
  hasPassword: boolean;
  passkeyRequired: boolean;
}

/** UniAuth docs/02-rpc-api.md §3.2: the stored locale and the profile version it bumped. Errors: common.errValidation / errNotFound / errForbidden. */
export interface UniAuthSetLocaleResult {
  locale: 'zh-TW' | 'zh-HK' | 'en';
  profileVersion: number;
}

export interface UniAuthSessionCheck {
  status: 'ok' | 'locked' | 'deleted' | 'not_found';
  tokenVersion: number;
  consentsOutdated: boolean;
  user?: UniAuthUser;
}

// ── standing (UniAuth docs/11-standing-sync.md §4): what the mirror in `users.ua_*` holds ──

export type UniAuthConsentDocument = 'cycleuni' | 'unibooks' | 'unicou';

/** A restriction as UniAuth lets the person know it: never an internal note; a security lock carries no public note. */
export interface UniAuthRestriction {
  kind: 'security_lock' | 'ban' | 'suspension';
  /** security | fraud | harassment | spam | illegal | tos | other */
  reasonCode: string;
  publicNote: string | null;
  /** When ALL the sanctions in force are over (null: one of them has no end). The product lets the lock lapse at this time by its own clock. */
  expiresAt: number | null;
  appealUrl: string | null;
}

export interface UniAuthStandingStaff {
  roles: { role: string; scopeType: 'global' | 'region' | 'school'; scopeValue: string }[];
  permissions: Record<string, UniAuthPermissionScope>;
  /** Holds roles but has no passkey yet: roles and permissions are empty until one is registered. */
  dormant: boolean;
}

/** A person as UniAuth sees them, already filtered for this product. Events and getStanding share the shape. */
export interface UniAuthStanding {
  userId: string;
  /** Apply only when greater than the version held (strictly, for an event). */
  version: number;
  readAt: number;
  status: 'ok' | 'locked' | 'deleted' | 'not_found';
  /** Only goes up: apply with MAX, whatever `version` says. */
  tokenVersion: number;
  restriction: UniAuthRestriction | null;
  staff: UniAuthStandingStaff;
  terms: {
    accepted: Partial<Record<UniAuthConsentDocument, string | null>>;
    current: Partial<Record<UniAuthConsentDocument, { version: string; publishedAt: number }>>;
  };
  /** No campus address and no student number: the mirror keeps what it has of those. */
  school: {
    promptedAt: number | null;
    declared: { regionCode: string; schoolId: string; updatedAt: number }[];
    verifications: {
      id: string;
      regionCode: string;
      schoolId: string;
      method: UniAuthSchoolMethod;
      verifiedAt: number;
      lastReverifiedAt: number | null;
      expiresAt: number | null;
      active: boolean;
      live: boolean;
    }[];
  };
}

/** getStanding, and every sign-in: also the profile (`user`, set when status is 'ok'). */
export interface UniAuthStandingResult extends UniAuthStanding {
  user?: UniAuthUser;
}

export interface UniAuthExchange {
  user: UniAuthUser;
  /** The person's standing for this product right now (a UniAuth that predates docs/11 does not send it). */
  standing?: UniAuthStanding;
  /** Documents the person still has to accept for this product (empty: all accepted at their current versions). */
  consentsRequired?: string[];
  [key: string]: unknown;
}

/** A passkey as UniAuth lists it. */
export interface UniAuthPasskey {
  id: string;
  name: string;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export type UniAuthSchoolMethod = 'email' | 'google' | 'staff' | 'student_id';

/** One verification as the person sees it (UniAuth docs/02-rpc-api.md §3.6). Times are epoch milliseconds, school ids UniAuth ids (TW-NTU). */
export interface UniAuthVerificationView {
  id: string;
  regionCode: string;
  schoolId: string;
  method: UniAuthSchoolMethod;
  eduEmail: string | null;
  studentNumber: string | null;
  verifiedAt: number;
  lastReverifiedAt: number | null;
  expiresAt: number | null;
  /** Not unbound or revoked. Past `expiresAt` it is still active but no longer live: expiry sends no event. */
  active: boolean;
  live: boolean;
}

export interface UniAuthStudentIdRequestView {
  id: string;
  regionCode: string;
  schoolId: string;
  studentNumber: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  rejectReason: string;
  createdAt: number;
  updatedAt: number;
  reviewedAt: number | null;
}

export interface UniAuthSchoolStatus {
  userId: string;
  promptedAt: number | null;
  declared: { regionCode: string; schoolId: string; updatedAt: number }[];
  verifications: UniAuthVerificationView[];
  /** The latest request of each region. */
  studentIdRequests: UniAuthStudentIdRequestView[];
}

/** What other people's pages may know: only live verifications, no address or number. */
export interface UniAuthSchoolBrief {
  declared: { regionCode: string; schoolId: string }[];
  verifications: { regionCode: string; schoolId: string; method: UniAuthSchoolMethod; expiresAt: number | null }[];
}

/** A permission's reach (UniAuth docs/07-admin-roles.md): everything, or these regions / schools. */
export interface UniAuthPermissionScope {
  global: boolean;
  regions: string[];
  schools: string[];
}

/** What UniBooks' UniAuth entrypoint says about one person's staff roles (docs/02-rpc-api.md §3.7): only UniBooks' own. */
export interface UniAuthStaffScopes {
  roles: { role: string; scopeType: 'global' | 'region' | 'school'; scopeValue: string }[];
  /** Keyed by permission: `unibooks.admin`, `unibooks.staff`. Absent: not held. */
  permissions: Record<string, UniAuthPermissionScope>;
}

/** Where UniAuth keeps the passkeys: the RP ID of every credential, and the hosted page to manage them without Related Origin Requests. */
export const UNIAUTH_PASSKEY_RP_ID = 'cycleuni.com';
export const UNIAUTH_ACCOUNT_URL = 'https://cycleuni.com/account';
/** UniAuth's hosted sign-in and consent page (authorization code + PKCE). */
export const UNIAUTH_AUTHORIZE_URL = 'https://cycleuni.com/account/authorize';
/** UniAuth's admin app: staff roles, student-ID review, verifications. */
export const UNIAUTH_ADMIN_URL = 'https://cycleuni.com/account/admin';

export interface UniAuthRpc {
  ping(): UniAuthResult<{ client: string; env: string }>;
  signInWithPassword(input: {
    email: string;
    password: string;
    turnstileToken?: string | undefined;
    clientIp?: string | undefined;
  }): Promise<UniAuthResult<UniAuthExchange>>;
  signInWithIdToken(input: {
    provider: 'google' | 'apple';
    credential: string;
    nonce?: string | undefined;
    name?: string | undefined;
    clientIp?: string | undefined;
  }): Promise<UniAuthResult<UniAuthExchange>>;
  rebind(input: Record<string, unknown>): Promise<UniAuthResult<UniAuthExchange>>;
  /** `locale` (≤16 chars, optional): the language of the mail; see UniAuth docs/02-rpc-api.md, language section. */
  register(input: Record<string, unknown>): Promise<UniAuthResult<{ status: 'pending' }>>;
  requestPasswordReset(input: Record<string, unknown>): Promise<UniAuthResult<{ status: 'pending' }>>;
  changePassword(input: {
    userId: string;
    currentPassword: string;
    newPassword: string;
    locale?: string | undefined;
  }): Promise<UniAuthResult<{ status: 'changed' }>>;
  exchangeCode(input: Record<string, unknown>): Promise<UniAuthResult<UniAuthExchange>>;
  checkSession(input: { userId: string; tokenVersion?: number }): Promise<UniAuthResult<UniAuthSessionCheck>>;
  /** The person's language, written back (UniAuth `users.locale` is the one source: docs/08 B4). Best effort at the caller. */
  setLocale(input: unknown): Promise<UniAuthResult<UniAuthSetLocaleResult>>;
  getProfiles(input: { userIds: string[] }): Promise<UniAuthResult<Record<string, unknown>>>;
  getTerms(): Promise<UniAuthResult<{ documents: { document: string; version: string }[] }>>;
  /** `standing`: the person's standing after accepting (write-through). */
  acceptConsents(input: {
    userId: string;
    documents: { document: string; version: string }[];
  }): Promise<UniAuthResult<{ missing: string[]; standing?: UniAuthStanding }>>;
  /** Everything the mirror holds, in one round trip: at refresh and when the mirror is old (never per request). */
  getStanding(input: { userId: string }): Promise<UniAuthResult<UniAuthStandingResult>>;
  ackMerge(input: { requestId: string; ok: boolean; reason?: string | undefined }): Promise<UniAuthResult<{ status: string }>>;
  passkeyLoginOptions(input: {
    origin?: string | undefined;
    clientIp?: string | undefined;
  }): Promise<UniAuthResult<{ challengeId: string; options: unknown }>>;
  signInWithPasskey(input: {
    challengeId: string;
    response: unknown;
    origin: string;
    clientIp?: string | undefined;
    turnstileToken?: string | undefined;
  }): Promise<UniAuthResult<UniAuthExchange>>;
  listPasskeys(input: { userId: string }): Promise<UniAuthResult<{ passkeys: UniAuthPasskey[] }>>;
  passkeyRegistrationOptions(input: { userId: string; origin: string }): Promise<UniAuthResult<{ challengeId: string; options: unknown }>>;
  verifyPasskeyRegistration(input: {
    userId: string;
    challengeId: string;
    response: unknown;
    origin: string;
    name?: string | undefined;
    locale?: string | undefined;
  }): Promise<UniAuthResult<{ id: string; name: string; standing?: UniAuthStanding }>>;
  renamePasskey(input: { userId: string; id: string; name: string }): Promise<UniAuthResult<{ id: string; name: string }>>;
  deletePasskey(input: { userId: string; id: string }): Promise<UniAuthResult<{ status: 'deleted' }>>;
  resolveUsername(input: { username: string }): Promise<UniAuthResult<{ userId: string } | null>>;
  // School verification (UniAuth docs/06-school-verification.md): e-mail, student ID and declared school live there.
  getSchoolStatus(input: { userId: string; regionCode?: string | undefined }): Promise<UniAuthResult<UniAuthSchoolStatus>>;
  /** At most 200 ids. Users without any data are absent from the answer. */
  getSchoolStatuses(input: {
    userIds: string[];
    regionCode?: string | undefined;
  }): Promise<UniAuthResult<Record<string, UniAuthSchoolBrief>>>;
  declareSchool(input: {
    userId: string;
    regionCode: string;
    schoolId: string | null;
    skip?: boolean | undefined;
  }): Promise<
    UniAuthResult<{ declared: { regionCode: string; schoolId: string } | null; promptedAt: number | null; standing?: UniAuthStanding }>
  >;
  startSchoolEmailVerification(input: {
    userId: string;
    eduEmail?: string | undefined;
    regionCode?: string | undefined;
    locale?: string | undefined;
  }): Promise<
    UniAuthResult<
      | { status: 'sent'; eduEmail: string; schoolId: string }
      | { status: 'verified'; eduEmail: string; schoolId: string; verification: UniAuthVerificationView; standing?: UniAuthStanding }
    >
  >;
  confirmSchoolEmail(input: {
    id: string;
    token: string;
  }): Promise<
    UniAuthResult<{ status: 'verified' | 'already'; userId: string; regionCode: string; schoolId: string; expiresAt: number | null }>
  >;
  verifySchoolEmailWithGoogle(input: {
    userId: string;
    credential: string;
    nonce?: string | undefined;
  }): Promise<UniAuthResult<UniAuthVerificationView & { standing?: UniAuthStanding }>>;
  unbindSchoolVerification(input: {
    userId: string;
    regionCode: string;
  }): Promise<UniAuthResult<{ status: 'unbound'; standing?: UniAuthStanding }>>;
  submitStudentIdVerification(input: {
    userId: string;
    schoolId: string;
    studentNumber: string;
    contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
    image: Uint8Array | ArrayBuffer;
  }): Promise<UniAuthResult<UniAuthStudentIdRequestView>>;
  cancelStudentIdVerification(input: { userId: string; regionCode: string }): Promise<UniAuthResult<{ status: 'cancelled' }>>;
  // Staff roles (docs/07-admin-roles.md): UniBooks only ever sees its own (`unibooks.*`). Locked, disabled or deleted: empty.
  getStaffScopes(input: { userId: string }): Promise<UniAuthResult<UniAuthStaffScopes>>;
  checkStaff(input: {
    userId: string;
    permission: 'unibooks.admin' | 'unibooks.staff';
    regionCode?: string | undefined;
    schoolId?: string | undefined;
  }): Promise<UniAuthResult<{ allowed: boolean; scope: UniAuthPermissionScope | null }>>;
}

/**
 * What UniAuth puts on this product's event queue (UniAuth docs/02-rpc-api.md §5, docs/11 §4). At-least-once and unordered.
 * An event about one person carries `standing`: apply it when `standing.version` is greater than the mirror's, otherwise it is a
 * duplicate or late and does nothing. A UniAuth with `UA_STANDING=legacy` sends the old shape (no `standing`, no new types).
 */
type WithStanding = { standing?: UniAuthStanding };
export type UniAuthEvent =
  | ({ type: 'account.deleted'; userId: string } & WithStanding)
  | { type: 'account.merged'; requestId: string; fromUserId: string; toUserId: string }
  | ({ type: 'account.locked'; userId: string } & WithStanding)
  | ({ type: 'account.unlocked'; userId: string } & WithStanding)
  | ({ type: 'sanction.created'; userId: string; sanctionId: string; kind: UniAuthRestriction['kind'] } & WithStanding)
  | ({ type: 'sanction.lifted'; userId: string; sanctionId: string } & WithStanding)
  | ({ type: 'standing.changed'; userId: string; reason: 'passkey' | 'resync' } & WithStanding)
  | { type: 'school.changed'; version: number }
  // The person's roles for that product changed (UniAuth docs/07 §7).
  | ({ type: 'staff.changed'; userId: string; product: 'unibooks' | 'unicou' } & WithStanding)
  // `publishedAt` is the ordering key (absent from a UniAuth that predates docs/11).
  | { type: 'consent.changed'; document: string; version: string; publishedAt?: number }
  | ({
      type: 'school.verified';
      userId: string;
      regionCode: string;
      schoolId: string;
      method: UniAuthSchoolMethod;
      verifiedAt: number;
      expiresAt: number | null;
    } & WithStanding)
  | ({
      type: 'school.verification_revoked';
      userId: string;
      regionCode: string;
      schoolId: string;
      reason: 'unbound' | 'admin';
    } & WithStanding)
  | ({ type: 'school.declared'; userId: string; regionCode: string; schoolId: string | null } & WithStanding)
  // UniAuth's 90-day clearing wiped this person's inactive school-verification PII (campus address, student number). Carries no
  // personal data and no snapshot; the product wipes its own copies (docs/uniauth-school-data.md).
  | { type: 'school.pii_cleared'; userId: string; clearedAt: number }
  | ({
      type: 'school.student_id_decided';
      userId: string;
      regionCode: string;
      requestId: string;
      status: 'approved' | 'rejected';
      rejectReason?: string;
    } & WithStanding);
export type UniAuthEventMessage = UniAuthEvent & { eventId: string; at: number };
