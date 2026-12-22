import type { Extraction, Intent, MissingField } from './domain.js';

const digitsOnly = (s: string) => s.replace(/\D/g, '');

/**
 * Brings a phone number to +<digits>. Russian 8XXXXXXXXXX and bare 9XXXXXXXXX become +7.
 * Returns null for anything that is not a plausible phone number.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  const hasPlus = s.startsWith('+');
  let d = digitsOnly(s);
  if (!hasPlus) {
    if (d.length === 11 && (d.startsWith('8') || d.startsWith('7'))) d = '7' + d.slice(1);
    // 10 digits without a country code: Russian mobile (9…) or landline (3…, 4…, 8…)
    else if (d.length === 10 && /^[3489]/.test(d)) d = '7' + d;
    else if (d.length < 11) return null;
  }
  if (d.length < 10 || d.length > 15) return null;
  return '+' + d;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const e = raw.trim().toLowerCase();
  return EMAIL_RE.test(e) ? e : null;
}

const PHONE_IN_TEXT_RE = /\+?\d[\d\s\-().]{7,}\d/g;
const EMAIL_IN_TEXT_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Phones and e-mails written in a free text, already normalized. */
export function findContacts(text: string): { phones: string[]; emails: string[] } {
  const phones = new Set<string>();
  for (const m of text.match(PHONE_IN_TEXT_RE) ?? []) {
    const p = normalizePhone(m);
    if (p) phones.add(p);
  }
  const emails = new Set<string>();
  for (const m of text.match(EMAIL_IN_TEXT_RE) ?? []) {
    const e = normalizeEmail(m);
    if (e) emails.add(e);
  }
  return { phones: [...phones], emails: [...emails] };
}

/**
 * True if a short value (name, company) is really in the source text.
 * Russian words change endings («от Ивана» → «Иван»), so each word is matched by its first letters.
 */
export function looselyPresent(value: string, source: string): boolean {
  const src = source.toLowerCase().replace(/ё/g, 'е');
  const words = value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3);
  if (words.length === 0) return src.includes(value.toLowerCase());
  return words.every((w) => src.includes(w.slice(0, Math.min(4, w.length - 1))));
}

/**
 * The model's clarifying question goes to the customer as is, so it has to look like one short question.
 * On the eval set the small model twice wrote broken text there (glued words, «?» inside words,
 * several questions run together). Such a question is dropped and the bot asks a ready-made one.
 */
export function isCleanQuestion(q: string): boolean {
  const t = q.trim();
  if (t.length === 0 || t.length > 160) return false;
  const marks = t.split('?').length - 1;
  return marks === 0 || (marks === 1 && t.endsWith('?'));
}

function isRealDate(iso: string): boolean {
  const d = new Date(iso + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

const YEAR_SAID = /\b20\d\d\b|\d{1,2}[./]\d{1,2}[./]\d{2,4}|следующ[а-яё]*\s+год|через\s+год/i;

/**
 * A deadline more than ~10 months ahead although the customer named no year. Usually it is a day
 * that has already passed this year («к 10 декабря» written on 17 December) and the model moved
 * it to next year; the customer more likely made a slip, so the date is left empty.
 */
function farWithoutYear(iso: string, source: string, todayIso: string): boolean {
  const days = (Date.parse(iso + 'T00:00:00Z') - Date.parse(todayIso + 'T00:00:00Z')) / 86_400_000;
  return days > 300 && !YEAR_SAID.test(source);
}

export interface Guarded {
  data: Extraction;
  /** Values the model returned that are not supported by the source text; they were removed. */
  dropped: string[];
}

/**
 * Deterministic checks after the model: normalize contacts and remove values the model could
 * not have taken from the text (a phone or e-mail that is not in the message, a past deadline,
 * a date moved to next year although no year was named), and bring the list of what is missing
 * in line with the prompt rules (`fixMissing`).
 * `source` is everything the customer wrote (or the transcript of a voice message).
 */
export function guardExtraction(ex: Extraction, source: string, todayIso: string): Guarded {
  const data: Extraction = { ...ex, items: ex.items.map((i) => ({ ...i })), missing: [...ex.missing] };
  const dropped: string[] = [];
  const found = findContacts(source);

  if (data.phone) {
    const p = normalizePhone(data.phone);
    if (p && found.phones.includes(p)) data.phone = p;
    else {
      dropped.push(`phone:${data.phone}`);
      data.phone = null;
    }
  }
  if (!data.phone && found.phones.length > 0) data.phone = found.phones[0] ?? null;

  if (data.email) {
    const e = normalizeEmail(data.email);
    if (e && found.emails.includes(e)) data.email = e;
    else {
      dropped.push(`email:${data.email}`);
      data.email = null;
    }
  }
  if (!data.email && found.emails.length > 0) data.email = found.emails[0] ?? null;

  for (const key of ['customer_name', 'company'] as const) {
    const v = data[key];
    if (v && !looselyPresent(v, source)) {
      dropped.push(`${key}:${v}`);
      data[key] = null;
    }
  }

  const d = data.deadline_date;
  if (d && (!isRealDate(d) || d < todayIso || farWithoutYear(d, source, todayIso))) {
    dropped.push(`deadline_date:${data.deadline_date}`);
    data.deadline_date = null;
  }
  if (data.budget_rub !== null && data.budget_rub > 1e10) {
    dropped.push(`budget_rub:${data.budget_rub}`);
    data.budget_rub = null;
  }
  data.items = data.items.filter((i) => i.name.trim().length > 0);
  const missing = fixMissing(data);
  if (missing.join() !== data.missing.join()) {
    for (const m of data.missing) if (!missing.includes(m)) dropped.push(`missing:${m}`);
    data.missing = missing;
    // the model's question was about the old list; the bot asks its own question about what is left
    data.clarifying_question = null;
  }
  if (data.clarifying_question && !isCleanQuestion(data.clarifying_question)) {
    dropped.push(`clarifying_question:${data.clarifying_question.slice(0, 80)}`);
    data.clarifying_question = null;
  }
  return { data, dropped };
}

/** Which `missing` keys rule 14 of the prompt allows for each intent. An order number also makes sense for a question. */
const MISSING_FOR: Record<MissingField, readonly Intent[]> = {
  items: ['order', 'question'],
  quantity: ['order'],
  order_number: ['question', 'complaint', 'return'],
  details: ['order', 'question', 'complaint', 'return', 'partnership', 'other'],
};

/**
 * Brings `missing` in line with rule 14 of the prompt and with the fields the model filled; the bot asks a
 * clarifying question only while `missing` is not empty. Found by the eval of qwen3.5:9b: the local model
 * asked needless questions in 26 of 74 requests, e.g. what a complaint was about although it named the order.
 * - A complaint or a return with an order number can be taken into work; without one, the number is what is missing.
 * - Other intents keep only the keys allowed for them, without an order number already given
 *   and without the quantity when every item has one.
 */
export function fixMissing(d: Extraction): MissingField[] {
  if (d.intent === 'complaint' || d.intent === 'return') {
    if (d.order_number) return [];
    return [...new Set(d.missing.map((m): MissingField => (m === 'items' || m === 'quantity' ? 'order_number' : m)))];
  }
  return d.missing.filter(
    (m) =>
      MISSING_FOR[m].includes(d.intent) &&
      !(m === 'order_number' && d.order_number) &&
      !(m === 'quantity' && d.items.length > 0 && d.items.every((i) => i.quantity !== null)),
  );
}

/** Merge a new extraction into the draft: new non-empty values win, old ones are kept otherwise. */
export function mergeExtraction(prev: Extraction | null, next: Extraction): Extraction {
  if (!prev) return next;
  const pick = <T>(a: T | null, b: T | null): T | null => (b !== null && b !== undefined ? b : a);
  return {
    ...next,
    intent: next.intent === 'other' && prev.intent !== 'other' ? prev.intent : next.intent,
    customer_name: pick(prev.customer_name, next.customer_name),
    company: pick(prev.company, next.company),
    phone: pick(prev.phone, next.phone),
    email: pick(prev.email, next.email),
    city: pick(prev.city, next.city),
    items: next.items.length > 0 ? next.items : prev.items,
    budget_rub: pick(prev.budget_rub, next.budget_rub),
    deadline_date: pick(prev.deadline_date, next.deadline_date),
    deadline_text: pick(prev.deadline_text, next.deadline_text),
    order_number: pick(prev.order_number, next.order_number),
    urgency: next.urgency === 'normal' ? prev.urgency : next.urgency,
    transcript: next.transcript ?? prev.transcript,
  };
}
