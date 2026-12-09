import { createFactory } from 'hono/factory';
import type { AppEnv } from '../env';

/**
 * `defineHandler` with the app's Env (bindings and context variables) baked in,
 * so `c.env` and `c.get()` are typed. A returned object is the JSON body, and
 * `c.status(201)` sets the status. Bodies are still read with `readJson` and
 * checked with `validate`, which keep the body cap and the API error contract
 * (see lib/http.ts) that hono's own validation targets would bypass.
 */
export const { defineHandler } = createFactory<AppEnv>();
