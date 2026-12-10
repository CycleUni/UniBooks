import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter, Router } from '@angular/router';
import { signal } from '@angular/core';

import { TermsPage } from './terms';
import { RegionService } from '../../core/region.service';

const DOCS = [
  { document: 'cycleuni', version: '2026-12-01' },
  { document: 'unibooks', version: '2026-12-01' }
];

describe('TermsPage', () => {
  let http: HttpTestingController;
  let router: Router;

  function open(query = '') {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: RegionService, useValue: { region: signal('tw'), currentRegionObj: signal(null) } }
      ]
    });
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(TermsPage);
    if (query) (fixture.componentInstance as any).route.snapshot.queryParamMap.get = (k: string) => (k === 'returnUrl' ? query : null);
    fixture.detectChanges();
    return fixture;
  }

  afterEach(() => http.verify());

  it('lists the documents, and accepting posts exactly the versions shown', () => {
    const fixture = open('/tw/sell');
    http.expectOne('/auth/terms').flush({ documents: DOCS, outdated: true });
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelectorAll('.terms-docs li').length).toBe(2);
    expect((el.querySelector('a') as HTMLAnchorElement).href).toContain('cycleuni.com/about/');

    const page = fixture.componentInstance;
    page.agreed = true;
    page.accept();
    const post = http.expectOne('/auth/terms');
    expect(post.request.body).toEqual({ documents: DOCS });
    post.flush({ code: 'auth.termsAccepted', missing: [] });
    expect(router.navigateByUrl).toHaveBeenCalledWith('/tw/sell', { replaceUrl: true });
  });

  it('does not post until the box is ticked', () => {
    const fixture = open();
    http.expectOne('/auth/terms').flush({ documents: DOCS, outdated: true });
    fixture.componentInstance.accept();
    http.expectNone('/auth/terms');
  });

  it('sends someone with nothing outstanding straight on', () => {
    open('/tw/sell');
    http.expectOne('/auth/terms').flush({ documents: DOCS, outdated: false });
    expect(router.navigateByUrl).toHaveBeenCalledWith('/tw/sell', { replaceUrl: true });
  });

  it('reloads the versions when they changed under the page (409)', () => {
    const fixture = open();
    http.expectOne('/auth/terms').flush({ documents: DOCS, outdated: true });
    const page = fixture.componentInstance;
    page.agreed = true;
    page.accept();
    http.expectOne('/auth/terms').flush({ error: { code: 'x' } }, { status: 409, statusText: 'Conflict' });
    const newer = DOCS.map(d => ({ ...d, version: '2027-01-01' }));
    http.expectOne('/auth/terms').flush({ documents: newer, outdated: true });
    expect(page.docs.map(d => d.version)).toEqual(['2027-01-01', '2027-01-01']);
    expect(page.agreed).toBe(false);
  });
});
