import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { By } from '@angular/platform-browser';

import { AuthFormComponent } from './auth-form.component';
import { AuthStore } from '../../core/auth.store';
import { GoogleAuthService } from '../../core/services/google-auth.service';
import { I18nService } from '../../core/i18n.service';
import { ThemeService } from '../../core/services/theme.service';
import { RegionService } from '../../core/region.service';
import { TurnstileService } from '../../core/services/turnstile.service';

/** The only keys the i18n double "knows". Everything else resolves to null,
 *  standing in for a backend error code no locale declares. */
const KNOWN_KEYS: Record<string, string> = {
  'auth.errInvalidCredentials': '信箱或密碼錯誤',
  'auth.errAccountNotActivated': '這個帳號尚未啟用',
  'auth.errRegistrationExpired': '啟用連結已失效，請重新註冊',
};

describe('AuthFormComponent', () => {
  let fixture: ComponentFixture<AuthFormComponent>;
  let component: AuthFormComponent;
  let mockAuth: any;
  let mockGoogle: any;
  let mockRouter: any;
  let isAuthenticated: ReturnType<typeof signal<boolean>>;
  let termsPending: ReturnType<typeof signal<boolean>>;
  let queryParams: Record<string, string>;
  let currentRegionObj: ReturnType<typeof signal<any>>;
  let mockTurnstile: any;

  const build = (mode: 'login' | 'register') => {
    fixture = TestBed.createComponent(AuthFormComponent);
    component = fixture.componentInstance;
    component.mode = mode;
    fixture.detectChanges();
    return fixture;
  };

  beforeEach(() => {
    localStorage.clear();
    delete (window as any).PublicKeyCredential;
    isAuthenticated = signal(false);
    termsPending = signal(false);
    queryParams = {};
    currentRegionObj = signal({ code: 'TW', edu_email_suffix: ['.edu.tw'] });
    mockAuth = {
      isAuthenticated,
      termsPending,
      isLoggedIn: () => isAuthenticated(),
      login: vi.fn().mockReturnValue(of({})),
      register: vi.fn().mockReturnValue(of({})),
      resendActivation: vi.fn().mockReturnValue(of({ code: 'auth.activationResent' })),
      supportsPasskeys: vi.fn().mockReturnValue(false),
      passkeyLogin: vi.fn().mockReturnValue(of({})),
      cancelPasskey: vi.fn(),
    };
    mockTurnstile = { siteKey: '', render: vi.fn().mockResolvedValue('w1'), reset: vi.fn(), remove: vi.fn() };
    mockGoogle = { renderButton: vi.fn(), buttonReady: signal(true), buttonFailed: signal(false), opening: signal(false), signingIn: signal(false) };
    mockRouter = {
      navigate: vi.fn().mockResolvedValue(true),
      navigateByUrl: vi.fn().mockResolvedValue(true),
      getCurrentNavigation: vi.fn().mockReturnValue(null),
      // RouterLink inside RegionLinkDirective only needs these to build hrefs.
      createUrlTree: vi.fn().mockReturnValue({}),
      serializeUrl: vi.fn().mockReturnValue('/'),
      events: of()
    };

    TestBed.configureTestingModule({
      imports: [AuthFormComponent],
      providers: [
        { provide: AuthStore, useValue: mockAuth },
        { provide: GoogleAuthService, useValue: mockGoogle },
        { provide: TurnstileService, useValue: mockTurnstile },
        { provide: Router, useValue: mockRouter },
        { provide: RegionService, useValue: { region: () => 'tw', currentRegionObj } },
        // tOrNull mirrors the service: null for anything this double does not
        // "translate", which is what tells a real error code from one no locale
        // declares. Returning the key here instead would hide the guard.
        {
          provide: I18nService,
          useValue: {
            t: (k: string, params?: Record<string, unknown>) => params ? `${k} ${JSON.stringify(params)}` : k,
            tOrNull: (k: unknown) => (typeof k === 'string' && k in KNOWN_KEYS ? KNOWN_KEYS[k] : null),
            lang: signal('zh-TW'),
          },
        },
        { provide: ThemeService, useValue: { resolved: signal('light'), mode: signal('system') } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap(queryParams) } }
        }
      ]
    });
  });

  it('renders the login form with the Google button container', () => {
    build('login');
    expect(fixture.nativeElement.querySelector('#google-btn')).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('auth.studentLogin');
  });

  it('renders the register form with the Google button container too', () => {
    // The backend creates the account for a new Google address, so sign-up
    // offers the same button as sign-in.
    build('register');
    expect(fixture.nativeElement.querySelector('#google-btn')).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('auth.registerTitle');
  });

  it('asks the Google SDK to render its button on both the login and register pages', async () => {
    build('login');
    await new Promise(r => setTimeout(r, 0));
    expect(mockGoogle.renderButton).toHaveBeenCalledWith('google-btn');

    mockGoogle.renderButton.mockClear();
    build('register');
    await new Promise(r => setTimeout(r, 0));
    expect(mockGoogle.renderButton).toHaveBeenCalledWith('google-btn');
  });

  // Google draws the button itself, so nothing on the page used to answer
  // a press or the wait after picking an account.
  describe('Google loading states', () => {
    const q = (sel: string) => fixture.nativeElement.querySelector(sel);

    it('holds the button\'s place until Google has drawn it', () => {
      mockGoogle.buttonReady.set(false);
      build('login');
      expect(q('.google-placeholder')).toBeTruthy();

      mockGoogle.buttonReady.set(true);
      fixture.detectChanges();
      expect(q('.google-placeholder')).toBeNull();
    });

    it('says why there is no button when Google\'s script cannot load', () => {
      mockGoogle.buttonReady.set(false);
      mockGoogle.buttonFailed.set(true);
      build('login');
      expect(q('.google-placeholder')).toBeNull();
      expect(q('.google-failed')?.textContent).toContain('auth.googleUnavailable');
    });

    it('shows a spinner, letting clicks through, while the account chooser opens', () => {
      build('login');
      expect(q('.google-veil')).toBeNull();

      mockGoogle.opening.set(true);
      fixture.detectChanges();
      expect(q('.google-veil .spinner')).toBeTruthy();
      expect(q('.google-veil').classList).not.toContain('blocking');
    });

    it('says it is signing in, and blocks a second press, while the backend answers', () => {
      build('register');
      mockGoogle.signingIn.set(true);
      fixture.detectChanges();
      expect(q('.google-veil').classList).toContain('blocking');
      expect(q('.google-veil').textContent).toContain('auth.googleSigningIn');
      expect(q('.google-wrap').getAttribute('aria-busy')).toBe('true');
    });
  });

  describe('field semantics', () => {
    const field = (id: string): HTMLInputElement => fixture.nativeElement.querySelector(`input#${id}`);

    it('ties each login label to its field and marks the fields for password managers', () => {
      build('login');
      const email = field('login-email');
      const password = field('login-password');
      expect(email.labels?.[0].textContent).toContain('auth.emailLabel');
      expect(email.type).toBe('email');
      expect(email.getAttribute('autocomplete')).toBe('username webauthn');
      expect(password.labels?.[0].textContent).toContain('auth.passwordLabel');
      expect(password.type).toBe('password');
      expect(password.getAttribute('autocomplete')).toBe('current-password');
    });

    it('ties each register label to its field with sign-up autocomplete tokens', () => {
      build('register');
      const expected: Record<string, [string, string]> = {
        'register-last-name': ['auth.lastNameLabel', 'family-name'],
        'register-first-name': ['auth.firstNameLabel', 'given-name'],
        'register-email': ['auth.registerEmailLabel', 'email'],
        'register-password': ['auth.setPasswordLabel', 'new-password'],
        'register-confirm-password': ['auth.confirmPasswordLabel', 'new-password'],
      };
      for (const [id, [label, autocomplete]] of Object.entries(expected)) {
        expect(field(id).labels?.[0].textContent, id).toContain(label);
        expect(field(id).getAttribute('autocomplete'), id).toBe(autocomplete);
      }
      expect(field('register-email').type).toBe('email');
    });
  });

  describe('form message', () => {
    const message = (): HTMLElement | null => fixture.nativeElement.querySelector('#auth-msg');
    const submitButton = (): HTMLElement => fixture.nativeElement.querySelector('ui-button');
    // Through the button's output rather than calling onLogin() directly: the
    // component is OnPush by default, and it is the template event that marks
    // the view for re-render, exactly as a real click does.
    const submit = () => {
      fixture.debugElement.query(By.css('ui-button')).triggerEventHandler('onClick');
      fixture.detectChanges();
    };

    it('shows an empty-login error right above the submit button and before the Google button', () => {
      build('login');
      submit();

      const msg = message()!;
      expect(msg.textContent).toContain('auth.errFillEmailPassword');
      expect(msg.getAttribute('role')).toBe('alert');
      expect(msg.nextElementSibling).toBe(submitButton());
      const google = fixture.nativeElement.querySelector('#google-btn');
      expect(msg.compareDocumentPosition(google) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('points the fields at the message only while one is showing', () => {
      build('login');
      const email = () => fixture.nativeElement.querySelector('input#login-email') as HTMLInputElement;
      expect(email().hasAttribute('aria-describedby')).toBe(false);

      submit();
      expect(email().getAttribute('aria-describedby')).toBe('auth-msg');
      expect(fixture.nativeElement.querySelector('input#login-password').getAttribute('aria-describedby')).toBe('auth-msg');
    });

    it('does the same on register, keeping the email field\'s own hint', () => {
      build('register');
      const email = () => fixture.nativeElement.querySelector('input#register-email') as HTMLInputElement;
      expect(email().getAttribute('aria-describedby')).toBe('register-email-hint');

      submit();
      expect(message()!.textContent).toContain('auth.errFillAll');
      expect(message()!.nextElementSibling).toBe(submitButton());
      expect(email().getAttribute('aria-describedby')).toBe('register-email-hint auth-msg');
      expect(fixture.nativeElement.querySelector('input#register-last-name').getAttribute('aria-describedby'))
        .toBe('register-name-hint auth-msg');
    });

    it('announces the post-sign-up notice politely rather than as an alert', () => {
      mockRouter.getCurrentNavigation.mockReturnValue({
        extras: { state: { registeredEmail: 'new@example.com', registeredNotice: 'auth.registerSuccess' } }
      });
      build('login');
      expect(message()!.getAttribute('role')).toBe('status');
    });
  });

  describe('campus email hint', () => {
    const hint = () => fixture.nativeElement.querySelector('#register-email-hint') as HTMLElement;

    it('names the region\'s campus suffixes', () => {
      currentRegionObj.set({ code: 'HK', edu_email_suffix: ['.edu.hk', '.hk'] });
      build('register');
      expect(hint().textContent).toContain('auth.campusEmailHint');
      expect(hint().textContent).toContain('(.edu.hk, .hk)');
    });

    it('falls back to the generic sentence when the region has no suffix list yet', () => {
      currentRegionObj.set(null);
      build('register');
      expect(hint().textContent).toContain('"suffixesText":""');
    });
  });

  it('leaves for /account once signed in, replacing the auth page in history', () => {
    build('login');
    component.email = 'me@example.com';
    component.password = 'secret';
    component.onLogin();
    isAuthenticated.set(true);
    fixture.detectChanges();

    expect(mockRouter.navigate).toHaveBeenCalledWith(['/', 'tw', 'account'], { replaceUrl: true });
  });

  it('returns to returnUrl after signing in', () => {
    TestBed.overrideProvider(ActivatedRoute, {
      useValue: { snapshot: { queryParamMap: convertToParamMap({ returnUrl: '/tw/listing/42' }) } }
    });
    build('login');
    expect(component.returnUrl).toBe('/tw/listing/42');

    component.email = 'me@example.com';
    component.password = 'secret';
    component.onLogin();
    isAuthenticated.set(true);
    fixture.detectChanges();

    expect(mockRouter.navigateByUrl).toHaveBeenCalledWith('/tw/listing/42', { replaceUrl: true });
  });

  it('goes to /terms first when the sign-in left terms to accept, keeping returnUrl', () => {
    TestBed.overrideProvider(ActivatedRoute, {
      useValue: { snapshot: { queryParamMap: convertToParamMap({ returnUrl: '/tw/listing/42' }) } }
    });
    build('login');
    termsPending.set(true);
    isAuthenticated.set(true);
    fixture.detectChanges();

    expect(mockRouter.navigateByUrl).not.toHaveBeenCalled();
    expect(mockRouter.navigate).toHaveBeenCalledWith(expect.arrayContaining(['terms']), {
      replaceUrl: true,
      queryParams: { returnUrl: '/tw/listing/42' }
    });
  });

  it('keeps a failed login on the page and shows the error', () => {
    mockAuth.login.mockReturnValue(throwError(() => ({ error: { error: { code: 'auth.errInvalidCredentials' } } })));
    build('login');
    component.email = 'me@example.com';
    component.password = 'wrong';
    component.onLogin();

    expect(mockRouter.navigate).not.toHaveBeenCalled();
    expect(component.authIsError).toBe(true);
    expect(component.authMessage).toBe('信箱或密碼錯誤');
  });

  it('does not show a message from the error body', () => {
    mockAuth.login.mockReturnValue(throwError(() => ({ error: { error: { message: 'Internal Server Error' } } })));
    build('login');
    component.email = 'me@example.com';
    component.password = 'wrong';
    component.onLogin();

    expect(component.authMessage).toBe('auth.errLoginFailed');
  });

  it('falls back rather than showing a backend code no locale declares', () => {
    // This used to assert the opposite — that the raw code reached the screen —
    // and the code it used, auth.errBadCredentials, is declared in no locale.
    // The test was holding the defect in place.
    mockAuth.login.mockReturnValue(throwError(() => ({ error: { error: { code: 'auth.errSomethingNewFromTheBackend' } } })));
    build('login');
    component.email = 'me@example.com';
    component.password = 'wrong';
    component.onLogin();

    expect(component.authIsError).toBe(true);
    expect(component.authMessage).toBe('auth.errLoginFailed');
    expect(component.authMessage).not.toContain('SomethingNew');
  });

  it('does not submit a login with empty fields', () => {
    build('login');
    component.onLogin();
    expect(mockAuth.login).not.toHaveBeenCalled();
    expect(component.authMessage).toBe('auth.errFillEmailPassword');
  });

  it('sends a successful sign-up to /login with the address prefilled, not straight in', () => {
    build('register');
    component.registerEmail = 'new@example.com';
    component.registerPassword = 'secret123';
    component.registerConfirmPassword = 'secret123';
    component.registerFirstName = 'A';
    component.registerLastName = 'B';
    component.onRegister();

    expect(mockAuth.register).toHaveBeenCalled();
    expect(mockRouter.navigate).toHaveBeenCalledWith(
      ['/', 'tw', 'login'],
      expect.objectContaining({
        state: { registeredEmail: 'new@example.com', registeredNotice: 'auth.registerSuccess' }
      })
    );
  });

  it('refuses a sign-up whose two passwords differ', () => {
    build('register');
    component.registerEmail = 'new@example.com';
    component.registerPassword = 'secret123';
    component.registerConfirmPassword = 'secret124';
    component.registerFirstName = 'A';
    component.registerLastName = 'B';
    component.onRegister();

    expect(mockAuth.register).not.toHaveBeenCalled();
    expect(component.authMessage).toBe('auth.errPasswordMismatch');
  });

  it('picks up the prefill and notice handed over by /register', () => {
    mockRouter.getCurrentNavigation.mockReturnValue({
      extras: { state: { registeredEmail: 'new@example.com', registeredNotice: 'auth.registerSuccess' } }
    });
    build('login');

    expect(component.email).toBe('new@example.com');
    expect(component.authMessage).toBe('auth.registerSuccess');
    expect(component.authIsError).toBe(false);
  });

  it('ignores that handoff on the register page itself', () => {
    mockRouter.getCurrentNavigation.mockReturnValue({
      extras: { state: { registeredEmail: 'new@example.com', registeredNotice: 'auth.registerSuccess' } }
    });
    build('register');

    expect(component.email).toBe('');
    expect(component.authMessage).toBe('');
  });

  describe('activation not completed', () => {
    const failLogin = (code: string) => {
      mockAuth.login.mockReturnValue(throwError(() => ({ error: { error: { code } } })));
      build('login');
      component.email = 'pending@example.com';
      component.password = 'Secret-pass-1';
      component.onLogin();
      fixture.detectChanges();
    };
    const buttons = () => fixture.debugElement.queryAll(By.css('.msg-action ui-button')).map(b => b.nativeElement.textContent.trim());

    afterEach(() => vi.useRealTimers());

    it('offers a resend on "not activated yet", not on other failures', () => {
      failLogin('auth.errAccountNotActivated');
      expect(buttons()).toEqual(['auth.resendActivation']);

      failLogin('auth.errInvalidCredentials');
      expect(buttons()).toEqual([]);
    });

    it('resends with the typed address and password, then counts down before the next one', () => {
      vi.useFakeTimers();
      failLogin('auth.errAccountNotActivated');
      component.onResendActivation();
      fixture.detectChanges();

      expect(mockAuth.resendActivation).toHaveBeenCalledWith('pending@example.com', 'Secret-pass-1');
      expect(component.authIsError).toBe(false);
      expect(component.authMessage).toBe('auth.activationResent');
      expect(component.resendCooldownSeconds).toBe(180);
      expect(buttons()[0]).toContain('acct.resendIn');

      component.onResendActivation();
      expect(mockAuth.resendActivation).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(180_000);
      expect(component.resendCooldownSeconds).toBe(0);
    });

    it('shows the server error when a resend is refused', () => {
      mockAuth.resendActivation.mockReturnValue(throwError(() => ({ error: { error: { code: 'auth.errRegistrationExpired' } } })));
      failLogin('auth.errAccountNotActivated');
      component.onResendActivation();
      fixture.detectChanges();

      expect(component.authIsError).toBe(true);
      expect(component.authMessage).toBe('啟用連結已失效，請重新註冊');
      expect(buttons()).toEqual(['auth.registerAgain']);
    });

    it('sends a lapsed registration to /register with the address carried over', () => {
      failLogin('auth.errRegistrationExpired');
      expect(buttons()).toEqual(['auth.registerAgain']);
      component.onRegisterAgain();

      const [, extras] = mockRouter.navigate.mock.calls.at(-1);
      expect(extras.state).toEqual({ registerAgainEmail: 'pending@example.com' });
    });

    it('prefills the register form from that handoff', () => {
      mockRouter.getCurrentNavigation.mockReturnValue({ extras: { state: { registerAgainEmail: 'pending@example.com' } } });
      build('register');
      expect(component.registerEmail).toBe('pending@example.com');
    });
  });

  it('asks for a Turnstile challenge when sign-in requires one, then signs in with its token', async () => {
    const challenge = { status: 403, error: { error: { code: 'auth.errChallengeRequired', site_key: 'site-key-1' } } };
    mockAuth.login = vi.fn().mockReturnValueOnce(throwError(() => challenge)).mockReturnValue(of({}));
    build('login');
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    await fixture.whenStable();
    expect(component.challengeRequired).toBe(true);
    expect(mockTurnstile.render).toHaveBeenCalledOnce();
    expect(mockTurnstile.render.mock.calls[0][1].siteKey).toBe('site-key-1');

    // Submitting again before solving it sends nothing.
    component.onLogin();
    expect(mockAuth.login).toHaveBeenCalledTimes(1);

    const { onToken } = mockTurnstile.render.mock.calls[0][1];
    onToken('tok-1');
    expect(mockAuth.login).toHaveBeenLastCalledWith('a@example.com', 'pw', 'tok-1');
    expect(mockAuth.login).toHaveBeenCalledTimes(2);

    // A token the widget hands out by itself later does not sign in again.
    onToken('tok-2');
    expect(mockAuth.login).toHaveBeenCalledTimes(2);
  });

  it('shows the challenge as soon as the register page opens and registers with its token without a retry', async () => {
    mockTurnstile.siteKey = 'build-site-key';
    build('register');
    await fixture.whenStable();
    expect(component.challengeRequired).toBe(true);
    expect(mockTurnstile.render).toHaveBeenCalledOnce();
    expect(mockTurnstile.render.mock.calls[0][1].siteKey).toBe('build-site-key');

    mockTurnstile.render.mock.calls[0][1].onToken('tok-1'); // solved while the form is filled in
    component.registerEmail = 'new@example.com';
    component.registerPassword = 'Str0ng-passphrase-9';
    component.registerConfirmPassword = 'Str0ng-passphrase-9';
    component.registerFirstName = 'A';
    component.registerLastName = 'B';
    component.onRegister();
    expect(mockAuth.register).toHaveBeenCalledTimes(1);
    expect(mockAuth.register).toHaveBeenLastCalledWith('new@example.com', 'Str0ng-passphrase-9', 'A', 'B', 'tok-1');
  });

  it('shows the challenge as soon as the login page opens and signs in with its token without a retry', async () => {
    mockTurnstile.siteKey = 'build-site-key';
    build('login');
    await fixture.whenStable();
    expect(component.challengeRequired).toBe(true);
    expect(mockTurnstile.render).toHaveBeenCalledOnce();

    mockTurnstile.render.mock.calls[0][1].onToken('tok-1');
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    expect(mockAuth.login).toHaveBeenCalledTimes(1);
    expect(mockAuth.login).toHaveBeenLastCalledWith('a@example.com', 'pw', 'tok-1');
  });

  it('leaves the solved challenge alone while a sign-in with its token goes through', async () => {
    mockTurnstile.siteKey = 'build-site-key';
    const pending = new Subject<any>();
    mockAuth.login = vi.fn().mockReturnValue(pending);
    build('login');
    await fixture.whenStable();
    mockTurnstile.render.mock.calls[0][1].onToken('tok-1');
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    // In flight, and after success: no rerun of the challenge on screen.
    expect(mockTurnstile.reset).not.toHaveBeenCalled();
    pending.next({});
    pending.complete();
    expect(mockTurnstile.reset).not.toHaveBeenCalled();
  });

  it('asks the widget for a new token once a sign-in with the old one fails', async () => {
    mockTurnstile.siteKey = 'build-site-key';
    mockAuth.login = vi.fn().mockReturnValue(throwError(() => ({ status: 401, error: { error: { code: 'auth.errInvalidCredentials' } } })));
    build('login');
    await fixture.whenStable();
    mockTurnstile.render.mock.calls[0][1].onToken('tok-1');
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    expect(mockTurnstile.reset).toHaveBeenCalledWith('w1');
  });

  it('says the check needs them only once they submitted and it asks for them, not when the page opens', async () => {
    mockTurnstile.siteKey = 'build-site-key';
    build('login');
    await fixture.whenStable();
    const box = fixture.nativeElement.querySelector('.challenge-box');
    expect(fixture.nativeElement.querySelector('.inline-msg')).toBeNull();
    expect(box.classList.contains('interactive')).toBe(false);

    // The check asks for the visitor on load: the box shows, the form says nothing yet.
    const { onInteractive } = mockTurnstile.render.mock.calls[0][1];
    onInteractive(true);
    fixture.detectChanges();
    expect(box.classList.contains('interactive')).toBe(true);
    expect(fixture.nativeElement.querySelector('.inline-msg')).toBeNull();

    // They submit before solving it: now the message slot says why they wait, as an alert.
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    fixture.detectChanges();
    const msg = fixture.nativeElement.querySelector('.inline-msg');
    expect(msg.textContent).toContain('auth.challengePrompt');
    expect(msg.classList.contains('error')).toBe(true);

    // Solved: it signs in and the message goes.
    mockTurnstile.render.mock.calls[0][1].onToken('tok-1');
    onInteractive(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.inline-msg')).toBeNull();
  });

  it('when the check cannot load, says nothing on opening the page but does not leave a submit waiting for good', async () => {
    mockTurnstile.siteKey = 'build-site-key';
    mockTurnstile.render = vi.fn().mockRejectedValue(new Error('Turnstile did not load'));
    build('login');
    await fixture.whenStable();
    expect(component.authMessage).toBe('');

    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    await fixture.whenStable();
    // It tried to load again, and told them why nothing happens instead of "verifying" for good.
    expect(mockTurnstile.render).toHaveBeenCalledTimes(2);
    expect(component.awaitingChallenge).toBe(false);
    expect(component.authMessage).toContain('auth.errChallengeUnavailable');
    expect(mockAuth.login).not.toHaveBeenCalled();
  });

  it('signs in once the check loads on that second try', async () => {
    mockTurnstile.siteKey = 'build-site-key';
    mockTurnstile.render = vi.fn().mockRejectedValueOnce(new Error('Turnstile did not load')).mockResolvedValue('w1');
    build('login');
    await fixture.whenStable();

    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    await fixture.whenStable();
    expect(component.awaitingChallenge).toBe(true);
    mockTurnstile.render.mock.calls[1][1].onToken('tok-1');
    expect(mockAuth.login).toHaveBeenCalledWith('a@example.com', 'pw', 'tok-1');
  });

  it('shows no challenge when the build has no site key', async () => {
    build('login');
    await fixture.whenStable();
    expect(component.challengeRequired).toBe(false);
    expect(mockTurnstile.render).not.toHaveBeenCalled();
  });

  it('asks for a Turnstile challenge when registering, then registers once with its token', async () => {
    const challenge = { status: 403, error: { error: { code: 'auth.errChallengeRequired', site_key: 'site-key-2' } } };
    mockAuth.register = vi.fn().mockReturnValueOnce(throwError(() => challenge)).mockReturnValue(of({}));
    build('register');
    component.registerEmail = 'new@example.com';
    component.registerPassword = 'Str0ng-passphrase-9';
    component.registerConfirmPassword = 'Str0ng-passphrase-9';
    component.registerFirstName = 'A';
    component.registerLastName = 'B';
    component.onRegister();
    await fixture.whenStable();
    expect(component.challengeRequired).toBe(true);
    expect(mockTurnstile.render.mock.calls[0][1].siteKey).toBe('site-key-2');

    // Submitting again before solving it sends nothing.
    component.onRegister();
    expect(mockAuth.register).toHaveBeenCalledTimes(1);

    const { onToken } = mockTurnstile.render.mock.calls[0][1];
    onToken('tok-1');
    expect(mockAuth.register).toHaveBeenLastCalledWith('new@example.com', 'Str0ng-passphrase-9', 'A', 'B', 'tok-1');
    expect(mockAuth.register).toHaveBeenCalledTimes(2);

    // A token the widget hands out by itself later does not register again.
    onToken('tok-2');
    expect(mockAuth.register).toHaveBeenCalledTimes(2);
  });

  it('readies a fresh token after each attempt, so the next submit is not stuck', async () => {
    const challenge = { status: 403, error: { error: { code: 'auth.errChallengeRequired', site_key: 'k' } } };
    const wrong = { status: 401, error: { error: { code: 'auth.errInvalidCredentials' } } };
    mockAuth.login = vi
      .fn()
      .mockReturnValueOnce(throwError(() => challenge))
      .mockReturnValueOnce(throwError(() => wrong))
      .mockReturnValue(of({}));
    build('login');
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    await fixture.whenStable();
    const { onToken } = mockTurnstile.render.mock.calls[0][1];

    onToken('tok-1'); // solved: resubmitted once, with the token (wrong password)
    expect(mockAuth.login).toHaveBeenCalledTimes(2);
    expect(mockTurnstile.reset).toHaveBeenCalledWith('w1'); // the used token is replaced

    onToken('tok-2'); // the fresh token is kept, not sent by itself
    expect(mockAuth.login).toHaveBeenCalledTimes(2);

    component.password = 'right';
    component.onLogin(); // the next submit goes straight out with it
    expect(mockAuth.login).toHaveBeenLastCalledWith('a@example.com', 'right', 'tok-2');
  });

  it('waits for the token when submitted before the fresh one is ready, then sends once', async () => {
    const challenge = { status: 403, error: { error: { code: 'auth.errChallengeRequired', site_key: 'k' } } };
    const wrong = { status: 401, error: { error: { code: 'auth.errInvalidCredentials' } } };
    mockAuth.login = vi
      .fn()
      .mockReturnValueOnce(throwError(() => challenge))
      .mockReturnValueOnce(throwError(() => wrong))
      .mockReturnValue(of({}));
    build('login');
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    await fixture.whenStable();
    const { onToken } = mockTurnstile.render.mock.calls[0][1];
    onToken('tok-1');

    component.onLogin(); // no token yet: nothing sent, waiting
    component.onLogin(); // repeated clicks / Enter while waiting change nothing
    component.onLogin();
    expect(component.awaitingChallenge).toBe(true);
    expect(mockAuth.login).toHaveBeenCalledTimes(2);
    onToken('tok-2');
    expect(component.awaitingChallenge).toBe(false);
    expect(mockAuth.login).toHaveBeenCalledTimes(3);
    expect(mockAuth.login).toHaveBeenLastCalledWith('a@example.com', 'pw', 'tok-2');
  });

  it('sends one request at a time, even when Enter is pressed again while it is in flight', () => {
    const pending = new Subject<unknown>();
    mockAuth.login = vi.fn().mockReturnValue(pending);
    build('login');
    component.email = 'a@example.com';
    component.password = 'pw';
    component.onLogin();
    component.onLogin();
    component.onLogin();
    expect(mockAuth.login).toHaveBeenCalledTimes(1);
  });

  describe('Passkey sign-in', () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    afterEach(() => {
      localStorage.clear();
      delete (window as any).PublicKeyCredential;
    });

    describe('Conditional UI', () => {
      it('starts conditional authentication flow only when isConditionalMediationAvailable is true', async () => {
        (window as any).PublicKeyCredential = {
          isConditionalMediationAvailable: vi.fn().mockResolvedValue(true),
        };
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(of({ code: 'auth.loginSuccess' }));
        build('login');

        await settle();

        expect((window as any).PublicKeyCredential.isConditionalMediationAvailable).toHaveBeenCalled();
        expect(mockAuth.passkeyLogin).toHaveBeenCalledWith({ useBrowserAutofill: true });
      });

      it('does not start conditional flow when the passkeys are UniAuth\'s and the browser lacks Related Origins', async () => {
        (window as any).PublicKeyCredential = {
          isConditionalMediationAvailable: vi.fn().mockResolvedValue(true),
        };
        mockAuth.passkeyAccess = vi
          .fn()
          .mockResolvedValue({ state: 'hosted', provider: 'uniauth', manageUrl: 'https://cycleuni.com/account' });
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(of({}));
        build('login');

        await settle();

        expect(mockAuth.passkeyAccess).toHaveBeenCalled();
        expect(mockAuth.passkeyLogin).not.toHaveBeenCalled();
      });

      it('starts the conditional flow when UniAuth\'s passkeys are usable here', async () => {
        (window as any).PublicKeyCredential = {
          isConditionalMediationAvailable: vi.fn().mockResolvedValue(true),
        };
        mockAuth.passkeyAccess = vi
          .fn()
          .mockResolvedValue({ state: 'usable', provider: 'uniauth', manageUrl: 'https://cycleuni.com/account' });
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(of({ code: 'auth.loginSuccess' }));
        build('login');

        await settle();

        expect(mockAuth.passkeyLogin).toHaveBeenCalledWith({ useBrowserAutofill: true });
      });

      it('does not start conditional flow when isConditionalMediationAvailable is false', async () => {
        (window as any).PublicKeyCredential = {
          isConditionalMediationAvailable: vi.fn().mockResolvedValue(false),
        };
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(of({}));
        build('login');

        await settle();

        expect((window as any).PublicKeyCredential.isConditionalMediationAvailable).toHaveBeenCalled();
        expect(mockAuth.passkeyLogin).not.toHaveBeenCalled();
      });

      it('does not start conditional flow when PublicKeyCredential is not available', async () => {
        delete (window as any).PublicKeyCredential;
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(of({}));
        build('login');

        await settle();

        expect(mockAuth.passkeyLogin).not.toHaveBeenCalled();
      });

      it('does not start conditional flow on register mode', async () => {
        (window as any).PublicKeyCredential = {
          isConditionalMediationAvailable: vi.fn().mockResolvedValue(true),
        };
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(of({}));
        build('register');

        await settle();

        expect(mockAuth.passkeyLogin).not.toHaveBeenCalled();
      });

      it('aborts conditional flow when component is destroyed', async () => {
        (window as any).PublicKeyCredential = {
          isConditionalMediationAvailable: vi.fn().mockResolvedValue(true),
        };
        mockAuth.cancelPasskey = vi.fn();
        const pending = new Subject<any>();
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(pending);
        build('login');

        await settle();
        expect(mockAuth.passkeyLogin).toHaveBeenCalledWith({ useBrowserAutofill: true });

        fixture.destroy();
        expect(mockAuth.cancelPasskey).toHaveBeenCalled();
      });

      it('aborts conditional flow when switching to register mode', async () => {
        (window as any).PublicKeyCredential = {
          isConditionalMediationAvailable: vi.fn().mockResolvedValue(true),
        };
        mockAuth.cancelPasskey = vi.fn();
        const pending = new Subject<any>();
        mockAuth.passkeyLogin = vi.fn().mockReturnValue(pending);
        build('login');

        await settle();
        expect(mockAuth.passkeyLogin).toHaveBeenCalledWith({ useBrowserAutofill: true });

        component.mode = 'register';
        fixture.detectChanges();
        expect(mockAuth.cancelPasskey).toHaveBeenCalled();
      });
    });
  });

  describe('UniAuth restriction and the CycleUni page', () => {
    const q = (sel: string) => fixture.nativeElement.querySelector(sel);
    const restricted = { error: { error: { code: 'auth.errAccountRestricted', restriction: { kind: 'ban', reasonCode: 'spam', publicNote: 'Selling spam.', expiresAt: null, appealUrl: 'https://cycleuni.com/appeal' } } } };

    it('shows the restriction lines and the appeal link when sign-in is refused', () => {
      mockAuth.login = vi.fn().mockReturnValue(throwError(() => restricted));
      build('login');
      component.email = 'a@b.c';
      component.password = 'pw';
      component.onLogin();
      fixture.detectChanges();
      const notice = q('.restriction-notice');
      expect(notice.textContent).toContain('auth.restriction.kind.ban');
      expect(notice.textContent).toContain('auth.restriction.reason.other');
      expect(notice.querySelector('a').getAttribute('href')).toBe('https://cycleuni.com/appeal');
    });

    it('shows the notice for a session the server just ended (the store holds it), and clears it on a good sign-in', () => {
      mockAuth.restriction = signal({ kind: 'suspension', reasonCode: 'tos', publicNote: null, expiresAt: null, appealUrl: null });
      build('login');
      expect(q('.restriction-notice').textContent).toContain('auth.restriction.kind.suspension');
      component.email = 'a@b.c';
      component.password = 'pw';
      component.onLogin();
      expect(mockAuth.restriction()).toBeNull();
    });

    it('reads ?sso_error= and shows its text', () => {
      queryParams['sso_error'] = 'denied';
      mockAuth.restriction = signal(null);
      TestBed.overrideProvider(I18nService, {
        useValue: { t: (k: string) => k, tOrNull: (k: string) => (k === 'auth.ssoError.denied' ? 'cancelled text' : null), lang: signal('en') },
      });
      build('login');
      expect(q('#auth-msg').textContent).toContain('cancelled text');
    });

    it('offers "Sign in with CycleUni" after auth.errSecondFactorRequired, with the passkey requirement and next', () => {
      queryParams['returnUrl'] = '/tw/sell';
      mockAuth.login = vi.fn().mockReturnValue(throwError(() => ({ error: { error: { code: 'auth.errSecondFactorRequired' } } })));
      build('login');
      expect(q('.cycleuni-signin')).toBeNull();
      component.email = 'a@b.c';
      component.password = 'pw';
      component.onLogin();
      fixture.detectChanges();
      const href = q('.cycleuni-signin').getAttribute('href');
      expect(href).toBe('/api/v1/auth/uniauth/start?next=%2Ftw%2Fsell&require=passkey');
    });
  });
});
