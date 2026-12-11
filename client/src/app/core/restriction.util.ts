import { I18nService } from './i18n.service';

/** What the server tells a restricted person (UniAuth's sanction or security lock): never an internal note. */
export interface Restriction {
  kind: 'security_lock' | 'ban' | 'suspension';
  reasonCode: string;
  publicNote: string | null;
  expiresAt: number | null;
  appealUrl: string | null;
}

/** The restriction in an API error ({error: {code, restriction}}), or null. */
export function restrictionOf(err: any): Restriction | null {
  const r = err?.error?.error?.restriction ?? err?.restriction;
  if (!r || typeof r !== 'object' || typeof r.kind !== 'string') return null;
  return {
    kind: r.kind,
    reasonCode: typeof r.reasonCode === 'string' ? r.reasonCode : 'other',
    publicNote: typeof r.publicNote === 'string' && r.publicNote ? r.publicNote : null,
    expiresAt: typeof r.expiresAt === 'number' ? r.expiresAt : null,
    appealUrl: typeof r.appealUrl === 'string' && /^https:\/\//.test(r.appealUrl) ? r.appealUrl : null,
  };
}

/** The sentences for a restriction, in the visitor's language. An unknown reason code falls back to "other". */
export function restrictionLines(r: Restriction, i18n: I18nService): string[] {
  const kind = ['ban', 'suspension', 'security_lock'].includes(r.kind) ? r.kind : 'ban';
  const lines = [i18n.t('auth.restriction.kind.' + kind)];
  if (kind !== 'security_lock') {
    lines.push(i18n.tOrNull('auth.restriction.reason.' + r.reasonCode) ?? i18n.t('auth.restriction.reason.other'));
    if (r.publicNote) lines.push(i18n.t('auth.restriction.note', { note: r.publicNote }));
  }
  if (r.expiresAt) {
    lines.push(i18n.t('auth.restriction.until', { date: new Date(r.expiresAt).toLocaleDateString(i18n.lang()) }));
  }
  return lines;
}
