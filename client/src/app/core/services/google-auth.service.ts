import { ApplicationRef, Injectable, NgZone, inject, PLATFORM_ID, effect, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { AuthStore } from '../auth.store';
import { I18nService } from '../i18n.service';
import { ThemeService } from './theme.service';
import { ToastService } from './toast.service';
import { parseApiError } from '../api-error.util';
import { whenPageStable } from '../page-settled';
import { environment } from '../../../environments/environment';
import { EMPTY, Observable, tap } from 'rxjs';


/** The width Google accepts for its button (200–400 px), from the container's width. */
export function buttonWidthFor(container: HTMLElement): number {
  return Math.max(200, Math.min(Math.floor(container.clientWidth) || 280, 400));
}

export interface CampusVerifyButtonOptions {
  nonce: string;
  hd?: string;
  onCredential: (credential: string) => void;
  onError?: (err: any) => void;
  onReady?: () => void;
  onClick?: () => void;
}

@Injectable({
  providedIn: 'root'
})
export class GoogleAuthService {
  private authStore = inject(AuthStore);
  private i18n = inject(I18nService);
  private themeService = inject(ThemeService);
  private toast = inject(ToastService);
  private platformId = inject(PLATFORM_ID);
  private appRef = inject(ApplicationRef);
  private zone = inject(NgZone);

  /** How long the button shows it is opening the account chooser. GIS says
   *  nothing when that dialog is dismissed, so the state cannot wait for it. */
  static readonly OPENING_MS = 4000;

  /** The Google button is drawn; until then the auth page holds its place. */
  readonly buttonReady = signal(false);
  /** Google's script would not load (a blocker, or a network that refuses
   *  accounts.google.com), so there will be no button to wait for. */
  readonly buttonFailed = signal(false);
  /** The button was pressed and the browser's account chooser is on its way.
   *  Without it the press looked like nothing happened for the second or so
   *  the browser takes to show the dialog. */
  readonly opening = signal(false);
  /** A Google credential is with the backend. Stays set after a success, as
   *  the auth page is about to leave; cleared on failure or sign-out. */
  readonly signingIn = signal(false);
  /** With UniAuth: the Google account picked no longer matches the CycleUni account it is linked to. The auth page
   *  asks for the account's password to relink it (withPassword), or points to the account centre. */
  readonly rebind = signal<{ token: string; email: string; withPassword: boolean } | null>(null);
  private openingTimer: ReturnType<typeof setTimeout> | null = null;
  private signingInToast = 0;
  private buttonElementId = '';
  private widthObserver: ResizeObserver | null = null;
  private observedContainer: HTMLElement | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private renderedWidth = 0;
  private wasAuthenticated = false;

  // Baked in at build time (GOOGLE_CLIENT_ID) so One Tap need not ask the
  // backend for it first; a build without it fetches it from /auth/config/.
  private googleClientId = environment.googleClientId || '';
  private isScriptLoaded = false;
  private isInitializing = false;
  private isGoogleInitialized = false;
  private loadedLang = '';
  /** The script load in flight, so overlapping callers share it. */
  private scriptLoading: { lang: string; promise: Promise<void> } | null = null;
  /** Set once the Google button is pressed; see setupGoogle(). */
  private buttonPressed = false;

  constructor() {
    effect(() => {
      // Re-initialize or re-prompt when auth state or language changes
      this.i18n.lang();
      const isAuth = this.authStore.isAuthenticated();
      // Only on signing out: this also re-runs on a language change, which
      // must not drop the state mid sign-in.
      if (this.wasAuthenticated && !isAuth) this.signingIn.set(false);
      this.wasAuthenticated = isAuth;
      // Signed in some other way: an offer to relink is no longer for anyone.
      if (isAuth) this.rebind.set(null);
      
      if (isAuth && isPlatformBrowser(this.platformId)) {
        // User just logged in (via Google or password) — mark session
        // so One Tap won't show again. Cancel any in-flight prompt.
        sessionStorage.setItem('google_one_tap_done', '1');
        if ((window as any).google?.accounts?.id) {
          (window as any).google.accounts.id.cancel();
        }
      }
      
      // One Tap waits for the first page to be up (see whenPageStable): it
      // fetches the auth config and Google's script, and a prompt a moment
      // later costs nothing. initializeGoogleAuth checks the session again.
      if (!isAuth && isPlatformBrowser(this.platformId)) {
        whenPageStable(this.appRef).then(() => this.initializeGoogleAuth());
      }
    });
  }

  private loadGoogleScript(): Promise<void> {
    const currentLang = this.i18n.lang();
    if (this.isScriptLoaded && (window as any).google && this.loadedLang === currentLang) {
      return Promise.resolve();
    }
    // Started early alongside the auth config (see initializeGoogleAuth); a
    // second call while that load runs must not tear its script out.
    if (this.scriptLoading?.lang === currentLang) {
      return this.scriptLoading.promise;
    }

    const promise = new Promise<void>((resolve, reject) => {
      const existingScript = document.getElementById('google-jssdk');
      if (existingScript) {
        existingScript.remove();
      }
      
      // We must remove google object to force a clean re-initialization if language changes
      delete (window as any).google;
      this.isGoogleInitialized = false;

      const script = document.createElement('script');
      script.id = 'google-jssdk';
      script.src = `https://accounts.google.com/gsi/client?hl=${this.i18n.lang()}`;
      script.async = true;
      script.defer = true;
      script.onload = () => {
        this.isScriptLoaded = true;
        this.loadedLang = currentLang;
        resolve();
      };
      script.onerror = (e) => reject(e);
      document.head.appendChild(script);
    });
    this.scriptLoading = { lang: currentLang, promise };
    promise.then(
      () => { if (this.scriptLoading?.promise === promise) this.scriptLoading = null; },
      () => { if (this.scriptLoading?.promise === promise) this.scriptLoading = null; }
    );
    return promise;
  }

  public initializeGoogleAuth() {
    if (!isPlatformBrowser(this.platformId) || this.isInitializing) return;
    
    // If user already completed a login this session, skip One Tap entirely
    if (sessionStorage.getItem('google_one_tap_done')) return;
    
    // If logged in, we shouldn't prompt One Tap
    if (this.authStore.isAuthenticated()) return;

    this.isInitializing = true;
    
    // Bind global handler
    (window as any).handleGoogleCredential = (response: any) => this.handleGoogleCredential(response);

    if (!this.googleClientId) {
      // Google's script does not need the client ID, so fetch both at once
      // rather than one after the other; setupGoogle picks up this load.
      this.loadGoogleScript().catch(() => {});
      this.authStore.getAuthConfig().subscribe({
        next: (config) => {
          if (config && config.google_client_id) {
            this.googleClientId = config.google_client_id;
            this.setupGoogle();
          } else {
            this.isInitializing = false;
          }
        },
        error: (err) => {
          console.error('Failed to load Google Auth config', err);
          this.isInitializing = false;
        }
      });
    } else {
      this.setupGoogle();
    }
  }

  private setupGoogle() {
    this.loadGoogleScript().then(() => {
      if ((window as any).google && this.googleClientId) {
        if (!this.isGoogleInitialized) {
          (window as any).google.accounts.id.initialize(this.initOptions());
          this.isGoogleInitialized = true;
        }
        
        // Show One Tap prompt — unless the button was pressed while the script
        // loaded. Under FedCM the browser runs one sign-in dialog at a time, and
        // a prompt arriving late cancelled the account chooser the button had
        // just opened.
        if (!this.buttonPressed) {
          (window as any).google.accounts.id.prompt();
        }
      }
      this.isInitializing = false;
    }).catch(err => {
      console.error('Failed to load Google SDK', err);
      this.isInitializing = false;
    });
  }

  // Whichever of setupGoogle / loadAndRenderButton runs first initializes
  // GIS, and GIS keeps that first configuration, so both share one set of
  // options. use_fedcm_for_prompt shows One Tap as the browser's own FedCM
  // dialog ("Sign in to … with google.com") instead of Google's iframe, which
  // keeps working once third-party cookies are gone; use_fedcm_for_button
  // does the same for the "Continue with Google" button, which opens the
  // browser's account chooser in place of Google's popup window. Browsers
  // without FedCM fall back to the iframe and the popup. Under FedCM the
  // browser owns the dialog, so cancel_on_tap_outside only affects that
  // fallback.
  private initOptions() {
    return {
      client_id: this.googleClientId,
      callback: (window as any).handleGoogleCredential,
      cancel_on_tap_outside: false,
      use_fedcm_for_prompt: true,
      use_fedcm_for_button: true
    };
  }

  public renderButton(elementId: string) {
    if (!isPlatformBrowser(this.platformId)) return;
    this.buttonElementId = elementId;
    // A re-render (language, theme) draws over the button already there; only
    // an empty container — a fresh visit to the page — needs the placeholder.
    if (!document.getElementById(elementId)?.firstChild) this.buttonReady.set(false);
    this.buttonFailed.set(false);
    
    // Bind global handler just in case
    (window as any).handleGoogleCredential = (response: any) => this.handleGoogleCredential(response);
    
    if (this.googleClientId) {
      this.loadAndRenderButton(elementId);
    } else {
      this.authStore.getAuthConfig().subscribe(config => {
        if (config?.google_client_id) {
          this.googleClientId = config.google_client_id;
          this.loadAndRenderButton(elementId);
        }
      });
    }
  }

  /**
   * Render a real Google Sign-In button for campus verification into `element`.
   * Re-initializes GIS with the campus verification callback, single-use nonce,
   * and optional hosted domain (hd) hint.
   *
   * Note: `google.accounts.id.initialize` is a page-global singleton; this method
   * points it at the campus callback, while `loadAndRenderButton` (the sign-in
   * button) re-points it at the sign-in callback on each render.
   *
   * Returns a teardown function that disconnects observers and cancels timers.
   */
  public renderCampusVerifyButton(
    element: HTMLElement | string,
    options: CampusVerifyButtonOptions
  ): () => void {
    if (!isPlatformBrowser(this.platformId)) return () => {};

    let destroyed = false;
    let observer: ResizeObserver | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let renderedWidth = 0;

    const teardown = () => {
      destroyed = true;
      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    };

    const getContainer = (): HTMLElement | null => {
      return typeof element === 'string' ? document.getElementById(element) : element;
    };

    const doRender = () => {
      if (destroyed) return;
      const container = getContainer();
      if (!container) return;

      this.loadGoogleScript().then(() => {
        if (destroyed) return;
        const google = (window as any).google;
        if (!google?.accounts?.id || !this.googleClientId) {
          options.onError?.(new Error('Google SDK unavailable'));
          return;
        }

        // initialize is a page-global singleton in GIS: re-initialize it here
        // with the campus callback, single-use nonce, and optional hd restriction.
        const initConfig: any = {
          client_id: this.googleClientId,
          callback: (response: any) => {
            if (destroyed) return;
            if (response && response.credential) {
              this.zone.run(() => options.onCredential(response.credential));
            } else {
              this.zone.run(() => options.onError?.(new Error('no_credential')));
            }
          },
          nonce: options.nonce,
          // The classic popup, not FedCM: the student is usually signed in to
          // a personal Google account and has to pick or add the school one,
          // which the popup's account chooser always offers. FedCM answers a
          // click with nothing at all when the browser has no usable Google
          // session or the user dismissed it before.
          use_fedcm_for_button: false,
        };
        if (options.hd) {
          initConfig.hd = options.hd;
        }

        google.accounts.id.initialize(initConfig);

        container.innerHTML = '';
        const langCode = this.i18n.lang() === 'en' ? 'en' : 'zh-TW';
        const btnTheme = this.isDarkTheme ? 'filled_black' : 'outline';
        const targetWidth = buttonWidthFor(container);
        renderedWidth = targetWidth;

        if (typeof ResizeObserver !== 'undefined' && !observer) {
          observer = new ResizeObserver(() => {
            if (resizeTimer) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
              resizeTimer = null;
              if (destroyed || !container.isConnected) {
                observer?.disconnect();
                observer = null;
                return;
              }
              if (!container.clientWidth || buttonWidthFor(container) === renderedWidth) return;
              doRender();
            }, 150);
          });
          observer.observe(container);
        }

        google.accounts.id.renderButton(container, {
          theme: btnTheme,
          size: 'large',
          type: 'standard',
          text: 'continue_with',
          locale: langCode,
          width: targetWidth,
          click_listener: () => {
            this.zone.run(() => options.onClick?.());
          },
        });

        options.onReady?.();
      }).catch((err) => {
        if (destroyed) return;
        console.error('Failed to load Google SDK for campus verify', err);
        options.onError?.(err);
      });
    };

    if (this.googleClientId) {
      doRender();
    } else {
      this.authStore.getAuthConfig().subscribe({
        next: (config) => {
          if (destroyed) return;
          if (config?.google_client_id) {
            this.googleClientId = config.google_client_id;
            doRender();
          } else {
            options.onError?.(new Error('Google client ID not configured'));
          }
        },
        error: (err) => {
          if (destroyed) return;
          options.onError?.(err);
        },
      });
    }

    return teardown;
  }

  private get isDarkTheme(): boolean {
    if (!isPlatformBrowser(this.platformId)) return false;
    // resolved() already collapses 'system' to the OS preference, and does so
    // as a signal — the previous inline matchMedia read here was imperative,
    // so an OS appearance change while the page was open recoloured the site
    // but left the Google button rendered in the old variant.
    return this.themeService.resolved() === 'dark';
  }

  private loadAndRenderButton(elementId: string) {
    this.loadGoogleScript().then(() => {
      if ((window as any).google && this.googleClientId) {
        // initialize is a page-global singleton in GIS: campus verification also
        // initializes it with a per-attempt nonce and campus callback. Always
        // re-initialize here with sign-in options so sign-in never inherits the
        // campus callback or nonce.
        (window as any).google.accounts.id.initialize(this.initOptions());
        this.isGoogleInitialized = true;
        const container = document.getElementById(elementId);
        if (container) {
          container.innerHTML = '';
          const langCode = this.i18n.lang() === 'en' ? 'en' : 'zh-TW';
          const btnTheme = this.isDarkTheme ? 'filled_black' : 'outline';
          
          const targetWidth = buttonWidthFor(container);
          this.renderedWidth = targetWidth;
          this.watchWidth(container, elementId);

          (window as any).google.accounts.id.renderButton(
            container,
            {
              theme: btnTheme, size: 'large', type: 'standard', text: 'continue_with', locale: langCode, width: targetWidth,
              click_listener: () => this.zone.run(() => this.onButtonPressed())
            }
          );
          this.buttonReady.set(true);
          this.buttonFailed.set(false);
        }
      }
    }).catch(err => {
      // A blocker or network that refuses accounts.google.com rejects with the
      // script's error Event; left uncaught it reached Sentry as an unhandled
      // "unknown error". The next renderButton (another visit) tries again.
      console.error('Failed to load Google SDK', err);
      this.buttonFailed.set(true);
    });
  }

  /**
   * Google draws the button at a fixed pixel width (200–400; it takes no
   * percentage), measured from the container when drawn. Redraw it when the
   * container's width changes enough to change that number: a phone rotated,
   * a window resized, the side panel opened. Debounced, and skipped while
   * the container is detached or hidden (width 0).
   */
  private watchWidth(container: HTMLElement, elementId: string) {
    if (typeof ResizeObserver === 'undefined') return;
    if (this.observedContainer === container) return;
    this.widthObserver?.disconnect();
    this.observedContainer = container;
    this.widthObserver = new ResizeObserver(() => {
      if (this.resizeTimer) clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => {
        this.resizeTimer = null;
        if (!container.isConnected) {
          this.widthObserver?.disconnect();
          this.observedContainer = null;
          return;
        }
        if (!container.clientWidth || buttonWidthFor(container) === this.renderedWidth) return;
        // Never pull the button out from under a sign-in in progress.
        if (this.opening() || this.signingIn()) return;
        this.loadAndRenderButton(elementId);
      }, 150);
    });
    this.widthObserver.observe(container);
  }

  private onButtonPressed() {
    this.buttonPressed = true;
    this.opening.set(true);
    if (this.openingTimer) clearTimeout(this.openingTimer);
    this.openingTimer = setTimeout(() => {
      this.openingTimer = null;
      this.opening.set(false);
    }, GoogleAuthService.OPENING_MS);
  }

  private clearOpening() {
    if (this.openingTimer) clearTimeout(this.openingTimer);
    this.openingTimer = null;
    this.opening.set(false);
  }

  /** GIS calls back from its own frame, outside Angular's zone. */
  private handleGoogleCredential(response: any) {
    this.zone.run(() => this.signInWithCredential(response));
  }

  private signInWithCredential(response: any) {
    if (response && response.credential) {
      this.clearOpening();
      this.signingIn.set(true);
      // The auth page shows this on its button; anywhere else One Tap was
      // the only thing on screen, and it closes as soon as an account is
      // picked, so say what is happening until the backend answers.
      if (!this.buttonElementId || !document.getElementById(this.buttonElementId)) {
        this.signingInToast = this.toast.info(this.i18n.t('auth.googleSigningIn'), 0);
      }
      const dismissToast = () => {
        if (this.signingInToast) this.toast.dismiss(this.signingInToast);
        this.signingInToast = 0;
      };
      this.authStore.loginWithGoogle(response.credential).subscribe({
        next: () => {
          dismissToast();
          // A reply without the sign-in code signs no one in, and nothing would then
          // clear the state the auth page is showing.
          if (!this.authStore.isAuthenticated()) this.signingIn.set(false);
          // Mark session so One Tap won't show again this session
          sessionStorage.setItem('google_one_tap_done', '1');
          // Cancel One Tap UI immediately
          if ((window as any).google?.accounts?.id) {
            (window as any).google.accounts.id.cancel();
          }
          // No navigation here. This used to compare against '/account',
          // which stopped matching the moment routes gained their /:region
          // prefix — so One Tap left the user sitting on the login wall.
          // AuthFormComponent now watches AuthStore instead and owns the
          // "we are signed in, leave the auth page" decision, which is the
          // only place that knows about returnUrl anyway.
        },
        error: (err) => {
          dismissToast();
          this.signingIn.set(false);
          console.error('Google login failed', err);
          // The button lives outside any one page, so a failure here used to
          // reach nobody but the console — the user pressed "continue with
          // Google" and the page simply sat there. The backend refuses a
          // Google account whose address it has not verified
          // (auth.errEmailNotVerified, 403), which is exactly the case that
          // needs explaining.
          this.toast.error(parseApiError(err, this.i18n, 'auth.errGoogleLoginFailed'));
          this.rebind.set(rebindOffer(err));
        }
      });
    }
  }

  /** Relink the Google account offered in `rebind` with the account's password; a sign-in like any other. */
  confirmRebind(password: string): Observable<any> {
    const offer = this.rebind();
    if (!offer) return EMPTY;
    return this.authStore.rebindGoogle(offer.token, password).pipe(
      tap({
        next: () => this.rebind.set(null),
        // The offer expired or was used: picking Google again makes a fresh one.
        error: (err) => {
          if (err?.error?.error?.code === 'auth.errRebindTokenInvalid') this.rebind.set(null);
        },
      }),
    );
  }
}

/** The relink offer in a Google sign-in's auth.errGoogleAccountMismatch, or null. */
function rebindOffer(err: any): { token: string; email: string; withPassword: boolean } | null {
  const body = err?.error?.error;
  if (body?.code !== 'auth.errGoogleAccountMismatch' || typeof body.rebindToken !== 'string' || !body.rebindToken) return null;
  const methods = Array.isArray(body.methods) ? body.methods : [];
  return { token: body.rebindToken, email: typeof body.email === 'string' ? body.email : '', withPassword: methods.includes('password') };
}
