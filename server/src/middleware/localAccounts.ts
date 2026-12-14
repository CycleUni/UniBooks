/**
 * For routes that change the account itself (registration, password, sign-in e-mail, passkey sign-in, deletion).
 * With AUTH_BACKEND=uniauth the local row only mirrors the CycleUni account, so these are refused with 409
 * auth.errManagedByAccountCenter and the app sends the person to the account centre (`account_center_url` of
 * GET /auth/config). Goes after authMiddleware and before requireRecentSignIn, so nobody is asked to sign in again
 * for something that is refused anyway.
 */
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { apiError } from '../lib/http';
import { uniauthEnabled } from '../services/accounts/uniauth';

export const localAccountsOnly = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (uniauthEnabled(c.env)) apiError(409, 'auth.errManagedByAccountCenter');
  await next();
};
