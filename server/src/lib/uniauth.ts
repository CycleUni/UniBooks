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

/** A passkey as UniAuth lists it. */
export interface UniAuthPasskey {
  id: string;
  name: string;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Where UniAuth keeps the passkeys: the RP ID of every credential, and the hosted page to manage them without Related Origin Requests. */
export const UNIAUTH_PASSKEY_RP_ID = 'cycleuni.com';
export const UNIAUTH_ACCOUNT_URL = 'https://cycleuni.com/account';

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
  changePassword(input: { userId: string; currentPassword: string; newPassword: string }): Promise<UniAuthResult<{ status: 'changed' }>>;
  exchangeCode(input: Record<string, unknown>): Promise<UniAuthResult<UniAuthExchange>>;
  checkSession(input: { userId: string; tokenVersion?: number }): Promise<UniAuthResult<UniAuthSessionCheck>>;
  getProfiles(input: { userIds: string[] }): Promise<UniAuthResult<Record<string, unknown>>>;
  getTerms(): Promise<UniAuthResult<{ documents: { document: string; version: string }[] }>>;
  acceptConsents(input: {
    userId: string;
    documents: { document: string; version: string }[];
  }): Promise<UniAuthResult<{ missing: string[] }>>;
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
  }): Promise<UniAuthResult<{ id: string; name: string }>>;
  renamePasskey(input: { userId: string; id: string; name: string }): Promise<UniAuthResult<{ id: string; name: string }>>;
  deletePasskey(input: { userId: string; id: string }): Promise<UniAuthResult<{ status: 'deleted' }>>;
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
