import { ChangeDetectorRef, Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { FormsModule } from '@angular/forms';

import { AuthStore } from '../../core/auth.store';
import { AboutPage, aboutUrl, cycleuniAboutUrl } from '../../core/about-site';
import { I18nService, TPipe } from '../../core/i18n.service';
import { isEventPath } from '../../core/event-path';
import { RegionLinkService } from '../../core/region-link.service';
import { UiButton } from '../../shared/ui/button.component';

interface TermsDoc {
  document: string;
  version: string;
  titleKey: string;
}

const TITLES: Record<string, string> = { cycleuni: 'terms.docCycleuni', unibooks: 'terms.docUnibooks' };

/** /terms — shown after a sign-in that UniAuth answered with `terms_required`: the CycleUni account terms and
 *  UniBooks' own, at the versions now in force. Accepting posts those exact versions (an outdated one is a 409,
 *  the page then reloads the list). Someone with nothing outstanding is sent straight on. */
@Component({
  selector: 'app-terms-page',
  standalone: true,
  imports: [CommonModule, FormsModule, UiButton, TPipe],
  template: `
    <div class="terms-container">
      <div class="terms-box">
        <h2>{{ 'terms.title' | t }}</h2>
        <p>{{ 'terms.hint' | t }}</p>

        <p *ngIf="status === 'loading'">{{ 'terms.loading' | t }}</p>

        <ng-container *ngIf="status === 'ready' || status === 'saving'">
          <ul class="terms-docs">
            <li *ngFor="let d of docs">
              <strong>{{ d.titleKey | t }}</strong>
              <span class="terms-links">
                <a [href]="link(d.document, 'terms')" target="_blank" rel="noopener">{{ 'terms.readTerms' | t }}</a>
                <a [href]="link(d.document, 'privacy')" target="_blank" rel="noopener">{{ 'terms.readPrivacy' | t }}</a>
              </span>
            </li>
          </ul>

          <label class="terms-agree">
            <input type="checkbox" [(ngModel)]="agreed" [disabled]="status === 'saving'" />
            <span>{{ 'terms.agree' | t }}</span>
          </label>

          <p *ngIf="error" class="error-msg" role="alert">{{ error | t }}</p>

          <ui-button block (onClick)="accept()" [disabled]="!agreed || status === 'saving'">
            {{ (status === 'saving' ? 'terms.saving' : 'terms.accept') | t }}
          </ui-button>
        </ng-container>

        <p *ngIf="status === 'error'" class="error-msg" role="alert">{{ error | t }}</p>
        <ui-button *ngIf="status === 'error'" variant="ghost" (onClick)="load()">{{ 'terms.retry' | t }}</ui-button>
      </div>
    </div>
  `,
  styles: [
    `
      .terms-container { display: flex; justify-content: center; padding: 80px 16px; }
      .terms-box { width: 100%; max-width: 480px; display: flex; flex-direction: column; gap: 16px; }
      .terms-docs { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
      .terms-docs li { display: flex; flex-direction: column; gap: 4px; }
      .terms-links { display: flex; gap: 16px; font-size: var(--text-base); }
      .terms-agree { display: flex; gap: 8px; align-items: flex-start; }
    `
  ]
})
export class TermsPage implements OnInit {
  private auth = inject(AuthStore);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private regionLink = inject(RegionLinkService);
  private i18n = inject(I18nService);
  private cdr = inject(ChangeDetectorRef);

  docs: TermsDoc[] = [];
  agreed = false;
  error = '';
  status: 'loading' | 'ready' | 'saving' | 'error' = 'loading';

  ngOnInit(): void {
    this.load();
  }

  link(document: string, page: AboutPage): string {
    const lang = this.i18n.lang();
    return document === 'cycleuni' ? cycleuniAboutUrl(lang, page) : aboutUrl(lang, page);
  }

  load(): void {
    this.status = 'loading';
    this.error = '';
    this.auth.getTerms().subscribe({
      next: ({ documents, outdated }) => {
        if (!outdated) return this.leave();
        this.docs = documents.map(d => ({ ...d, titleKey: TITLES[d.document] ?? 'terms.docOther' }));
        this.agreed = false;
        this.status = 'ready';
        this.cdr.markForCheck();
      },
      error: () => {
        this.error = 'terms.errLoad';
        this.status = 'error';
        this.cdr.markForCheck();
      }
    });
  }

  accept(): void {
    if (!this.agreed || this.status === 'saving') return;
    this.status = 'saving';
    this.error = '';
    this.auth.acceptTerms(this.docs.map(d => ({ document: d.document, version: d.version }))).subscribe({
      next: r => {
        if (r.missing.length > 0) return this.load();
        this.leave();
      },
      error: err => {
        // 409: the text changed while the page was open. Show the new versions and ask again.
        if (err?.status === 409) {
          this.load();
          this.error = 'terms.errChanged';
        } else {
          this.error = 'terms.errSave';
          this.status = 'ready';
        }
        this.cdr.markForCheck();
      }
    });
  }

  private leave(): void {
    this.auth.termsPending.set(false);
    const returnUrl = this.route.snapshot.queryParamMap.get('returnUrl');
    if (returnUrl) {
      if (isEventPath(returnUrl)) {
        window.location.replace(returnUrl);
        return;
      }
      this.router.navigateByUrl(returnUrl, { replaceUrl: true });
      return;
    }
    this.router.navigate(this.regionLink.path(['/account']), { replaceUrl: true });
  }
}
