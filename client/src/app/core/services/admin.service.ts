import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { uploadImage } from '../upload';
import type { UserRole } from '../auth.store';

export interface Paginated<T> {
  count: number;
  results: T[];
}


export interface AdminCurrency {
  code: string;
  symbol: string;
  decimal_places: number;
  symbol_position: 'prefix' | 'suffix';
  is_active: boolean;
}

export interface AdminRegion {
  code: string;
  name: string;
  display_name: string;
  translations: any;
  currency: string;
  default_language: string;
  languages: string[];
  timezone: string;
  search_engines: string[];
  edu_email_suffix: string[];
  is_active: boolean;
  sort_order: number;
}

export interface AdminUser {
  id: string | number;
  email: string;
  first_name: string;
  last_name: string;
  display_name: string;
  school: string | number | null;
  school_name: string;
  edu_email: string;
  is_active: boolean;
  is_verified?: boolean;
  verifications?: any[];
  regions?: string[];
  verified_at: string | null;
  created_at: string;
  role: UserRole;
  /** Regions this staff member manages, as a super admin ticked them; null for a super admin (all). */
  managed_regions?: string[] | null;
}

export interface AdminListing {
  id: string;
  book: { id: string; title: string };
  seller: { id: string | number; email: string };
  /** display_name is in the page's language; name is the canonical English one. */
  school: { id: string | number; code?: string; name: string; display_name?: string } | null;
  price: number;
  /** ISO 4217 code for this row, so a merged multi-region list formats each
   *  price in its own currency instead of the viewer's region default. */
  currency?: string;
  condition: string;
  status: string;
  region?: string;
  created_at: string;
  admin_locked?: boolean;
  admin_lock_reason?: string;
  locked_by?: string | number | null;
  locked_at?: string | null;
}

export interface AdminOrderItem {
  listing_id: string | null;
  listing_ref: string;
  title: string;
  isbn: string;
  price: number;
  cover_url: string | null;
}

export interface AdminOrder {
  id: string;
  buyer: { id: string | number; email: string };
  seller: { id: string | number; email: string };
  /** `deleted`: the seller deleted the listing; the order keeps its title. */
  listing: { id: string; book_title: string; deleted?: boolean };
  status: string;
  total_amount: number;
  currency?: string;
  region?: string;
  created_at: string;
  updated_at: string;
  items?: AdminOrderItem[];
}


export interface AdminAdvertiser {
  id: number;
  user: number | null;
  company_name: string;
  contact_email: string;
  contact_phone: string;
  all_schools: boolean;
  schools: number[];
  all_regions?: boolean;
  regions?: string[];
  is_active: boolean;
  created_at: string;
}

export interface AdminAd {
  id: number;
  advertiser: number;
  advertiser_name?: string;
  title: string;
  image_url: string;
  target_url: string;
  position: string;
  headline?: string;
  subheadline?: string;
  slot_index: number;
  start_date: string;
  end_date: string;
  is_active: boolean;
  show_in_hero?: boolean;
  is_internal_image?: boolean;
  clicks_count: number;
  views_count: number;
  all_regions?: boolean;
  regions?: string[];
  created_at: string;
  labels?: string[];
}

export interface AdminReport {
  id: string;
  reporter: { id: string | number; email: string };
  listing: { id: string; title?: string; deleted?: boolean };
  reason: string;
  detail?: string;
  status: 'open' | 'actioned' | 'dismissed';
  created_at: string;
  region?: string;
}

export interface AdminSchool {
  id: number;
  /** Short code ("NTU"), unique within the school's region only. Sent blank
   *  or left out on create, the backend derives one from the email domain. */
  code: string;
  name: string;
  display_name: string;
  email_domain: string;
  email_domains?: string[];
  student_email_domain?: string;
  google_domains?: string[];
  translations: any;
  region?: string;
  city?: string | null;
  requires_verification?: boolean;
  allows_student_id_verification?: boolean;
  user_count?: number;
}

export interface AdminCategory {
  id: number;
  slug: string;
  title: string;
  description: string;
  sort_order: number;
  is_active: boolean;
  region?: string;
  translations: any;
  /** The college's departments; search matches their names and short names. */
  departments: AdminDepartment[];
}

/** A department under a college: full name plus short names (資訊管理學系 → 資管), and the same in other languages. */
export interface AdminDepartment {
  name: string;
  aliases: string[];
  translations?: Record<string, { name: string; aliases: string[] }>;
}

export interface AdminChatReport {
  id: string;
  conversation_id: string;
  listing_title: string;
  reporter_email: string;
  reported_party_email: string;
  reason: string;
  detail?: string;
  status: 'open' | 'actioned' | 'dismissed';
  created_at: string;
  region?: string;
}

export type SchoolRequestStatus = 'pending' | 'added' | 'rejected';

export interface AdminSchoolRequest {
  id: number;
  user: { id: number; email: string };
  region: string;
  school_name: string;
  school_website: string;
  edu_email: string;
  status: SchoolRequestStatus;
  admin_note: string;
  created_at: string;
  updated_at: string;
}

export type StudentIdVerificationStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface AdminStudentIdVerification {
  id: string;
  region: string;
  status: StudentIdVerificationStatus;
  student_number: string;
  reject_reason: string;
  has_image: boolean;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  reviewed_by_id: string | null;
  school: {
    id: number;
    code: string;
    name: string;
  };
  user: {
    id: string;
    email: string;
    first_name: string;
    last_name: string;
    declared_school?: { code: string; name: string } | null;
  };
  previous_requests?: {
    id: string;
    status: StudentIdVerificationStatus;
    student_number: string;
    reject_reason: string;
    created_at: string;
    reviewed_at: string | null;
    school_code: string;
    school_name: string;
  }[];
  other_accounts_same_student_number?: {
    id: string;
    user_id: string;
    email: string;
    first_name: string;
    last_name: string;
    status: StudentIdVerificationStatus;
    created_at: string;
  }[];
}

function buildParams(query: Record<string, string | number | undefined | null>): HttpParams {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && (value !== '' || key === 'region')) {
      params = params.set(key, String(value));
    }
  }
  return params;
}

/** A book's catalogue record as the admin edits it. */
export interface AdminBookRecord {
  isbn13: string;
  title: string;
  authors: string;
  publisher: string;
  published_date: string;
  cover_url: string;
  open_reports?: number;
}

/** What the external catalogues hold for an ISBN; `existing_book` is the
 *  region's other book already under it, which saving would merge into. */
export interface AdminBookLookup extends AdminBookRecord {
  source: string;
  existing_book: { id: string; title: string } | null;
}

/** A book as the admin's book list and page show it. */
export interface AdminBook {
  /** A UUID, like every catalogue id. */
  id: string;
  region: string;
  isbn13: string | null;
  title: string;
  authors: string;
  publisher: string;
  published_date: string;
  cover_url: string;
  source: string;
  created_at: string;
  active_listings: number;
  request_count: number;
  /** When an admin confirmed no catalogue has this manual book. */
  reviewed_at: string | null;
  /** A manual book no admin has checked against the catalogues yet. */
  pending_review: boolean;
  open_reports?: number;
}

export interface AdminBookReport {
  id: string;
  region: string;
  book: {
    id: string;
    title: string;
    authors: string;
    publisher: string;
    published_date: string;
    cover_url: string;
    isbn13: string;
    source: string;
  };
  reporter: {
    id: string;
    email: string;
  };
  fields: string[];
  detail: string;
  suggested: Record<string, string>;
  status: 'open' | 'fixed' | 'dismissed';
  admin_note: string;
  resolved_by: { id: string; email: string } | null;
  resolved_at: string | null;
  created_at: string;
}

/** The book list's `review` filter, over manually added books only. */
export type AdminBookReviewFilter = 'pending' | 'confirmed';

export interface AdminBookUpdate {
  /** Set when the book was folded into another one and no longer exists. */
  merged_into: string | null;
  book: AdminBookRecord & { id: string; source: string };
}

/** GET /admin/system/health (superusers): one live call to each source. */
export type HealthStatus = 'ok' | 'degraded' | 'error';
export interface HealthCheck {
  name: 'database' | 'cache' | 'migrations' | 'google_books' | 'open_library' | 'isbnnet';
  group: 'core' | 'external';
  status: HealthStatus;
  latency_ms?: number;
  /** rate_limited, timeout, http_<status>, upstream_error, unreachable, not_configured, unapplied_<n>. */
  detail?: string;
  /** Lookups skip this source until then. */
  skipping_until?: string;
}
export interface SystemHealth {
  status: HealthStatus;
  /** When the core checks ran (every request). */
  checked_at: string;
  /** When the external probes ran: cached 5 minutes while all answer, 30 seconds otherwise. */
  external_checked_at: string;
  external_cached: boolean;
  checks: HealthCheck[];
}

@Injectable({
  providedIn: 'root'
})
export class AdminService {
  private http = inject(HttpClient);

  // Regions
  getRegions(page = 1): Observable<Paginated<AdminRegion>> {
    return this.http.get<Paginated<AdminRegion>>('/admin/regions', { params: buildParams({ page }) });
  }
  
  getRegion(code: string): Observable<AdminRegion> {
    return this.http.get<AdminRegion>(`/admin/regions/${code}`);
  }
  
  createRegion(data: Partial<AdminRegion>): Observable<AdminRegion> {
    return this.http.post<AdminRegion>('/admin/regions', data);
  }
  
  updateRegion(code: string, data: Partial<AdminRegion>): Observable<AdminRegion> {
    return this.http.patch<AdminRegion>(`/admin/regions/${code}`, data);
  }

  getSystemHealth(): Observable<SystemHealth> {
    return this.http.get<SystemHealth>('/admin/system/health');
  }

  // Currencies
  getCurrencies(page = 1): Observable<Paginated<AdminCurrency>> {
    return this.http.get<Paginated<AdminCurrency>>('/admin/currencies', { params: buildParams({ page }) });
  }
  
  getCurrency(code: string): Observable<AdminCurrency> {
    return this.http.get<AdminCurrency>(`/admin/currencies/${code}`);
  }
  
  createCurrency(data: Partial<AdminCurrency>): Observable<AdminCurrency> {
    return this.http.post<AdminCurrency>('/admin/currencies', data);
  }
  
  updateCurrency(code: string, data: Partial<AdminCurrency>): Observable<AdminCurrency> {
    return this.http.patch<AdminCurrency>(`/admin/currencies/${code}`, data);
  }


  getUsers(opts: { page?: number; q?: string; show_email?: string; is_active?: string; school?: string; region?: string; role?: 'managers' } = {}): Observable<Paginated<AdminUser> & { managed_by?: 'uniauth'; admin_url?: string }> {
    return this.http.get<Paginated<AdminUser> & { managed_by?: 'uniauth'; admin_url?: string }>('/admin/users', { params: buildParams(opts) });
  }

  getUser(id: string | number): Observable<AdminUser> {
    return this.http.get<AdminUser>(`/admin/users/${id}`);
  }

  updateUser(id: string | number, changes: { is_active?: boolean; school?: string | number | null; verified?: boolean; region?: string }): Observable<AdminUser> {
    return this.http.patch<AdminUser>(`/admin/users/${id}`, changes);
  }

  setManagerRole(id: string | number, role: 'staff' | 'user'): Observable<AdminUser> {
    return this.http.patch<AdminUser>(`/admin/managers/${id}`, { role });
  }

  /** Makes an account staff with exactly these regions. */
  setManager(id: string | number, role: 'staff', regions: string[]): Observable<AdminUser> {
    return this.http.patch<AdminUser>(`/admin/managers/${id}`, { role, managed_regions: regions });
  }

  /** The regions a staff member manages: replaces the whole set. */
  setManagedRegions(id: string | number, regions: string[]): Observable<AdminUser> {
    return this.http.patch<AdminUser>(`/admin/managers/${id}`, { managed_regions: regions });
  }

  getListings(opts: { page?: number; q?: string; status?: string; condition?: string; school?: string; region?: string } = {}): Observable<Paginated<AdminListing>> {
    return this.http.get<Paginated<AdminListing>>('/admin/listings', { params: buildParams(opts) });
  }

  getListing(id: string): Observable<AdminListing> {
    return this.http.get<AdminListing>(`/admin/listings/${id}`);
  }

  updateListingStatus(id: string, data: { status?: string; admin_locked?: boolean; admin_lock_reason?: string }): Observable<AdminListing> {
    return this.http.patch<AdminListing>(`/admin/listings/${id}`, data);
  }

  /** `reason` is required when the listing still has open orders: the
   *  server cancels them on the platform's behalf before deleting it. */
  deleteListing(id: string, reason?: string): Observable<void> {
    return this.http.delete<void>(`/admin/listings/${id}`, reason ? { body: { reason } } : {});
  }

  getOrders(opts: { page?: number; q?: string; status?: string; region?: string } = {}): Observable<Paginated<AdminOrder>> {
    return this.http.get<Paginated<AdminOrder>>('/admin/orders', { params: buildParams(opts) });
  }

  getOrder(id: string): Observable<AdminOrder> {
    return this.http.get<AdminOrder>(`/admin/orders/${id}`);
  }

  forceCancelOrder(id: string, reason: string): Observable<{ status: string }> {
    return this.http.post<{ status: string }>(`/admin/orders/${id}/force-cancel`, { reason });
  }

  getReports(status?: string, page?: number, region?: string): Observable<Paginated<AdminReport>> {
    return this.http.get<Paginated<AdminReport>>('/moderation/all', { params: buildParams({ status, page, region }) });
  }

  actionReport(id: string, status: 'actioned' | 'dismissed'): Observable<AdminReport> {
    return this.http.patch<AdminReport>(`/moderation/${id}`, { status });
  }

  getSchools(opts: { page?: number; page_size?: number; q?: string; region?: string } = {}): Observable<Paginated<AdminSchool>> {
    return this.http.get<Paginated<AdminSchool>>('/admin/schools', { params: buildParams(opts) });
  }

  getSchool(id: string | number): Observable<AdminSchool> {
    return this.http.get<AdminSchool>(`/admin/schools/${id}`);
  }

  createSchool(data: Partial<AdminSchool>): Observable<AdminSchool> {
    return this.http.post<AdminSchool>('/admin/schools', data);
  }

  updateSchool(id: string | number, data: Partial<AdminSchool>): Observable<AdminSchool> {
    return this.http.patch<AdminSchool>(`/admin/schools/${id}`, data);
  }

  getBooks(opts: { page?: number; q?: string; region?: string; review?: AdminBookReviewFilter | '' } = {}): Observable<Paginated<AdminBook>> {
    return this.http.get<Paginated<AdminBook>>('/admin/books', { params: buildParams(opts) });
  }

  getBook(id: string): Observable<AdminBook> {
    return this.http.get<AdminBook>(`/admin/books/${id}`);
  }

  /** Records that no catalogue has this manual book, taking it out of review. */
  confirmManualBook(id: string): Observable<AdminBook> {
    return this.http.post<AdminBook>(`/admin/books/${id}/confirm-manual`, {});
  }

  /** The same for several books; `confirmed` lists those this call confirmed
   *  (others were not pending manual books, or not this admin's). */
  confirmManualBooks(ids: string[]): Observable<{ confirmed: string[] }> {
    return this.http.post<{ confirmed: string[] }>('/admin/books/confirm-manual', { ids });
  }

  /** Puts confirmed manual books back in review; `reopened` lists those it did. */
  reopenBookReviews(ids: string[]): Observable<{ reopened: string[] }> {
    return this.http.post<{ reopened: string[] }>('/admin/books/reopen-review', { ids });
  }

  lookupBook(id: string, isbn: string): Observable<AdminBookLookup> {
    return this.http.get<AdminBookLookup>(`/admin/books/${id}/lookup`, { params: buildParams({ isbn }) });
  }

  /** 409 `admin.errBookIsbnTaken` when another book has the ISBN, unless `merge`. */
  updateBook(
    id: string,
    changes: Partial<AdminBookRecord> & {
      source?: string;
      merge?: boolean;
      resolve_reports?: boolean;
      resolve_report_id?: string;
      admin_note?: string;
    },
  ): Observable<AdminBookUpdate> {
    return this.http.patch<AdminBookUpdate>(`/admin/books/${id}`, changes);
  }

  getBookReports(opts: { status?: string; page?: number; region?: string; field?: string } = {}): Observable<Paginated<AdminBookReport>> {
    return this.http.get<Paginated<AdminBookReport>>('/moderation/book-reports/all', { params: buildParams(opts) });
  }

  getBookReport(id: string): Observable<AdminBookReport> {
    return this.http.get<AdminBookReport>(`/moderation/book-reports/${id}`);
  }

  actionBookReport(id: string, status: 'fixed' | 'dismissed', adminNote?: string): Observable<AdminBookReport> {
    return this.http.patch<AdminBookReport>(`/moderation/book-reports/${id}`, { status, admin_note: adminNote });
  }

  deleteSchool(id: string | number): Observable<void> {
    return this.http.delete<void>(`/admin/schools/${id}`);
  }

  getCategories(opts: { page?: number; region?: string } = {}): Observable<Paginated<AdminCategory>> {
    return this.http.get<Paginated<AdminCategory>>('/admin/categories', { params: buildParams(opts) });
  }

  createCategory(data: Partial<AdminCategory>): Observable<AdminCategory> {
    return this.http.post<AdminCategory>('/admin/categories', data);
  }

  updateCategory(id: string | number, data: Partial<AdminCategory>): Observable<AdminCategory> {
    return this.http.patch<AdminCategory>(`/admin/categories/${id}`, data);
  }

  deleteCategory(id: string | number): Observable<void> {
    return this.http.delete<void>(`/admin/categories/${id}`);
  }

  bulkImport(endpoint: 'schools' | 'categories', action: 'preview' | 'apply', items: any[]): Observable<any> {
    return this.http.post<any>(`/admin/${endpoint}/bulk`, { action, items });
  }

  getChatReports(status?: string, page?: number, region?: string): Observable<Paginated<AdminChatReport>> {
    return this.http.get<Paginated<AdminChatReport>>('/admin/chat-reports', { params: buildParams({ status, page, region }) });
  }

  actionChatReport(id: string, status: 'actioned' | 'dismissed'): Observable<AdminChatReport> {
    return this.http.patch<AdminChatReport>(`/admin/chat-reports/${id}`, { status });
  }

  getChatReportToken(id: string): Observable<{ token: string; room_id: string }> {
    return this.http.get<{ token: string; room_id: string }>(`/admin/chat-reports/${id}/chat-token`);
  }

  getSchoolRequests(opts: { page?: number; q?: string; status?: string; region?: string } = {}): Observable<Paginated<AdminSchoolRequest>> {
    return this.http.get<Paginated<AdminSchoolRequest>>('/admin/school-requests', { params: buildParams(opts) });
  }

  updateSchoolRequest(id: number, changes: { status?: SchoolRequestStatus; admin_note?: string }): Observable<AdminSchoolRequest> {
    return this.http.patch<AdminSchoolRequest>(`/admin/school-requests/${id}`, changes);
  }

  getStudentIdVerifications(
    opts: { page?: number; page_size?: number; status?: string; school?: string; region?: string } = {},
  ): Observable<Paginated<AdminStudentIdVerification> & { pending_count: number; managed_by?: 'uniauth'; review_url?: string }> {
    return this.http.get<Paginated<AdminStudentIdVerification> & { pending_count: number; managed_by?: 'uniauth'; review_url?: string }>('/admin/student-id-verifications', {
      params: buildParams(opts),
    });
  }

  getStudentIdVerification(id: string): Observable<AdminStudentIdVerification> {
    return this.http.get<AdminStudentIdVerification>(`/admin/student-id-verifications/${id}`);
  }

  getStudentIdVerificationImageBlob(id: string): Observable<Blob> {
    return this.http.get(`/admin/student-id-verifications/${id}/image`, { responseType: 'blob' });
  }

  approveStudentIdVerification(id: string): Observable<{ id: string; status: string; reviewed_at: string }> {
    return this.http.post<{ id: string; status: string; reviewed_at: string }>(`/admin/student-id-verifications/${id}/approve`, {});
  }

  rejectStudentIdVerification(id: string, reason: string): Observable<{ id: string; status: string; reject_reason: string; reviewed_at: string }> {
    return this.http.post<{ id: string; status: string; reject_reason: string; reviewed_at: string }>(`/admin/student-id-verifications/${id}/reject`, {
      reason,
    });
  }

  // API endpoints below renamed from 'advertisers' and 'ads' to 'sponsors' and 'promotions' to evade adblockers
  getAdvertisers(opts: { page?: number; q?: string; page_size?: number; region?: string } = {}): Observable<Paginated<AdminAdvertiser>> {
    return this.http.get<Paginated<AdminAdvertiser>>('/admin/sponsors', { params: buildParams(opts) });
  }

  getAdvertiser(id: string | number): Observable<AdminAdvertiser> {
    return this.http.get<AdminAdvertiser>(`/admin/sponsors/${id}`);
  }

  createAdvertiser(data: Partial<AdminAdvertiser>): Observable<AdminAdvertiser> {
    return this.http.post<AdminAdvertiser>('/admin/sponsors', data);
  }

  updateAdvertiser(id: string | number, data: Partial<AdminAdvertiser>): Observable<AdminAdvertiser> {
    return this.http.patch<AdminAdvertiser>(`/admin/sponsors/${id}`, data);
  }

  deleteAdvertiser(id: string | number): Observable<void> {
    return this.http.delete<void>(`/admin/sponsors/${id}`);
  }

  getAds(opts: { page?: number; advertiser_id?: number; q?: string; region?: string } = {}): Observable<Paginated<AdminAd>> {
    return this.http.get<Paginated<AdminAd>>('/admin/promotions', { params: buildParams(opts) });
  }

  getAd(id: string | number): Observable<AdminAd> {
    return this.http.get<AdminAd>(`/admin/promotions/${id}`);
  }

  createAd(data: Partial<AdminAd>): Observable<AdminAd> {
    return this.http.post<AdminAd>('/admin/promotions', data);
  }

  updateAd(id: string | number, data: Partial<AdminAd>): Observable<AdminAd> {
    return this.http.patch<AdminAd>(`/admin/promotions/${id}`, data);
  }

  deleteAd(id: string | number): Observable<void> {
    return this.http.delete<void>(`/admin/promotions/${id}`);
  }

  // Ad images are uploaded as picked, uncompressed (core/upload.ts).
  uploadAdPhoto(file: File): Observable<{ url: string }> {
    return uploadImage(this.http, '/admin/promotions/uploads', file);
  }

  // Book covers are uploaded via two-step upload (core/upload.ts).
  uploadBookCover(file: File, bookId?: string): Observable<{ url: string }> {
    return uploadImage(this.http, '/admin/books/uploads', file, bookId ? { book_id: bookId } : {});
  }
}
