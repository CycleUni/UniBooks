import { httpsUrl } from './https-url.util';

describe('httpsUrl', () => {
  it('keeps an https address', () => {
    expect(httpsUrl('https://account.example.com/')).toBe('https://account.example.com/');
  });

  it('drops anything else, so it can be bound to [href]', () => {
    for (const v of [
      'javascript:alert(1)',
      'http://account.example.com/',
      '//account.example.com',
      ' https://x',
      '',
      null,
      undefined,
      42,
    ]) {
      expect(httpsUrl(v)).toBe('');
    }
  });
});
