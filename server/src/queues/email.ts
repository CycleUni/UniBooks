import { eq } from 'drizzle-orm';
import { restrictedNow } from '../services/accounts/restriction';
import { mirrorMode } from '../services/accounts/standingMode';
import type { Env } from '../env';
import { conversations, createDb, emailSent, users } from '../db';
import { escapeHtml } from '../lib/html';
import { formatDate, formatMeetupTime } from '../lib/time';
import { siteOrigin } from '../lib/origin';
import type { AccountLinkKind, EmailMessage } from './types';
import { emailLanguageFor, t } from '../services/accounts/i18n';
import { pickTranslation, regionDetails } from '../services/accounts/regionData';
import { displayName } from '../services/accounts/users';
import { fetchListingsForConversations } from '../services/messaging/conversations';

/**
 * EMAIL_QUEUE consumer. Every email is written in one language (the request's
 * for account links, the recipient's email language for notifications), as plain text
 * plus an HTML part in which every interpolated value is escaped.
 *
 * Links point at the app's own routes on the site origin (lib/origin.ts): account pages
 * unprefixed (/account/...; the app adds the reader's region), region pages
 * prefixed (/<region>/messages?chat=..., /<region>/book?id=...).
 */

export interface RenderedEmail {
  to: string;
  name: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Plain-text lines; a line that is exactly a URL becomes a link in the HTML part.
 * `label` is what the HTML part shows for a link whose plain-text line also carries the URL;
 * `button` is a call to action: a filled button in the HTML part, "label: url" in the text.
 */
type Line = string | { link: string } | { text: string; link: string; label?: string } | { button: string; link: string };

/** Brand colours (client/src/styles.css --accent, --accent-soft): inline styles cannot read CSS variables. */
const BRAND = { accent: '#1E5C46', soft: '#E7F0EA', ink: '#1e293b', muted: '#64748b', ground: '#f4f6f4' };

const SYSTEM_PREVIEW_PREFIX = '[SYSTEM:';
const CHAT_EMAIL_PREVIEW_MAX_CHARS = 120;

/** One line, no control characters: for display names and subjects. */
function oneLine(value: unknown): string {
  return String(value ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

/** The site origin for links; resolved once per message by buildEmail(). */
let origin = 'https://unibooks.app';
function frontend(_env: Env): string {
  return origin;
}

function render(to: string, name: string, subject: string, lines: Line[]): RenderedEmail {
  const text = lines
    .map((l) => (typeof l === 'string' ? l : 'button' in l ? `${l.button}: ${l.link}` : 'text' in l ? l.text : l.link))
    .join('\n');
  const htmlLines = lines.map((l) => {
    if (typeof l === 'string') return l ? `<p style="margin:0 0 6px">${escapeHtml(l)}</p>` : '<div style="height:10px"></div>';
    const href = escapeHtml(l.link);
    if ('button' in l) {
      return (
        `<p style="margin:14px 0"><a href="${href}" style="display:inline-block;padding:12px 22px;border-radius:10px;` +
        `background:${BRAND.accent};color:#ffffff;font-weight:600;text-decoration:none">${escapeHtml(l.button)}</a></p>`
      );
    }
    const label = 'text' in l ? escapeHtml(l.label ?? l.text) : href;
    return `<p style="margin:0 0 6px"><a href="${href}" style="color:${BRAND.accent};word-break:break-all">${label}</a></p>`;
  });
  const site = escapeHtml(origin);
  // Tables, not flex/grid: mail clients without modern CSS still show the layout. No image: logos are
  // blocked by default in many clients, and the wordmark carries the brand without one.
  const html =
    '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="color-scheme" content="light"></head>' +
    `<body style="margin:0;padding:0;background:${BRAND.ground};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:${BRAND.ink}">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.ground}"><tr><td align="center" style="padding:24px 12px">` +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">' +
    `<tr><td style="background:${BRAND.accent};padding:18px 28px"><a href="${site}" style="color:#ffffff;font-size:20px;font-weight:700;letter-spacing:.3px;text-decoration:none">UniBooks</a></td></tr>` +
    `<tr><td style="padding:26px 28px">${htmlLines.join('')}</td></tr>` +
    `<tr><td style="background:${BRAND.soft};padding:14px 28px;font-size:12px;color:${BRAND.muted}"><a href="${site}" style="color:${BRAND.muted};text-decoration:none">${site.replace(/^https?:\/\//, '')}</a></td></tr>` +
    '</table></td></tr></table></body></html>';
  return { to, name: oneLine(name), subject: oneLine(subject), text, html };
}

interface UserRow {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  is_active: number;
  is_banned: number;
  deleted_at: string | null;
  notify_new_message_email: number;
  email_language: string;
  site_language: string;
  google_id: string | null;
  ua_status: string | null;
  ua_restricted_until: number | null;
}

async function loadUser(env: Env, id: string | undefined | null): Promise<UserRow | null> {
  if (!id) return null;
  const [row] = await createDb(env.DB)
    .select({
      id: users.id,
      email: users.email,
      first_name: users.firstName,
      last_name: users.lastName,
      is_active: users.isActive,
      is_banned: users.isBanned,
      deleted_at: users.deletedAt,
      notify_new_message_email: users.notifyNewMessageEmail,
      email_language: users.emailLanguage,
      site_language: users.siteLanguage,
      google_id: users.googleId,
      ua_status: users.uaStatus,
      ua_restricted_until: users.uaRestrictedUntil,
    })
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  if (row && !mirrorMode(env)) return { ...row, ua_status: null, ua_restricted_until: null };
  return row ?? null;
}

/** Active, not banned, not deleted, with an address (the same rule as push: messaging/people.ts). */
function reachable(user: UserRow | null): user is UserRow {
  return !!user && !!user.is_active && !user.is_banned && !restrictedNow(user) && !user.deleted_at && !!user.email;
}

async function languageFor(env: Env, user: UserRow, region: string | null | undefined): Promise<string> {
  const details = region ? await regionDetails(env, region) : null;
  return emailLanguageFor({ emailLanguage: user.email_language, siteLanguage: user.site_language }, details?.defaultLanguage);
}

/** The quotable part of a message, or null. */
export function chatEmailPreview(preview: string | null | undefined): string | null {
  let text = (preview ?? '').trim();
  if (!text || text.startsWith(SYSTEM_PREVIEW_PREFIX)) return null;
  text = text.split(/\s+/).join(' ');
  if (text.length > CHAT_EMAIL_PREVIEW_MAX_CHARS) text = text.slice(0, CHAT_EMAIL_PREVIEW_MAX_CHARS).trimEnd() + '…';
  return text;
}

function accountLink(env: Env, msg: Extract<EmailMessage, { type: 'account_link' }>): RenderedEmail | null {
  const kinds: AccountLinkKind[] = ['activation', 'eduVerification', 'passwordReset', 'emailChange'];
  if (!kinds.includes(msg.kind) || !msg.to || !msg.path.startsWith('/')) return null;
  const link = `${frontend(env)}${msg.path}`;
  return render(msg.to, msg.name, t(msg.lang, `email.${msg.kind}.subject`), [
    t(msg.lang, `email.${msg.kind}.intro`),
    '',
    { link },
    '',
    t(msg.lang, `email.${msg.kind}.ignore`),
  ]);
}

/** a***@example.com: enough for the owner to recognise, not enough to hand the address to whoever reads the old inbox. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

async function emailChanged(env: Env, msg: Extract<EmailMessage, { type: 'email_changed' }>): Promise<RenderedEmail | null> {
  const user = await loadUser(env, msg.user_id);
  if (!user || !msg.to) return null;
  const lang = await languageFor(env, user, null);
  const settingsLink = `${frontend(env)}/account/settings`;
  // The sender address is the team's inbox, so a reply reaches someone; unset, mail goes out from no-reply.
  const contact = (env.DEFAULT_FROM_EMAIL ?? '').trim();
  return render(msg.to, displayName(user.first_name, user.last_name), t(lang, 'email.emailChanged.subject'), [
    t(lang, 'email.emailChanged.intro', { email: maskEmail(msg.new_email) }),
    '',
    t(lang, 'email.emailChanged.noAccess'),
    '',
    contact ? t(lang, 'email.emailChanged.notYou', { contact }) : t(lang, 'email.emailChanged.notYouNoContact'),
    '',
    t(lang, 'email.emailChanged.wasYou'),
    { link: settingsLink },
  ]);
}

async function passkeyAdded(env: Env, msg: Extract<EmailMessage, { type: 'passkey_added' }>): Promise<RenderedEmail | null> {
  const user = await loadUser(env, msg.user_id);
  if (!reachable(user)) return null;
  const lang = await languageFor(env, user, null);
  const contact = (env.DEFAULT_FROM_EMAIL ?? '').trim();
  return render(user.email, displayName(user.first_name, user.last_name), t(lang, 'email.passkeyAdded.subject'), [
    t(lang, 'email.passkeyAdded.intro', { name: msg.passkey_name }),
    '',
    contact ? t(lang, 'email.passkeyAdded.notYou', { contact }) : t(lang, 'email.passkeyAdded.notYouNoContact'),
    '',
    t(lang, 'email.passkeyAdded.manage'),
    { link: `${frontend(env)}/account/settings` },
  ]);
}

async function chatNotification(
  env: Env,
  msg: Extract<EmailMessage, { type: 'offline_chat_notification' }>,
): Promise<RenderedEmail | null> {
  const [conv] = await createDb(env.DB)
    .select({
      id: conversations.id,
      region_code: conversations.regionCode,
      buyer_id: conversations.buyerId,
      seller_id: conversations.sellerId,
      book_title: conversations.bookTitle,
      buyer_deleted_at: conversations.buyerDeletedAt,
      seller_deleted_at: conversations.sellerDeletedAt,
    })
    .from(conversations)
    .where(msg.conversation_id ? eq(conversations.id, msg.conversation_id) : eq(conversations.roomId, msg.room_id))
    .limit(1);
  if (!conv) return null;

  let otherId: string;
  let hiddenAt: string | null;
  if (conv.buyer_id === msg.recipient_id) {
    otherId = conv.seller_id;
    hiddenAt = conv.buyer_deleted_at;
  } else if (conv.seller_id === msg.recipient_id) {
    otherId = conv.buyer_id;
    hiddenAt = conv.seller_deleted_at;
  } else {
    console.warn(`[email] offline email for room ${msg.room_id} names a non-participant recipient`);
    return null;
  }
  // They deleted this conversation: the link would lead nowhere they can see.
  if (hiddenAt) return null;

  const [recipient, sender] = await Promise.all([loadUser(env, msg.recipient_id), loadUser(env, otherId)]);
  if (!reachable(recipient)) return null;
  // Notifications page switch.
  if (!recipient.notify_new_message_email) return null;

  const senderName = oneLine(sender ? displayName(sender.first_name, sender.last_name) : '') || 'UniBooks';
  const convListings = await fetchListingsForConversations(env, [conv.id]);
  const items = convListings.get(conv.id) ?? [];
  const lang = await languageFor(env, recipient, conv.region_code);
  let listingTitle = conv.book_title || msg.listing_title || '';
  if (items.length > 1) {
    listingTitle = t(lang, 'email.chatMessage.listingMany', { title: conv.book_title || items[0].title, count: items.length });
  }
  const region = String(conv.region_code).toLowerCase();
  const link = `${frontend(env)}/${encodeURIComponent(region)}/messages?chat=${encodeURIComponent(conv.id)}`;
  const settingsLink = `${frontend(env)}/account/notifications`;
  const quoted = chatEmailPreview(msg.preview);

  const lines: Line[] = [t(lang, 'email.chatMessage.intro', { sender: senderName }), ''];
  if (listingTitle) lines.push(t(lang, 'email.chatMessage.listing', { title: listingTitle }));
  if (quoted) lines.push(t(lang, 'email.chatMessage.message', { preview: quoted }));
  lines.push('', { text: t(lang, 'email.chatMessage.open', { link }), link }, '', t(lang, 'email.chatMessage.once'), '', {
    text: t(lang, 'email.chatMessage.turnOff', { link: settingsLink }),
    link: settingsLink,
  });
  return render(
    recipient.email,
    displayName(recipient.first_name, recipient.last_name),
    t(lang, 'email.chatMessage.subject', { sender: senderName }),
    lines,
  );
}

async function waitlist(env: Env, msg: Extract<EmailMessage, { type: 'waitlist_notification' }>): Promise<RenderedEmail | null> {
  const user = await loadUser(env, msg.user_id);
  if (!reachable(user)) return null;
  const books = msg.books?.length ? msg.books : [{ id: msg.book_id, title: msg.book_title, isbn13: null, region: msg.region }];
  const lang = await languageFor(env, user, books[0]?.region || msg.region);
  const base = frontend(env);
  const forCourse = !!msg.course_name;
  const lines: Line[] = [forCourse ? t(lang, 'email.courseWait.intro', { course: msg.course_name! }) : t(lang, 'email.waitlist.intro'), ''];
  for (const book of books) {
    const region = encodeURIComponent(String(book.region || msg.region || env.DEFAULT_REGION || 'tw').toLowerCase());
    const url = book.id
      ? `${base}/${region}/book?id=${encodeURIComponent(book.id)}`
      : book.isbn13
        ? `${base}/${region}/book?isbn=${encodeURIComponent(book.isbn13)}`
        : `${base}/${region}`;
    lines.push({ text: `- ${book.title}: ${url}`, link: url, label: book.title });
  }
  // One button per course, to the page that lists every book for it.
  const regionPath = encodeURIComponent(String(msg.region || env.DEFAULT_REGION || 'tw').toLowerCase());
  for (const course of msg.courses ?? []) {
    const url = `${base}/${regionPath}/course/detail?school=${encodeURIComponent(course.school)}&name=${encodeURIComponent(course.name)}`;
    lines.push('', { button: t(lang, 'email.courseWait.viewCourse', { course: course.name }), link: url });
  }
  const requestPage = `${base}/account/subscriptions`;
  lines.push('', t(lang, 'email.waitlist.logIn'), '', t(lang, forCourse ? 'email.courseWait.stop' : 'email.waitlist.stop'), {
    link: requestPage,
  });
  return render(
    user.email,
    displayName(user.first_name, user.last_name),
    t(lang, forCourse ? 'email.courseWait.subject' : 'email.waitlist.subject'),
    lines,
  );
}

async function meetupReminder(env: Env, msg: Extract<EmailMessage, { type: 'meetup_reminder' }>): Promise<RenderedEmail | null> {
  const user = await loadUser(env, msg.user_id);
  if (!reachable(user)) return null;
  const details = msg.region ? await regionDetails(env, msg.region) : null;
  const lang = await languageFor(env, user, msg.region);
  const time = formatMeetupTime(msg.meetup_time, msg.timezone || details?.timezone || 'UTC');
  const ordersPage = `${frontend(env)}/account/orders`;
  const lines: Line[] = [
    t(lang, 'email.meetupReminder.intro'),
    '',
    t(lang, 'email.meetupReminder.book', { title: msg.book_title }),
    t(lang, 'email.meetupReminder.time', { time }),
  ];
  if (msg.meetup_location) lines.push(t(lang, 'email.meetupReminder.location', { location: msg.meetup_location }));
  lines.push('', { text: t(lang, 'email.meetupReminder.viewOrder', { link: ordersPage }), link: ordersPage });
  return render(
    user.email,
    displayName(user.first_name, user.last_name),
    t(lang, 'email.meetupReminder.subject', { title: msg.book_title }),
    lines,
  );
}

async function verificationExpiry(env: Env, msg: Extract<EmailMessage, { type: 'verification_expiry' }>): Promise<RenderedEmail | null> {
  const user = await loadUser(env, msg.user_id);
  if (!reachable(user)) return null;
  const details = await regionDetails(env, msg.region);
  const lang = await languageFor(env, user, msg.region);
  const date = formatDate(msg.expires_at, details?.timezone || 'UTC');
  const verificationLink = `${frontend(env)}/account/verification`;
  // A Google sign-in renews it only for an account linked to Google whose
  // sign-in address is the bound campus address.
  const viaGoogle = !!user.google_id && !!msg.edu_email && user.email.toLowerCase() === msg.edu_email.toLowerCase();
  return render(user.email, displayName(user.first_name, user.last_name), t(lang, 'email.verificationExpiry.subject', { date }), [
    msg.edu_email
      ? t(lang, 'email.verificationExpiry.intro', { email: msg.edu_email, date })
      : t(lang, 'email.verificationExpiry.introManual', { date }),
    '',
    t(lang, viaGoogle ? 'email.verificationExpiry.howGoogle' : 'email.verificationExpiry.how'),
    '',
    t(lang, 'email.verificationExpiry.after'),
    '',
    { text: t(lang, 'email.verificationExpiry.settings', { link: verificationLink }), link: verificationLink },
  ]);
}

async function studentIdOutcome(
  env: Env,
  msg: Extract<EmailMessage, { type: 'student_id_verification_outcome' }>,
): Promise<RenderedEmail | null> {
  const user = await loadUser(env, msg.user_id);
  if (!reachable(user)) return null;
  const lang = await languageFor(env, user, msg.region);
  const verificationLink = `${frontend(env)}/account/verification`;
  const school = pickTranslation(msg.school_translations, lang).name || msg.school_name || '';

  if (msg.status === 'approved') {
    return render(user.email, displayName(user.first_name, user.last_name), t(lang, 'email.studentIdApproved.subject', { school }), [
      t(lang, 'email.studentIdApproved.intro', { school }),
      '',
      { text: t(lang, 'email.studentIdApproved.action', { link: verificationLink }), link: verificationLink },
    ]);
  } else {
    const reason = msg.reason || '';
    const lines: Line[] = [t(lang, 'email.studentIdRejected.intro', { school }), ''];
    if (reason) {
      lines.push(t(lang, 'email.studentIdRejected.reason', { reason }), '');
    }
    lines.push({ text: t(lang, 'email.studentIdRejected.action', { link: verificationLink }), link: verificationLink });
    return render(user.email, displayName(user.first_name, user.last_name), t(lang, 'email.studentIdRejected.subject', { school }), lines);
  }
}

/** Build the email for a queue message, or null when nothing should be sent. */
export async function buildEmail(msg: EmailMessage, env: Env): Promise<RenderedEmail | null> {
  origin = siteOrigin(env);
  switch (msg.type) {
    case 'account_link':
      return accountLink(env, msg);
    case 'email_changed':
      return emailChanged(env, msg);
    case 'passkey_added':
      return passkeyAdded(env, msg);
    case 'offline_chat_notification':
      return chatNotification(env, msg);
    case 'waitlist_notification':
      return waitlist(env, msg);
    case 'meetup_reminder':
      return meetupReminder(env, msg);
    case 'verification_expiry':
      return verificationExpiry(env, msg);
    case 'student_id_verification_outcome':
      return studentIdOutcome(env, msg);
    default:
      console.warn('[email] unknown message type', (msg as { type?: unknown }).type);
      return null;
  }
}

async function sendViaMailjet(env: Env, email: RenderedEmail): Promise<void> {
  const payload = {
    Messages: [
      {
        From: { Email: env.DEFAULT_FROM_EMAIL || 'no-reply@unibooks.app', Name: 'UniBooks' },
        To: [email.name ? { Email: email.to, Name: email.name } : { Email: email.to }],
        Subject: email.subject,
        TextPart: email.text,
        HTMLPart: email.html,
      },
    ],
    // Mailjet validates the message but delivers nothing (for test runs).
    ...(env.MAILJET_SANDBOX === '1' ? { SandboxMode: true } : {}),
  };
  const response = await fetch('https://api.mailjet.com/v3.1/send', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_SECRET_KEY}`),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(MAILJET_TIMEOUT_MS),
  });
  if (!response.ok) {
    // Status only: the body may echo the address (PII).
    if (isPermanentRejection(response.status)) throw new MailjetRejected(response.status);
    throw new Error(`Mailjet API error (${response.status})`);
  }
  if (env.MAILJET_SANDBOX === '1') console.log(`[email] Mailjet sandbox accepted "${email.subject}"`);
}

export async function processEmailMessage(msg: EmailMessage, env: Env): Promise<void> {
  const email = await buildEmail(msg, env);
  if (!email) return;
  if (!env.MAILJET_API_KEY || !env.MAILJET_SECRET_KEY) {
    // Never log the body: account links carry bearer tokens.
    console.warn(`[email] Mailjet not configured; ${msg.type} email not sent`);
    return;
  }
  await sendViaMailjet(env, email);
}

/** Mailjet refused this message itself (e.g. an invalid address): sending it again cannot succeed. */
export class MailjetRejected extends Error {
  constructor(readonly status: number) {
    super(`Mailjet rejected the message (${status})`);
  }
}

/**
 * A 4xx is about the message, so a retry gets the same answer, except a rate
 * limit (429), a timeout (408) and our own credentials (401/403): those may
 * pass on the next try, or once the key is fixed.
 */
function isPermanentRejection(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
}

/** Mailjet normally answers in well under a second; past this the send is retried. */
const MAILJET_TIMEOUT_MS = 10_000;

/**
 * Queue delivery is at-least-once: a message whose send succeeded can still
 * come back (the consumer stopped before acking). Its id is recorded once
 * sent, and a redelivery with a recorded id is acked without sending again.
 */
async function alreadySent(env: Env, id: string): Promise<boolean> {
  try {
    const [row] = await createDb(env.DB).select({ id: emailSent.messageId }).from(emailSent).where(eq(emailSent.messageId, id)).limit(1);
    return !!row;
  } catch {
    return false; // Bookkeeping only: a failed lookup never blocks a send.
  }
}

async function markSent(env: Env, id: string): Promise<void> {
  try {
    await createDb(env.DB).insert(emailSent).values({ messageId: id, sentAt: new Date().toISOString() }).onConflictDoNothing().run();
  } catch (e) {
    console.warn('[email] could not record a sent message', e);
  }
}

function dedupeKeyOf(body: EmailMessage | undefined): string | null {
  return body && 'dedupe_key' in body && typeof body.dedupe_key === 'string' && body.dedupe_key ? `key:${body.dedupe_key}` : null;
}

export async function handleEmailQueue(batch: MessageBatch<EmailMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    try {
      // A dedupe key also catches the same notice enqueued twice, not only a redelivery.
      const dedupeKey = dedupeKeyOf(message.body);
      const key = dedupeKey ?? message.id;
      if ((dedupeKey || message.attempts > 1) && (await alreadySent(env, key))) {
        message.ack();
        continue;
      }
      await processEmailMessage(message.body, env);
      await markSent(env, key);
      message.ack();
    } catch (error) {
      // Neither the payload (tokens, message text) nor the address is logged.
      console.error(`[email] failed to send ${message.body?.type ?? 'unknown'} email`, error);
      if (error instanceof MailjetRejected) message.ack();
      else message.retry();
    }
  }
}
