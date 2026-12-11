import { Injectable, Inject, Injector, PLATFORM_ID } from '@angular/core';
import { Router } from '@angular/router';
import {
  HttpInterceptor,
  HttpRequest,
  HttpHandler,
  HttpEvent,
  HttpErrorResponse,
  HttpContextToken,
} from '@angular/common/http';

/** Set on public endpoints (anonymous-friendly views) so a 401 on them is
 * passed straight through instead of triggering a session refresh. The
 * session cookie still travels with them — the browser attaches it to every
 * same-origin request — and the server treats a stale one as anonymous. */
export const SKIP_AUTH = new HttpContextToken<boolean>(() => false);
import { Observable, of, throwError } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { isPlatformBrowser } from '@angular/common';
import { AuthStore, hasAccessHint, hasSessionHint } from './auth.store';
import { SessionRefreshService } from './session-refresh.service';
import { RegionService } from './region.service';
import { regionUrlTree } from './region-path';
import { restrictionOf } from './restriction.util';
import { environment } from '../../environments/environment';

/**
 * The session lives in HttpOnly cookies the server sets (server/src/lib/session.ts):
 * this interceptor never sees a token and never attaches one. Its one job is
 * the expired access cookie — on a 401 from the API it asks /auth/refresh/
 * (which reads the refresh cookie and sets a fresh pair) once, shared by every
 * request that failed meanwhile, and replays the original request.
 *
 * It also refreshes *before* a request when the readable `ub_access` hint has
 * lapsed (the access cookie is gone or about to be): otherwise a returning
 * visitor's first page sends every call twice, once for a 401 and once again.
 */
@Injectable()
export class AuthInterceptor implements HttpInterceptor {
  constructor(
    private authStore: AuthStore,
    private sessionRefresh: SessionRefreshService,
    private injector: Injector,
    @Inject(PLATFORM_ID) private platformId: Object,
  ) {}

  intercept(request: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
    // Chat (/api/chat) carries its own room- or hub-scoped bearer token set by
    // the caller; a 401 there is about that token, not the session.
    if (!request.url.startsWith(environment.backendUrl)) {
      return next.handle(request);
    }

    const shouldHandle401 =
      !this.isAuthEndpoint(request.url) &&
      !request.context.get(SKIP_AUTH) &&
      isPlatformBrowser(this.platformId);

    // Signed in but the access cookie has lapsed: refresh first (shared with
    // every other request doing the same). A refresh that fails leaves the
    // request to the 401 path below, which owns the sign-out.
    const send$ = shouldHandle401 && hasSessionHint() && !hasAccessHint()
      ? this.sessionRefresh.refresh().pipe(catchError(() => of(null)), switchMap(() => next.handle(request)))
      : next.handle(request);

    return send$.pipe(
      catchError((error) => {
        if (error instanceof HttpErrorResponse && error.status === 401 && shouldHandle401) {
          return this.refreshAndRetry(request, next, error);
        }
        if (error instanceof HttpErrorResponse && isPlatformBrowser(this.platformId) && this.isRestricted(error)) {
          this.sendToLogin(error);
        }
        if (error instanceof HttpErrorResponse && isPlatformBrowser(this.platformId) && this.isTermsRequired(request, error)) {
          this.sendToTerms();
        }
        return throwError(() => error);
      }),
    );
  }

  /** 403 auth.errAccountDisabled with a restriction: a sanction or security lock at UniAuth, applied while signed in. */
  private isRestricted(error: HttpErrorResponse): boolean {
    return (
      (error.status === 403 || error.status === 401) &&
      error.error?.error?.code === 'auth.errAccountDisabled' &&
      restrictionOf(error) !== null &&
      this.authStore.isAuthenticated()
    );
  }

  /** The session ends and the sign-in page tells the person why (and where to appeal). */
  private sendToLogin(error: HttpErrorResponse): void {
    this.authStore.restriction.set(restrictionOf(error));
    this.authStore.endSession(false);
    const router = this.injector.get(Router);
    if (/\/login\/?$/.test(router.url.split(/[?#]/)[0])) return;
    router.navigateByUrl(regionUrlTree(router, this.injector.get(RegionService), ['/login']));
  }

  /** 403 auth.errTermsRequired: the server blocks a signed-in user whose terms at UniAuth are outdated. */
  private isTermsRequired(request: HttpRequest<any>, error: HttpErrorResponse): boolean {
    return (
      error.status === 403 &&
      error.error?.error?.code === 'auth.errTermsRequired' &&
      !request.url.includes('/auth/terms')
    );
  }

  private redirectingToTerms = false;

  /** To /terms with the current page as returnUrl: once (not while already there or on the way), so no loop. */
  private sendToTerms(): void {
    this.authStore.termsPending.set(true);
    const router = this.injector.get(Router);
    const path = router.url.split(/[?#]/)[0];
    if (this.redirectingToTerms || /\/terms\/?$/.test(path)) return;
    this.redirectingToTerms = true;
    const tree = regionUrlTree(router, this.injector.get(RegionService), ['/terms'], { queryParams: { returnUrl: router.url } });
    router.navigateByUrl(tree).finally(() => (this.redirectingToTerms = false));
  }

  /** Endpoints whose 401 means "wrong credentials", not "session expired". */
  private isAuthEndpoint(url: string): boolean {
    return (
      url.includes('/auth/login') ||
      url.includes('/auth/google') ||
      url.includes('/auth/register') ||
      url.includes('/auth/verify-registration') ||
      url.includes('/auth/refresh')
    );
  }

  private refreshAndRetry(
    request: HttpRequest<any>,
    next: HttpHandler,
    original: HttpErrorResponse,
  ): Observable<HttpEvent<any>> {
    // No hint cookie means no refresh cookie either (they share a lifetime and
    // are cleared together): asking would only earn a second 401.
    if (!hasSessionHint()) {
      if (this.authStore.isAuthenticated()) this.authStore.endSession();
      return throwError(() => original);
    }
    // Replayed once: a 401 on the retry is the answer, not another refresh.
    return this.sessionRefresh.refresh().pipe(switchMap(() => next.handle(request)));
  }

}
