import { I18nService } from './i18n.service';
import { en } from './i18n/en';
import { restrictionLines, restrictionOf } from './restriction.util';

const i18n = {
  lang: () => 'en',
  t: (k: string, p?: Record<string, string>) => (en as any)[k].replace(/\{(\w+)\}/g, (_: string, n: string) => p?.[n] ?? ''),
  tOrNull: (k: string) => ((en as any)[k] as string | undefined) ?? null,
} as unknown as I18nService;

const body = (r: object) => ({ error: { error: { code: 'auth.errAccountDisabled', restriction: r } } });

describe('restriction util', () => {
  it('reads the restriction from an API error, and only https appeal links', () => {
    const r = restrictionOf(body({ kind: 'ban', reasonCode: 'spam', publicNote: 'x', expiresAt: null, appealUrl: 'https://cycleuni.com/appeal' }));
    expect(r?.appealUrl).toBe('https://cycleuni.com/appeal');
    expect(restrictionOf(body({ kind: 'ban', reasonCode: 'spam', appealUrl: 'javascript:alert(1)' }))?.appealUrl).toBeNull();
    expect(restrictionOf({ error: { error: { code: 'x' } } })).toBeNull();
  });

  it('a ban shows its reason and public note; a security lock shows neither', () => {
    const ban = restrictionOf(body({ kind: 'ban', reasonCode: 'fraud', publicNote: 'Fake listings.', expiresAt: null, appealUrl: null }))!;
    const lines = restrictionLines(ban, i18n);
    expect(lines).toEqual(['This account has been banned.', 'Reason: fraud.', 'Note from the team: Fake listings.']);
    const lock = restrictionOf(body({ kind: 'security_lock', reasonCode: 'security', publicNote: 'secret', expiresAt: null, appealUrl: null }))!;
    expect(restrictionLines(lock, i18n)).toHaveLength(1);
  });

  it('an unknown reason code reads as "other"; a suspension names its end', () => {
    const r = restrictionOf(body({ kind: 'suspension', reasonCode: 'brand-new', publicNote: null, expiresAt: Date.UTC(2030, 0, 15), appealUrl: null }))!;
    const lines = restrictionLines(r, i18n);
    expect(lines[1]).toBe('Reason: other.');
    expect(lines[2]).toMatch(/^Until .*2030|^Until .*15/);
  });
});
