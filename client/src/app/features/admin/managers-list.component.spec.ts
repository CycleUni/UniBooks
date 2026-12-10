import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { of } from 'rxjs';
import { AdminManagersListComponent } from './managers-list.component';
import { AdminService } from '../../core/services/admin.service';
import { AuthStore } from '../../core/auth.store';
import { AccountService } from '../../core/services/account.service';
import { I18nService } from '../../core/i18n.service';
import { RegionService } from '../../core/region.service';
import { ToastService } from '../../core/services/toast.service';
import { ConfirmService } from '../../core/services/confirm.service';

describe('AdminManagersListComponent', () => {
  let fixture: ComponentFixture<AdminManagersListComponent>;
  let component: AdminManagersListComponent;
  let adminService: { getUsers: ReturnType<typeof vi.fn> };

  const setup = async (answer: unknown) => {
    adminService = { getUsers: vi.fn().mockReturnValue(of(answer)) };
    await TestBed.configureTestingModule({
      imports: [AdminManagersListComponent],
      providers: [
        provideRouter([]),
        { provide: AdminService, useValue: adminService },
        { provide: AuthStore, useValue: { user: signal({ id: 'me', role: 'admin' }) } },
        { provide: AccountService, useValue: { profileCache: () => null } },
        { provide: ToastService, useValue: { success: vi.fn(), error: vi.fn() } },
        { provide: ConfirmService, useValue: { ask: vi.fn() } },
        { provide: RegionService, useValue: { region: () => 'tw', currentRegionObj: () => ({ code: 'TW' }) } },
        {
          provide: I18nService,
          useValue: { t: (k: string) => k, tOrNull: (k: string) => k, lang: () => 'en' },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AdminManagersListComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  };

  beforeEach(() => TestBed.resetTestingModule());

  it('shows where roles are managed and offers no way to add a manager when UniAuth owns them', async () => {
    await setup({ count: 0, results: [], managed_by: 'uniauth', admin_url: 'https://cycleuni.com/account/admin' });
    expect(component.managedAtUniauth).toBe(true);
    const notice = fixture.nativeElement.querySelector('.admin-notice') as HTMLElement;
    expect(notice.textContent).toContain('admin.rolesManagedNotice');
    expect((notice.querySelector('a') as HTMLAnchorElement).getAttribute('href')).toBe('https://cycleuni.com/account/admin');
    expect(fixture.nativeElement.querySelector('.add-manager-btn')).toBeNull();
  });

  it('local mode: no notice, the add button stays', async () => {
    await setup({ count: 0, results: [] });
    expect(component.managedAtUniauth).toBe(false);
    expect(fixture.nativeElement.querySelector('.admin-notice')).toBeNull();
    expect(fixture.nativeElement.querySelector('.add-manager-btn')).not.toBeNull();
  });
});
