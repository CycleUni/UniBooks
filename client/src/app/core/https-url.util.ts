/** A server-supplied address to bind to `[href]`: only https, so a `javascript:` (or plain http) value becomes ''. */
export const httpsUrl = (v: unknown): string =>
  typeof v === 'string' && /^https:\/\//.test(v) ? v : '';
