/**
 * Organizations (a school's student union and the like) and who runs them.
 * Site staff create them, name their admins and choose what they may use in
 * the event system (routes/admin/organizations.ts): their own draws, book
 * drives. The admins manage the roster (routes/orgs.ts) and what they were given.
 */
import type { Context } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import type { AppEnv, Env } from '../../env';
import { createDb, organizationAdmins, organizations, schools, type Organization } from '../../db';
import { apiError } from '../../lib/http';
import { localizedName, pickTranslation, regionDetails } from '../accounts/regionData';

type SchoolRow = typeof schools.$inferSelect;

/** The organization's own name in `lang`: its translation when it has one, else the name it was created with. */
export function organizationName(org: Pick<Organization, 'name' | 'translations'>, lang: string): string {
  return pickTranslation(org.translations, lang).name?.trim() || org.name;
}

/**
 * The languages an organization's name may be given in: the ones its region
 * supports (its default language first), as the main site's translation
 * fields follow the region. Unlike a school's canonical English name, an
 * organization's own name is in no fixed language, so English is offered too
 * when the region supports it.
 */
export async function nameLanguages(env: Env, regionCode: string): Promise<string[]> {
  const region = await regionDetails(env, regionCode);
  if (!region) return [];
  return [...new Set([region.defaultLanguage, ...region.languages].filter(Boolean))];
}

/** How an organization is shown everywhere: "致理科技大學 學生會". */
export function organizationDisplayName(school: SchoolRow | undefined, name: string, lang: string): string {
  const schoolName = school ? localizedName(school as unknown as Record<string, unknown>, lang) : '';
  return schoolName ? `${schoolName} ${name}` : name;
}

/**
 * An organization as the public drive payloads name it: the school (the main
 * database's, in the page language) and the organization's own name apart, so
 * several organizations of one school can be told apart and grouped, and
 * `display_name` for where one line is wanted.
 */
export function organizationRef(org: Organization, school: SchoolRow | undefined, lang: string) {
  return {
    id: org.id,
    name: organizationName(org, lang),
    school: school ? { id: school.id, name: localizedName(school as unknown as Record<string, unknown>, lang) } : null,
    display_name: organizationDisplayName(school, organizationName(org, lang), lang),
  };
}

function parseTranslations(raw: string): Record<string, { name: string }> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function organizationJson(org: Organization, school: SchoolRow | undefined, lang: string) {
  return {
    id: org.id,
    region: org.regionCode,
    /** The name it was created with; `translations` holds the other languages, `display_name` is school and name in `lang`. */
    name: org.name,
    translations: parseTranslations(org.translations),
    display_name: organizationDisplayName(school, organizationName(org, lang), lang),
    school: school ? { id: school.id, code: school.code, name: localizedName(school as unknown as Record<string, unknown>, lang) } : null,
    is_active: !!org.isActive,
    features: { draws: !!org.drawsEnabled, drives: !!org.drivesEnabled },
    created_at: org.createdAt,
  };
}

export type OrganizationJson = ReturnType<typeof organizationJson>;

/** The schools of these organizations, by id, read once. */
export async function schoolsOf(env: Env, orgs: Organization[]): Promise<Map<number, SchoolRow>> {
  const ids = [...new Set(orgs.map((o) => o.schoolId))];
  if (!ids.length) return new Map();
  const rows = await createDb(env.DB).select().from(schools).where(inArray(schools.id, ids));
  return new Map(rows.map((s) => [s.id, s]));
}

/** The active organizations this user is an admin of (the /auth/me `organizations`). */
export async function organizationsAdministeredBy(env: Env, userId: string, lang: string): Promise<OrganizationJson[]> {
  const rows = await createDb(env.DB)
    .select({ org: organizations })
    .from(organizationAdmins)
    .innerJoin(organizations, eq(organizations.id, organizationAdmins.organizationId))
    .where(and(eq(organizationAdmins.userId, userId), eq(organizations.isActive, 1)));
  const orgs = rows.map((r) => r.org);
  const schoolMap = await schoolsOf(env, orgs);
  return orgs.map((o) => organizationJson(o, schoolMap.get(o.schoolId), lang)).sort((a, b) => a.display_name.localeCompare(b.display_name));
}

/**
 * The active organization `id` when the signed-in user is one of its admins.
 * Anything else answers 404, so an outsider cannot tell which ids exist.
 */
export async function requireOrgAdmin(c: Context<AppEnv>, id: string): Promise<Organization> {
  const user = c.get('user');
  if (!user) apiError(401, 'auth.errNotLoggedIn');
  const [row] = await createDb(c.env.DB)
    .select({ org: organizations })
    .from(organizationAdmins)
    .innerJoin(organizations, eq(organizations.id, organizationAdmins.organizationId))
    .where(and(eq(organizationAdmins.organizationId, id), eq(organizationAdmins.userId, user.id), eq(organizations.isActive, 1)))
    .limit(1);
  if (!row) apiError(404, 'common.errNotFound');
  return row.org;
}
