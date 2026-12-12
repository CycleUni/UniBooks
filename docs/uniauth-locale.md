# Language (AUTH_BACKEND=uniauth)

Decision B4 (UniAuth docs/08): the language is unified. UniAuth's `users.locale` (`zh-TW`, `zh-HK`, `en`) is the source; UniBooks follows it and writes changes back.

- **Where UniBooks keeps it.** `users.site_language` (free text, `''` until known; no CHECK, so `zh-HK` is stored as is). `users.ua_locale` (migration `0016_ua_locale`) is the UniAuth value last seen (NULL: never).
- **UniAuth to UniBooks** (`mirrorLocale` in `services/accounts/standing.ts`). At sign-in (`mirrorRow`) and in a `getStanding` answer that carries the profile (`applyStanding`), UniAuth's locale replaces `site_language` only when it differs from `ua_locale` (NULL counts as different). A language chosen in the app therefore stays until UniAuth's own value changes. A new row starts with both set to UniAuth's value.
- **UniBooks to UniAuth** (`PUT /me/site-language`). Only when the stored language really changed, and only for `zh-TW | zh-HK | en`, the route calls the `setLocale({ userId, locale })` RPC once, then records the answer in `ua_locale`. Best effort: a refusal or an outage is logged and ignored; the local value wins until UniAuth's changes. Nothing else calls it, so the request path costs 0 extra RPCs.
- `email_language` (default `auto`) is unrelated: it still overrides `site_language` for mails and push.
