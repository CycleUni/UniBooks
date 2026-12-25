import type { ActivatedRoute, Router } from '@angular/router';

/**
 * Query parameters that carry a one-time credential: the password-reset and
 * registration links (`token`) and the email-change confirmation
 * (`email_change_token`). Each is good for its whole lifetime to whoever
 * holds it, so it must not reach analytics, error reports or session replays,
 * which every route change's URL otherwise does.
 */
export const SENSITIVE_QUERY_PARAMS: readonly string[] = ['token', 'email_change_token'];

const REDACTED = 'redacted';

/** Parameters whose value is itself a URL of this app (where to go after signing in). */
const NESTED_URL_PARAMS: readonly string[] = ['returnUrl'];

/** Query parameters that name a conversation (`chat`) or an order (`orderId`). */
const RECORD_QUERY_PARAMS: readonly string[] = ['chat', 'orderId'];

/** Pages whose path names an account (a seller's page) or, in the admin console, an account or an order. */
const RECORD_PATHS = /\/(seller|admin\/users|admin\/orders)\/[^/?#]+/g;

/** `url` with every sensitive parameter's value replaced. Works on absolute
 *  URLs and on the router's relative ones; anything unparseable comes back
 *  with its whole query string dropped rather than as it was. */
export function redactSensitiveUrl(url: string): string {
  return redactParams(url, SENSITIVE_QUERY_PARAMS, redactSensitiveUrl);
}

/**
 * `url` as Google Analytics may see it: without the one-time tokens, and
 * without the ids of an account, an order or a conversation, which would tie
 * the visit to them.
 */
export function redactForAnalytics(url: string): string {
  const [, path, rest] = /^([^?#]*)(.*)$/s.exec(url)!;
  return redactParams(path.replace(RECORD_PATHS, `/$1/${REDACTED}`) + rest, [...SENSITIVE_QUERY_PARAMS, ...RECORD_QUERY_PARAMS], redactForAnalytics);
}

/** `nestedRedact` cleans a parameter that is itself a URL of this app. */
function redactParams(url: string, names: readonly string[], nestedRedact: (url: string) => string): string {
  if (!url || !url.includes('?')) return url;
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(url);
  try {
    const parsed = new URL(url, 'http://relative.invalid');
    let changed = false;
    for (const name of names) {
      if (parsed.searchParams.has(name)) {
        parsed.searchParams.set(name, REDACTED);
        changed = true;
      }
    }
    // A signed-out visitor following an emailed link lands on /login with the
    // link's whole URL, token and all, in returnUrl. The navigation needs it;
    // analytics and error reports get it redacted, however deeply it nests.
    for (const name of NESTED_URL_PARAMS) {
      const nested = parsed.searchParams.get(name);
      if (nested && !nested.startsWith('?')) {
        const clean = nestedRedact(nested);
        if (clean !== nested) {
          parsed.searchParams.set(name, clean);
          changed = true;
        }
      }
    }
    if (!changed) return url;
    return absolute ? parsed.toString() : parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return url.split('?')[0];
  }
}

/** Take the one-time tokens out of the address bar once a page has read them,
 *  so they do not stay in history, a copied link, or a session replay. */
export function clearSensitiveParams(router: Router, route: ActivatedRoute): void {
  const queryParams = Object.fromEntries(SENSITIVE_QUERY_PARAMS.map(name => [name, null]));
  void router.navigate([], { relativeTo: route, queryParams, queryParamsHandling: 'merge', replaceUrl: true });
}
