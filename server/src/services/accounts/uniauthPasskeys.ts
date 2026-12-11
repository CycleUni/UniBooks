/**
 * Passkeys through UniAuth (AUTH_BACKEND=uniauth): the credentials live there with RP ID cycleuni.com, and the browser
 * runs the ceremony on UniBooks' own origin through Related Origin Requests. These handlers keep the request and
 * response shapes of the local passkey routes (services/accounts/passkeys.ts), so the app talks to the same paths.
 * UniAuth does not check session recency for management calls: the routes do that (requireRecentSignIn) first.
 */
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { apiError, readJson } from '../../lib/http';
import { siteOrigin } from '../../lib/origin';
import { UNIAUTH_ACCOUNT_URL, UNIAUTH_PASSKEY_RP_ID } from '../../lib/uniauth';
import { applyFromRpc } from './standing';
import { revokeAllTokensForUser } from './tokens';
import { mirrorUser, uniauthLocale, unwrapAuth } from './uniauth';

type C = Context<AppEnv>;

/** What the app is told about passkeys under AUTH_BACKEND=uniauth (GET /auth/config). */
export const uniauthPasskeyConfig = { provider: 'uniauth', rp_id: UNIAUTH_PASSKEY_RP_ID, manage_url: UNIAUTH_ACCOUNT_URL } as const;

/**
 * The browser origin UniAuth must see (exactly `location.origin`): the Origin header, accepted only when it is this
 * app's own configured origin or the origin it is being served from. UniAuth then checks it against the origins
 * registered for UniBooks and refuses anything else (common.errForbiddenOrigin).
 */
export function passkeyOrigin(c: C): string {
  const origin = c.req.header('Origin');
  const own = [siteOrigin(c.env), new URL(c.req.url).origin];
  if (!origin || !own.includes(origin)) apiError(403, 'common.errForbiddenOrigin');
  return origin;
}

/**
 * The refusals UniAuth's passkey methods pass through unchanged (unwrapAuth). They are not raised in this repo, so they are
 * listed here: the app has a text for each (client/src/app/core/i18n), and its key-usage check reads the server source.
 */
export const UNIAUTH_PASSKEY_ERRORS = ['auth.errPasskeyFailed', 'auth.errPasskeyLimit', 'auth.errLastSignInMethod'] as const;

const clientIp = (c: C) => c.req.header('CF-Connecting-IP');

export async function uniauthPasskeyLoginOptions(c: C) {
  const r = unwrapAuth(await c.env.AUTH!.passkeyLoginOptions({ origin: passkeyOrigin(c), clientIp: clientIp(c) }));
  return c.json({ challenge_id: r.challengeId, options: r.options });
}

/** The exchange of a verified passkey sign-in; the caller finishes it like any other UniAuth sign-in. */
export async function uniauthPasskeyExchange(c: C) {
  const body = await readJson(c.req);
  const challengeId = body.challenge_id;
  const response = body.response as { id?: unknown } | undefined;
  if (typeof challengeId !== 'string' || !challengeId || !response || typeof response.id !== 'string') {
    apiError(400, 'auth.errPasskeyChallenge');
  }
  const challenge = body.cf_turnstile_response;
  const exchange = unwrapAuth(
    await c.env.AUTH!.signInWithPasskey({
      challengeId,
      response,
      origin: passkeyOrigin(c),
      clientIp: clientIp(c),
      turnstileToken: typeof challenge === 'string' ? challenge : undefined,
    }),
  );
  return { user: await mirrorUser(c.env, exchange.user, exchange.standing), consentsRequired: exchange.consentsRequired };
}

export async function uniauthPasskeyRegistrationOptions(c: C, userId: string) {
  const r = unwrapAuth(await c.env.AUTH!.passkeyRegistrationOptions({ userId, origin: passkeyOrigin(c) }));
  return c.json({ challenge_id: r.challengeId, options: r.options });
}

export async function uniauthVerifyPasskeyRegistration(c: C, userId: string) {
  const body = await readJson(c.req);
  const challengeId = body.challenge_id;
  if (typeof challengeId !== 'string' || !challengeId || !body.response) apiError(400, 'auth.errPasskeyChallenge');
  const r = unwrapAuth(
    await c.env.AUTH!.verifyPasskeyRegistration({
      userId,
      challengeId,
      response: body.response,
      origin: passkeyOrigin(c),
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
      locale: uniauthLocale(c),
    }),
  );
  // A staff member's roles wake up with the first passkey, and UniAuth ends the sessions that had none (tokenVersion rises, on
  // purpose): the mirror follows at once, and so do this product's refresh tokens; the person signs in again with the passkey.
  if (await applyFromRpc(c.env, r.standing)) await revokeAllTokensForUser(c.env, userId);
  return c.json({ id: r.id, name: r.name }, 201);
}

export async function uniauthListPasskeys(c: C, userId: string) {
  const { passkeys } = unwrapAuth(await c.env.AUTH!.listPasskeys({ userId }));
  return c.json(
    [...passkeys].reverse().map((p) => ({
      id: p.id,
      name: p.name,
      aaguid: null,
      provider: null,
      icon_light: null,
      icon_dark: null,
      created_at: p.createdAt,
      last_used_at: p.lastUsedAt,
      device_type: p.deviceType,
      backed_up: p.backedUp,
    })),
  );
}

export async function uniauthRenamePasskey(c: C, userId: string, id: string) {
  const body = await readJson(c.req);
  if (typeof body.name !== 'string' || !body.name.trim()) apiError(400, 'common.errValidation');
  const r = unwrapAuth(await c.env.AUTH!.renamePasskey({ userId, id, name: body.name.trim() }));
  return c.json({ id: r.id, name: r.name });
}

export async function uniauthDeletePasskey(c: C, userId: string, id: string) {
  unwrapAuth(await c.env.AUTH!.deletePasskey({ userId, id }));
  return c.body(null, 204);
}
