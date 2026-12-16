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
