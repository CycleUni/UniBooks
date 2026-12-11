import type { Region } from './db';
import type { UniAuthRpc } from './lib/uniauth';

/** What the ISBNnet resolver's lookup() RPC answers (its src/index.ts, IsbnLookup). */
export type IsbnnetLookup =
  | { status: 'found'; book: Partial<Record<'title' | 'authors' | 'publisher' | 'published_date' | 'cover_url' | 'isbn', string>> }
  | { status: 'not_found' | 'invalid_isbn' | 'upstream_error' };

/**
 * Bindings and variables of the single UniBooks Worker (wrangler.jsonc).
 */
export interface Env {
  // Bindings
  DB: D1Database;
  /** Advertisers and ads (kept apart from marketplace data). */
  DB_ADS: D1Database;
  /** Ad impression/click events (Workers Analytics Engine). */
  AD_EVENTS?: AnalyticsEngineDataset;
  /** Active user events (Workers Analytics Engine). */
  ACTIVITY_EVENTS?: AnalyticsEngineDataset;
  /** Per-client cap on ad view/click events (Workers rate limiting). */
  AD_STATS_LIMIT?: RateLimit;
  /** Per-client cap on the public ad list (Workers rate limiting). */
  AD_LIST_LIMIT?: RateLimit;
  /** Per-client cap on all /api reads (Workers rate limiting; see apiThrottle). */
  API_READ_LIMIT?: RateLimit;
  /** Per-client cap on all /api writes (Workers rate limiting; see apiThrottle). */
  API_WRITE_LIMIT?: RateLimit;
  /** Per-client cap on fresh builds for a `?v=` the edge has not caught up with (lib/cache.ts). */
  CACHE_BYPASS_LIMIT?: RateLimit;
  /** Per-client per-minute caps shared by scope (middleware/rateLimit.ts PLATFORM_LIMITS). */
  LIMIT_30_PER_MIN?: RateLimit;
  LIMIT_60_PER_MIN?: RateLimit;
  LIMIT_120_PER_MIN?: RateLimit;
  LIMIT_600_PER_MIN?: RateLimit;
  /** The ISBNnet resolver Worker (service binding, called over RPC); falls back to ISBNNET_RESOLVER_URL. */
  ISBNNET?: Fetcher & { lookup(isbn: string): Promise<IsbnnetLookup> };
  CHAT_ROOM: DurableObjectNamespace;
  USER_HUB: DurableObjectNamespace;
  ORDER_LOCK: DurableObjectNamespace;
  RATE_LIMITER: DurableObjectNamespace;
  CHALLENGE_STORE: DurableObjectNamespace;
  R2: R2Bucket;
  /** Private bucket for sensitive student ID verification photos (no public domain). */
  R2_PRIVATE: R2Bucket;
  KV: KVNamespace;
  EMAIL_QUEUE: Queue;
  PUSH_QUEUE: Queue;
  ASSETS: Fetcher;

  // Vars (wrangler.jsonc / .dev.vars)
  ENVIRONMENT: string; // 'production' | 'development' | 'test'
  DEFAULT_REGION: string;
  R2_PUBLIC_URL?: string;
  ALLOWED_IMAGE_HOSTS?: string;
  DEFAULT_FROM_EMAIL?: string;
  /** Public origin for links built outside a request (queues, cron); see lib/origin.ts. */
  SITE_ORIGIN?: string;
  GOOGLE_CLIENT_ID?: string;
  /** "uniauth": password and Google sign-in go through the AUTH service (UniAuth); anything else: UniBooks' own. */
  AUTH_BACKEND?: string;
  /** "mirror": the request path reads UniAuth's standing from the local mirror (no RPC). Anything else (default): the old per-request path, with a sampled comparison. See services/accounts/standingMode.ts. */
  UA_STANDING?: string;
  /** Share of requests (0 to 1) compared with the mirror in legacy mode; default 0.01. */
  UA_STANDING_SAMPLE?: string;
  /** UniAuth RPC (UniBooksClient entrypoint). See lib/uniauth.ts. */
  AUTH?: UniAuthRpc;
  /** Only when the ISBNNET service binding is unavailable (e.g. local dev). */
  ISBNNET_RESOLVER_URL?: string;
  /** Account id for the Analytics Engine SQL API (admin ad statistics). */
  CF_ACCOUNT_ID?: string;
  /** Sentry DSN (public), shared with the app build (client/scripts/set-env.js). */
  SENTRY_DSN?: string;

  // Secrets (`wrangler secret put`)
  /** Master secret (32+ characters); every signing key is derived from it (lib/jwt.ts). */
  SECRET_KEY: string;
  GOOGLE_BOOKS_API_KEY?: string;
  /** Google Books calls allowed per minute across the whole Worker (default 60). */
  /** Cloudflare Turnstile secret; set to ask for a challenge after repeated wrong passwords. */
  TURNSTILE_SECRET_KEY?: string;
  /** Turnstile site key (public), sent to the app with a challenge request. */
  TURNSTILE_SITE_KEY?: string;
  GOOGLE_BOOKS_PER_MINUTE?: string;
  MAILJET_API_KEY?: string;
  MAILJET_SECRET_KEY?: string;
  /** '1' = Mailjet SandboxMode: validate messages without delivering them. */
  MAILJET_SANDBOX?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_PROJECT_ID?: string;
  // Firebase web-push config handed to the app by /api/v1/auth/config/ (public values).
  FCM_WEB_API_KEY?: string;
  FCM_WEB_APP_ID?: string;
  FCM_MESSAGING_SENDER_ID?: string;
  FCM_VAPID_KEY?: string;
  ISBNNET_RESOLVER_SECRET?: string;
  /** API token with Account Analytics:Read, for the Analytics Engine SQL API. */
  CF_ANALYTICS_TOKEN?: string;
}

/** The signed-in user, as loaded from D1 by authMiddleware on each request. */
export interface AuthUser {
  id: string;
  email: string;
  role: 'user' | 'staff' | 'admin';
  isStaff: boolean;
  isAdmin: boolean;
  /**
   * The regions this staff user manages, null for every region. Set only when staff authority comes from UniAuth
   * (AUTH_BACKEND=uniauth); undefined means "read staff_managed_regions" (local mode).
   */
  managedRegions?: string[] | null;
}

export interface Variables {
  user?: AuthUser;
  userId?: string;
  /** When the signed-in user last proved who they are (epoch seconds; 0 when unknown). */
  authTime?: number;
  /** Set by lib/region getRegion(); read through that, not directly. */
  region?: string;
  regionObj?: Region | null;
}

export type AppEnv = {
  Bindings: Env;
  Variables: Variables;
};

export const isDev = (env: Env) => env.ENVIRONMENT === 'development' || env.ENVIRONMENT === 'test';
