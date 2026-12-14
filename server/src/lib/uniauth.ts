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
  locale: 'zh-TW' | 'en';
  tokenVersion: number;
  profileVersion: number;
  hasPassword: boolean;
  passkeyRequired: boolean;
}

export interface UniAuthSessionCheck {
  status: 'ok' | 'locked' | 'deleted' | 'not_found';
  tokenVersion: number;
  consentsOutdated: boolean;
  user?: UniAuthUser;
}

export interface UniAuthExchange {
  user: UniAuthUser;
  /** Documents the person still has to accept for this product (empty: all accepted at their current versions). */
  consentsRequired?: string[];
  [key: string]: unknown;
}

/**
 * The codes of UniAuth's sign-in RPCs that unwrapAuth passes to the app unchanged and that say something the person can
 * act on (UniAuth src/lib/errors.ts). The app translates each one; client/src/app/core/api-error.util.spec.ts reads this
 * list. Others (common.errForbidden, common.errInternal) show the generic sign-in failure.
 */
export const UNIAUTH_ERROR_CODES = [
  'auth.errEmailUnverified',
  'auth.errIdTokenInvalid',
  'auth.errIdentityTaken',
  'auth.errGoogleAccountMismatch',
  'auth.errRebindTokenInvalid',
  'auth.errTurnstileFailed',
  'auth.errSecondFactorRequired',
  'auth.errAccountRestricted',
  'common.errConflict',
  'common.errUnavailable',
] as const;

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
  register(input: Record<string, unknown>): Promise<UniAuthResult<{ status: 'pending' }>>;
  requestPasswordReset(input: Record<string, unknown>): Promise<UniAuthResult<{ status: 'pending' }>>;
  exchangeCode(input: Record<string, unknown>): Promise<UniAuthResult<UniAuthExchange>>;
  checkSession(input: { userId: string; tokenVersion?: number }): Promise<UniAuthResult<UniAuthSessionCheck>>;
  getProfiles(input: { userIds: string[] }): Promise<UniAuthResult<Record<string, unknown>>>;
  getTerms(): Promise<UniAuthResult<{ documents: { document: string; version: string }[] }>>;
  acceptConsents(input: {
    userId: string;
    documents: { document: string; version: string }[];
  }): Promise<UniAuthResult<{ missing: string[] }>>;
  ackMerge(input: { requestId: string; ok: boolean; reason?: string | undefined }): Promise<UniAuthResult<{ status: string }>>;
  resolveUsername(input: { username: string }): Promise<UniAuthResult<{ userId: string } | null>>;
}

/** What UniAuth puts on this product's event queue (UniAuth docs/02-rpc-api.md §5). At-least-once: de-duplicate by eventId. */
export type UniAuthEvent =
  | { type: 'account.deleted'; userId: string }
  | { type: 'account.merged'; requestId: string; fromUserId: string; toUserId: string }
  | { type: 'account.locked'; userId: string }
  | { type: 'school.changed'; version: number }
  | { type: 'consent.changed'; document: string; version: string };
export type UniAuthEventMessage = UniAuthEvent & { eventId: string; at: number };
