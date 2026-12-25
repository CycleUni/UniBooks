import { describe, it, expect } from 'vitest';
import { redactForAnalytics, redactSensitiveUrl } from './sensitive-url';

describe('redactSensitiveUrl', () => {
  it('redacts a reset token in a router path', () => {
    expect(redactSensitiveUrl('/tw/forgot-password?token=abc123')).toBe('/tw/forgot-password?token=redacted');
  });

  it('redacts the email-change token and keeps other parameters', () => {
    expect(redactSensitiveUrl('/tw/account/settings?tab=email&email_change_token=xyz'))
      .toBe('/tw/account/settings?tab=email&email_change_token=redacted');
  });

  it('redacts in an absolute URL', () => {
    expect(redactSensitiveUrl('https://unibooks.app/tw/verify?token=t&type=register'))
      .toBe('https://unibooks.app/tw/verify?token=redacted&type=register');
  });

  it('leaves a URL without sensitive parameters exactly as it was', () => {
    expect(redactSensitiveUrl('/tw/search?q=calculus%20book')).toBe('/tw/search?q=calculus%20book');
    expect(redactSensitiveUrl('/tw/home')).toBe('/tw/home');
  });

  it('redacts a token inside returnUrl and keeps where it leads', () => {
    const url = '/tw/login?returnUrl=' + encodeURIComponent('/tw/account/settings?email_change_token=secret-token&tab=1');
    const out = redactSensitiveUrl(url);
    expect(out).not.toContain('secret-token');
    const back = new URL(out, 'http://x').searchParams.get('returnUrl')!;
    expect(back).toBe('/tw/account/settings?email_change_token=redacted&tab=1');
  });

  it('leaves a returnUrl without tokens as it was', () => {
    const url = '/tw/login?returnUrl=%2Ftw%2Fsell';
    expect(redactSensitiveUrl(url)).toBe(url);
  });
});

describe('redactForAnalytics', () => {
  it('redacts the conversation and order a page address names', () => {
    expect(redactForAnalytics('/tw/messages?chat=c-1')).toBe('/tw/messages?chat=redacted');
    expect(redactForAnalytics('/tw/account/orders?orderId=o-1&tab=buying')).toBe('/tw/account/orders?orderId=redacted&tab=buying');
    expect(redactForAnalytics('https://unibooks.app/tw/checkout/l-1?chat=c-1')).toBe('https://unibooks.app/tw/checkout/l-1?chat=redacted');
  });

  it('redacts the account id of a seller page, and the admin pages of one account or order', () => {
    expect(redactForAnalytics('/tw/seller/u-1')).toBe('/tw/seller/redacted');
    expect(redactForAnalytics('https://unibooks.app/hk/seller/u-1?page=2')).toBe('https://unibooks.app/hk/seller/redacted?page=2');
    expect(redactForAnalytics('/tw/admin/users/u-1')).toBe('/tw/admin/users/redacted');
    expect(redactForAnalytics('/tw/admin/orders/o-1')).toBe('/tw/admin/orders/redacted');
  });

  it('redacts them inside returnUrl too', () => {
    const chat = redactForAnalytics('/tw/login?returnUrl=' + encodeURIComponent('/tw/messages?chat=c-1'));
    expect(new URL(chat, 'http://x').searchParams.get('returnUrl')).toBe('/tw/messages?chat=redacted');
    const seller = redactForAnalytics('/tw/login?returnUrl=' + encodeURIComponent('/tw/seller/u-1'));
    expect(new URL(seller, 'http://x').searchParams.get('returnUrl')).toBe('/tw/seller/redacted');
  });

  it('still redacts one-time tokens', () => {
    expect(redactForAnalytics('/tw/forgot-password?token=abc123')).toBe('/tw/forgot-password?token=redacted');
  });

  it('leaves every other address exactly as it was', () => {
    for (const url of ['', '/tw/search?q=calculus%20book', '/tw/listing/l-1', '/tw/admin/users', '/tw/admin/orders?page=2', 'https://www.google.com/']) {
      expect(redactForAnalytics(url)).toBe(url);
    }
  });
});
