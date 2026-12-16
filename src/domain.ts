import { z } from 'zod';

export const INTENTS = ['order', 'question', 'complaint', 'return', 'partnership', 'spam', 'other'] as const;
export type Intent = (typeof INTENTS)[number];
export const INTENT_RU: Record<Intent, string> = {
  order: 'Заказ',
  question: 'Вопрос',
  complaint: 'Жалоба',
  return: 'Возврат / обмен',
  partnership: 'Сотрудничество',
  spam: 'Спам',
  other: 'Другое',
};

export const URGENCIES = ['high', 'normal', 'low'] as const;
export type Urgency = (typeof URGENCIES)[number];
export const URGENCY_RU: Record<Urgency, string> = {
  high: 'Срочно',
  normal: 'Обычная',
  low: 'Не срочно',
};

/** What the model may report as missing. Contact details are checked in code, not by the model. */
export const MISSING_FIELDS = ['items', 'quantity', 'order_number', 'details'] as const;
export type MissingField = (typeof MISSING_FIELDS)[number];

export const STATUSES = ['new', 'in_progress', 'done', 'rejected'] as const;
export type Status = (typeof STATUSES)[number];
export const STATUS_RU: Record<Status, string> = {
  new: 'Новая',
  in_progress: 'В работе',
  done: 'Закрыта',
  rejected: 'Отклонена',
};

/** Models sometimes answer "" or "null" instead of null. Treat both as null. */
const emptyToNull = (v: unknown) =>
  typeof v === 'string' && (v.trim() === '' || v.trim().toLowerCase() === 'null') ? null : v;
const optText = z.preprocess(emptyToNull, z.string().trim().nullable());
const optNumber = z.preprocess((v) => {
  if (typeof v === 'string') {
    const t = v.replace(/\s/g, '').replace(',', '.');
    if (t === '' || t.toLowerCase() === 'null') return null;
    return /^\d+(\.\d+)?$/.test(t) ? Number(t) : v;
  }
  return v === 0 ? null : v;
}, z.number().nonnegative().nullable());

export const ItemSchema = z.object({
  name: z.string().trim().min(1),
  quantity: optNumber,
  unit: optText,
});
export type Item = z.infer<typeof ItemSchema>;

export const ExtractionSchema = z.object({
  intent: z.enum(INTENTS),
  customer_name: optText,
  company: optText,
  phone: optText,
  email: optText,
  city: optText,
  items: z.array(ItemSchema),
  budget_rub: optNumber,
  deadline_date: z.preprocess(emptyToNull, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable()),
  deadline_text: optText,
  order_number: optText,
  urgency: z.enum(URGENCIES),
  summary: z.string().trim().min(1),
  missing: z.array(z.enum(MISSING_FIELDS)),
  clarifying_question: optText,
  transcript: optText,
});
export type Extraction = z.infer<typeof ExtractionSchema>;

/** A saved request: one row in the «Заявки» sheet. */
export interface RequestRecord {
  id: number;
  createdAt: string;
  updatedAt: string;
  status: Status;
  intent: Intent;
  urgency: Urgency;
  customerName: string | null;
  company: string | null;
  phone: string | null;
  email: string | null;
  telegram: string | null;
  city: string | null;
  items: string;
  budgetRub: number | null;
  /** YYYY-MM-DD when the deadline could be computed exactly. */
  deadlineDate: string | null;
  /** The deadline in the customer's words. */
  deadlineText: string | null;
  orderNumber: string | null;
  summary: string;
  source: 'text' | 'voice';
  rawText: string;
  needsReview: string | null;
  chatId: number;
}

export type NewRequest = Omit<RequestRecord, 'id'>;

export type SessionState = 'idle' | 'awaiting_info' | 'awaiting_contact' | 'awaiting_confirm';

/** Per-chat dialog state (draft of the request being collected + rate limit counters). */
export interface Session {
  chatId: number;
  state: SessionState;
  draft: Extraction | null;
  sourceText: string;
  source: 'text' | 'voice';
  rounds: number;
  /** Phone shared with the «Отправить номер» button (it is not in the text, so it bypasses the text check). */
  contactPhone: string | null;
  /** The customer agreed to be contacted in Telegram without a phone. */
  contactInTelegram: boolean;
  rlWindowStart: number;
  rlCount: number;
  lastUpdateId: number;
  updatedAt: string;
}

export function emptySession(chatId: number): Session {
  return {
    chatId,
    state: 'idle',
    draft: null,
    sourceText: '',
    source: 'text',
    rounds: 0,
    contactPhone: null,
    contactInTelegram: false,
    rlWindowStart: 0,
    rlCount: 0,
    lastUpdateId: 0,
    updatedAt: '',
  };
}

/** Clears the dialog part of a session in place, keeps rate limit counters and the last update id. */
export function resetDialog(s: Session): void {
  const keep = { rlWindowStart: s.rlWindowStart, rlCount: s.rlCount, lastUpdateId: s.lastUpdateId };
  Object.assign(s, emptySession(s.chatId), keep);
}
