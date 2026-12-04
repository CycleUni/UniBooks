import { ChangeDetectorRef, Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { I18nService, TPipe } from '../../core/i18n.service';
import { RegionLinkDirective } from '../../core/region-link.directive';
import { DriveService, type ClaimStatus, type DriveClaim, type MyClaim } from '../../core/services/drive.service';
import { UiBookTile } from '../../shared/ui/book-tile.component';
import { UiButton } from '../../shared/ui/button.component';
import { UiDriveClaimDialog } from '../../shared/ui/drive-claim-dialog.component';
import { claimDeadline } from '../../shared/ui/drive-pin.component';
import { UiEmpty } from '../../shared/ui/empty.component';
import { UiErrorState } from '../../shared/ui/error-state.component';
import { UiSkeleton } from '../../shared/ui/skeleton.component';

const STATUS_KEYS: Record<ClaimStatus, string> = {
  registered: 'drive.statusRegistered',
  won: 'drive.statusWon',
  waitlisted: 'drive.statusWaitlisted',
  not_won: 'drive.statusNotWon',
  picked_up: 'drive.statusPickedUp',
  forfeited: 'drive.statusForfeited',
  cancelled: 'drive.claimCancelled',
};

/**
 * 領書登記: the free books this account registered for with student
 * organizations' book drives, where each stands, and, while a drive still
 * takes registrations, changing or cancelling one. Drawn as 我的求書 is
 * (subscriptions.ts): a grid of book tiles with the state under each.
 */
@Component({
  selector: 'app-account-claims',
  standalone: true,
  imports: [CommonModule, TPipe, RegionLinkDirective, UiBookTile, UiButton, UiDriveClaimDialog, UiEmpty, UiErrorState, UiSkeleton],
  template: `
    <div class="section-head-row">
      <h2 class="section-heading">{{ 'acct.tabClaims' | t }}</h2>
    </div>

    <ui-skeleton *ngIf="loading" variant="discover-grid" [count]="4"></ui-skeleton>
    <ui-error-state *ngIf="!loading && failed" [message]="'common.error' | t" (retry)="load()"></ui-error-state>
    <ui-empty *ngIf="!loading && !failed && !claims.length" [message]="'drive.myClaimsEmpty' | t"></ui-empty>

    <section class="claim-group" *ngFor="let g of groups; trackBy: trackGroup">
      <h3 class="claim-group-head">
        <span class="claim-group-school" *ngIf="g.drive.organization.school">{{ g.drive.organization.school.name }}</span>
        <a regionLink="/drive" [queryParams]="{ id: g.drive.id }">{{
          g.drive.organization.school ? g.drive.organization.name : g.drive.organization.display_name
        }}</a>
        <span class="claim-group-title" *ngIf="g.showTitle && g.drive.title">{{ g.drive.title }}</span>
      </h3>
      <div class="discover-grid">
      <ui-book-tile
        *ngFor="let c of g.claims; trackBy: trackClaim"
        mode="plain"
        [title]="c.book.title"
        [author]="c.book.authors"
        [coverUrl]="c.book.cover_url"
        [link]="['/book']"
        [linkParams]="{ id: c.book.id }"
      >
        <div tile-actions class="tile-actions-inner">
          <span class="claim-status" [class.live]="isLive(c)">{{ statusKey(c) | t }}</span>
          <span class="claim-status" *ngIf="isLive(c)">{{ 'drive.closesAt' | t: { time: deadline(c) } }}</span>
          <ui-button *ngIf="isLive(c)" variant="ghost" (onClick)="editing = c">{{ 'drive.editClaim' | t }}</ui-button>
        </div>
      </ui-book-tile>
      </div>
    </section>

    <ui-drive-claim-dialog
      *ngIf="editing"
      [drive]="editing.drive"
      [bookId]="editing.book.id"
      [bookTitle]="editing.book.title"
      [claim]="editing"
      (saved)="onSaved($event)"
      (close)="editing = null"
    ></ui-drive-claim-dialog>
  `,
  styles: [`
    /* subscriptions.ts's tile actions and status line. */
    .tile-actions-inner { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; margin-top: 8px; }
    .claim-group { margin-bottom: var(--space-7); }
    .claim-group-head { margin: 0 0 var(--space-4); font-size: var(--text-md); font-weight: 700; display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); }
    .claim-group-head a { color: var(--ink); text-decoration: none; }
    .claim-group-head a:hover { color: var(--accent); }
    .claim-group-school { color: var(--muted); font-size: var(--text-base); font-weight: 500; }
    .claim-group-title { color: var(--muted); font-size: var(--text-base); font-weight: 500; }
    .claim-status { font-size: var(--text-sm); color: var(--muted); }
    .claim-status.live { color: var(--success); font-weight: 500; }
  `],
})
export class ClaimsComponent implements OnInit {
  private drives = inject(DriveService);
  private i18n = inject(I18nService);
  private cdr = inject(ChangeDetectorRef);

  claims: MyClaim[] = [];
  loading = true;
  failed = false;
  editing: MyClaim | null = null;

  /**
   * The registrations by drive: one heading per drive, drives in a fixed order
   * (organization name, then title), so several departments of a school each
   * read as their own group. A drive's own title shows when its organization
   * has more than one drive here.
   */
  get groups(): { drive: MyClaim['drive']; claims: MyClaim[]; showTitle: boolean }[] {
    const byDrive = new Map<string, { drive: MyClaim['drive']; claims: MyClaim[]; showTitle: boolean }>();
    for (const c of this.claims) {
      const g = byDrive.get(c.drive.id) ?? { drive: c.drive, claims: [], showTitle: false };
      g.claims.push(c);
      byDrive.set(c.drive.id, g);
    }
    const list = [...byDrive.values()];
    for (const g of list) g.showTitle = list.some((o) => o !== g && o.drive.organization.id === g.drive.organization.id);
    const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return list.sort(
      (a, b) =>
        text(a.drive.organization.school?.name ?? '', b.drive.organization.school?.name ?? '') ||
        text(a.drive.organization.name, b.drive.organization.name) ||
        text(a.drive.title, b.drive.title) ||
        text(a.drive.id, b.drive.id),
    );
  }
  trackGroup = (_: number, g: { drive: { id: string } }) => g.drive.id;
  trackClaim = (_: number, c: MyClaim) => c.id;
  /** Still taking registrations, so it can be changed or cancelled. */
  isLive = (c: MyClaim) => c.status === 'registered' && c.drive.open;
  // A registration left waiting when its organization ended the drive is not waiting any more.
  statusKey = (c: MyClaim) =>
    c.status === 'registered' && c.drive.status === 'closed' ? 'drive.statusDriveEnded' : (STATUS_KEYS[c.status] ?? 'drive.statusRegistered');
  deadline = (c: MyClaim) => claimDeadline(c.drive.claim_closes_at, this.i18n.lang());

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading = true;
    this.failed = false;
    this.cdr.markForCheck();
    this.drives.mine().subscribe({
      next: (res) => {
        this.claims = res.results;
        this.loading = false;
        this.cdr.markForCheck();
      },
      error: () => {
        this.loading = false;
        this.failed = true;
        this.cdr.markForCheck();
      },
    });
  }

  onSaved(claim: DriveClaim | null): void {
    const editing = this.editing;
    this.editing = null;
    if (!editing) return;
    // Cancelled registrations leave the list; a changed one keeps its book and drive.
    this.claims = claim
      ? this.claims.map((c) => (c.id === claim.id ? { ...c, ...claim } : c))
      : this.claims.filter((c) => c.id !== editing.id);
    this.cdr.markForCheck();
  }
}
