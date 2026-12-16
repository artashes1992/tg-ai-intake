/** Masking of personal data for a table that other people can see. */
import { normalizePhone } from './normalize.js';

export function maskPhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (d.length < 6) return '***';
  return `+${d.slice(0, 1)} *** ***-**-${d.slice(-2)}`;
}

export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at < 1) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

export function maskTelegram(username: string): string {
  const u = username.replace(/^@/, '');
  return u.length <= 2 ? '@***' : `@${u.slice(0, 2)}***`;
}

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE_RE = /\+?\d[\d\s\-().]{7,}\d/g;

/** Masks phones and e-mails inside a free text (summary, original message). */
export function maskText(text: string): string {
  return text
    .replace(EMAIL_RE, (m) => maskEmail(m))
    .replace(PHONE_RE, (m) => {
      const p = normalizePhone(m);
      return p ? maskPhone(p) : m;
    });
}

/**
 * Hides the words of the client's name after the first one inside free text, inflected forms included
 * («Смирнова» → «С.», «Смирновой» → «С.»), the same way maskName does in the «Клиент» column.
 */
export function maskNameIn(text: string, name: string | null): string {
  if (!name) return text;
  const [, ...rest] = name.trim().split(/\s+/);
  let out = text;
  for (const raw of rest) {
    const word = raw.replace(/[^\p{L}-]/gu, '');
    if (word.length < 3) continue;
    const stem = word.slice(0, Math.max(3, word.length - 2)).replace(/[-]/g, '\\-');
    out = out.replace(new RegExp(`(?<!\\p{L})${stem}[\\p{L}-]*`, 'giu'), `${word.charAt(0).toUpperCase()}.`);
  }
  return out;
}

