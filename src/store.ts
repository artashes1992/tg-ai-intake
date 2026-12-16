import {
  emptySession,
  ExtractionSchema,
  INTENT_RU,
  STATUS_RU,
  URGENCY_RU,
  type Intent,
  type NewRequest,
  type RequestRecord,
  type Session,
  type Status,
  type Urgency,
} from './domain.js';
import { maskEmail, maskNameIn, maskPhone, maskTelegram, maskText } from './pii.js';
import type { Cell, SheetsClient } from './sheets.js';

export interface LogEvent {
  at: string;
  chatId: number | null;
  event: string;
  details?: Record<string, unknown>;
}

export interface Store {
  getSession(chatId: number): Promise<Session>;
  saveSession(s: Session): Promise<void>;
  createRequest(r: NewRequest): Promise<RequestRecord>;
  getRequest(id: number): Promise<RequestRecord | null>;
  updateStatus(id: number, status: Status, at: string): Promise<RequestRecord | null>;
  listByChat(chatId: number, limit: number): Promise<RequestRecord[]>;
  listAll(): Promise<RequestRecord[]>;
  log(e: LogEvent): Promise<void>;
}

// ---------- In-memory store (tests, local runs) ----------

export class MemoryStore implements Store {
  sessions = new Map<number, Session>();
  requests: RequestRecord[] = [];
  events: LogEvent[] = [];

  async getSession(chatId: number): Promise<Session> {
    const s = this.sessions.get(chatId);
    return s ? structuredClone(s) : emptySession(chatId);
  }
  async saveSession(s: Session): Promise<void> {
    this.sessions.set(s.chatId, structuredClone(s));
  }
  async createRequest(r: NewRequest): Promise<RequestRecord> {
    const rec = { ...r, id: this.requests.reduce((m, x) => Math.max(m, x.id), 0) + 1 };
    this.requests.push(rec);
    return { ...rec };
  }
  async getRequest(id: number): Promise<RequestRecord | null> {
    const r = this.requests.find((x) => x.id === id);
    return r ? { ...r } : null;
  }
  async updateStatus(id: number, status: Status, at: string): Promise<RequestRecord | null> {
    const r = this.requests.find((x) => x.id === id);
    if (!r) return null;
    r.status = status;
    r.updatedAt = at;
    return { ...r };
  }
  async listByChat(chatId: number, limit: number): Promise<RequestRecord[]> {
    return this.requests.filter((r) => r.chatId === chatId).slice(-limit).reverse().map((r) => ({ ...r }));
  }
  async listAll(): Promise<RequestRecord[]> {
    return this.requests.map((r) => ({ ...r }));
  }
  async log(e: LogEvent): Promise<void> {
    this.events.push(e);
  }
}

// ---------- Google Sheets store ----------

export const TAB_REQUESTS = 'Заявки';
export const TAB_SESSIONS = 'Диалоги';
export const TAB_LOG = 'Журнал';

export const REQUEST_HEADERS = [
  '№', 'Создана', 'Обновлена', 'Статус', 'Тип', 'Срочность', 'Клиент', 'Компания', 'Телефон', 'E-mail',
  'Telegram', 'Город', 'Что нужно', 'Бюджет, ₽', 'Срок', 'Срок словами', '№ заказа', 'Кратко', 'Канал',
  'Текст обращения', 'Проверить', 'chat_id',
] as const;
export const SESSION_HEADERS = [
  'chat_id', 'Состояние', 'Черновик (JSON)', 'Текст клиента', 'Источник', 'Уточнений', 'Телефон из Telegram',
  'Связь в Telegram', 'Начало окна лимита', 'Сообщений в окне', 'Последний update_id', 'Обновлено',
] as const;
export const LOG_HEADERS = ['Время', 'chat_id', 'Событие', 'Подробности'] as const;

const col = (n: number) => String.fromCharCode(64 + n);
const LAST_REQ_COL = col(REQUEST_HEADERS.length);
const LAST_SES_COL = col(SESSION_HEADERS.length);
const range = (tab: string, a1: string) => `'${tab}'!${a1}`;

const invert = <K extends string>(m: Record<K, string>) =>
  Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k])) as Record<string, K>;
const STATUS_BY_RU = invert(STATUS_RU);
const INTENT_BY_RU = invert(INTENT_RU);
const URGENCY_BY_RU = invert(URGENCY_RU);

const text = (v: Cell | undefined): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const num = (v: Cell | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/\s/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** «Петров Сергей» → «Петров С.» */
export function maskName(name: string): string {
  const [first, ...rest] = name.trim().split(/\s+/);
  return [first, ...rest.map((w) => `${w.slice(0, 1)}.`)].join(' ');
}

export function requestToRow(r: RequestRecord, mask: boolean): Cell[] {
  const m = <T extends string | null>(v: T, f: (x: string) => string) => (v && mask ? f(v) : v);
  return [
    r.id,
    r.createdAt,
    r.updatedAt,
    STATUS_RU[r.status],
    INTENT_RU[r.intent],
    URGENCY_RU[r.urgency],
    m(r.customerName, maskName),
    r.company,
    m(r.phone, maskPhone),
    m(r.email, maskEmail),
    m(r.telegram, maskTelegram),
    r.city,
    r.items,
    r.budgetRub,
    r.deadlineDate,
    r.deadlineText,
    r.orderNumber,
    mask ? maskText(maskNameIn(r.summary, r.customerName)) : r.summary,
    r.source === 'voice' ? 'Telegram, голос' : 'Telegram, текст',
    mask ? maskText(maskNameIn(r.rawText, r.customerName)) : r.rawText,
    r.needsReview,
    mask ? null : r.chatId,
  ];
}

export function rowToRequest(row: Cell[]): RequestRecord | null {
  const id = num(row[0]);
  if (id === null) return null;
  return {
    id,
    createdAt: text(row[1]) ?? '',
    updatedAt: text(row[2]) ?? '',
    status: STATUS_BY_RU[text(row[3]) ?? ''] ?? 'new',
    intent: (INTENT_BY_RU[text(row[4]) ?? ''] ?? 'other') as Intent,
    urgency: (URGENCY_BY_RU[text(row[5]) ?? ''] ?? 'normal') as Urgency,
    customerName: text(row[6]),
    company: text(row[7]),
    phone: text(row[8]),
    email: text(row[9]),
    telegram: text(row[10]),
    city: text(row[11]),
    items: text(row[12]) ?? '',
    budgetRub: num(row[13]),
    deadlineDate: text(row[14]),
    deadlineText: text(row[15]),
    orderNumber: text(row[16]),
    summary: text(row[17]) ?? '',
    source: text(row[18])?.includes('голос') ? 'voice' : 'text',
    rawText: text(row[19]) ?? '',
    needsReview: text(row[20]),
    chatId: num(row[21]) ?? 0,
  };
}

export function sessionToRow(s: Session): Cell[] {
  return [
    s.chatId,
    s.state,
    s.draft ? JSON.stringify(s.draft) : null,
    s.sourceText || null,
    s.source,
    s.rounds,
    s.contactPhone,
    s.contactInTelegram ? 'да' : null,
    s.rlWindowStart,
    s.rlCount,
    s.lastUpdateId,
    s.updatedAt,
  ];
}

export function rowToSession(row: Cell[]): Session {
  const s = emptySession(num(row[0]) ?? 0);
  const state = text(row[1]);
  if (state === 'awaiting_info' || state === 'awaiting_contact' || state === 'awaiting_confirm') s.state = state;
  const draft = text(row[2]);
  if (draft) {
    try {
      const parsed = ExtractionSchema.safeParse(JSON.parse(draft));
      if (parsed.success) s.draft = parsed.data;
    } catch {
      /* broken draft: start over */
    }
  }
  if (!s.draft) s.state = 'idle';
  s.sourceText = text(row[3]) ?? '';
  s.source = text(row[4]) === 'voice' ? 'voice' : 'text';
  s.rounds = num(row[5]) ?? 0;
  s.contactPhone = text(row[6]);
  s.contactInTelegram = text(row[7]) === 'да';
  s.rlWindowStart = num(row[8]) ?? 0;
  s.rlCount = num(row[9]) ?? 0;
  s.lastUpdateId = num(row[10]) ?? 0;
  s.updatedAt = text(row[11]) ?? '';
  return s;
}

export interface SheetsStoreOptions {
  /** Main spreadsheet with «Заявки», «Диалоги», «Журнал». */
  sheetId: string;
  /** Optional copy of «Заявки» with personal data masked. */
  publicSheetId?: string | null;
}

/**
 * Requests, dialog state and the event log in Google Sheets.
 * Assumes updates are processed one at a time (the webhook is set with max_connections=1),
 * so a request number can be taken as max(№) + 1 without a race.
 */
export class SheetsStore implements Store {
  private sessionRows = new Map<number, number>();

  constructor(
    private readonly sheets: SheetsClient,
    private readonly opts: SheetsStoreOptions,
  ) {}

  async getSession(chatId: number): Promise<Session> {
    const rows = await this.sheets.get(this.opts.sheetId, range(TAB_SESSIONS, `A2:${LAST_SES_COL}`));
    for (let i = 0; i < rows.length; i++) {
      if (num(rows[i]?.[0]) === chatId) {
        this.sessionRows.set(chatId, i + 2);
        return rowToSession(rows[i] ?? []);
      }
    }
    return emptySession(chatId);
  }

  async saveSession(s: Session): Promise<void> {
    const row = this.sessionRows.get(s.chatId);
    if (row) {
      await this.sheets.update(this.opts.sheetId, range(TAB_SESSIONS, `A${row}:${LAST_SES_COL}${row}`), [sessionToRow(s)]);
      return;
    }
    await this.sheets.append(this.opts.sheetId, range(TAB_SESSIONS, 'A1'), [sessionToRow(s)]);
  }

  private async allRows(spreadsheetId: string): Promise<Cell[][]> {
    return this.sheets.get(spreadsheetId, range(TAB_REQUESTS, `A2:${LAST_REQ_COL}`));
  }

  async createRequest(r: NewRequest): Promise<RequestRecord> {
    const ids = await this.sheets.get(this.opts.sheetId, range(TAB_REQUESTS, 'A2:A'));
    const id = ids.reduce((m, row) => Math.max(m, num(row[0]) ?? 0), 0) + 1;
    const rec: RequestRecord = { ...r, id };
    await this.sheets.append(this.opts.sheetId, range(TAB_REQUESTS, 'A1'), [requestToRow(rec, false)]);
    if (this.opts.publicSheetId) {
      await this.sheets.append(this.opts.publicSheetId, range(TAB_REQUESTS, 'A1'), [requestToRow(rec, true)]);
    }
    return rec;
  }

  async getRequest(id: number): Promise<RequestRecord | null> {
    for (const row of await this.allRows(this.opts.sheetId)) {
      if (num(row[0]) === id) return rowToRequest(row);
    }
    return null;
  }

  private async setStatusCells(spreadsheetId: string, id: number, status: Status, at: string): Promise<boolean> {
    const ids = await this.sheets.get(spreadsheetId, range(TAB_REQUESTS, 'A2:A'));
    const idx = ids.findIndex((row) => num(row[0]) === id);
    if (idx < 0) return false;
    const n = idx + 2;
    await this.sheets.update(spreadsheetId, range(TAB_REQUESTS, `C${n}:D${n}`), [[at, STATUS_RU[status]]]);
    return true;
  }

  async updateStatus(id: number, status: Status, at: string): Promise<RequestRecord | null> {
    const rec = await this.getRequest(id);
    if (!rec) return null;
    await this.setStatusCells(this.opts.sheetId, id, status, at);
    if (this.opts.publicSheetId) await this.setStatusCells(this.opts.publicSheetId, id, status, at);
    return { ...rec, status, updatedAt: at };
  }

  async listByChat(chatId: number, limit: number): Promise<RequestRecord[]> {
    const all = (await this.allRows(this.opts.sheetId)).map(rowToRequest).filter((r): r is RequestRecord => !!r);
    return all.filter((r) => r.chatId === chatId).slice(-limit).reverse();
  }

  async listAll(): Promise<RequestRecord[]> {
    return (await this.allRows(this.opts.sheetId)).map(rowToRequest).filter((r): r is RequestRecord => !!r);
  }

  async log(e: LogEvent): Promise<void> {
    await this.sheets.append(this.opts.sheetId, range(TAB_LOG, 'A1'), [
      [e.at, e.chatId, e.event, e.details ? JSON.stringify(e.details) : null],
    ]);
  }
}
