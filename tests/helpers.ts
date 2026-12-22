import type { Extraction } from '../src/domain.js';
import type { ExtractInput, ExtractOutput, Extractor } from '../src/llm.js';
import type { SendOptions, TelegramApi, TgMessage, TgUpdate, TgUser } from '../src/telegram.js';
import type { BotConfig } from '../src/flow.js';

export function ex(p: Partial<Extraction> = {}): Extraction {
  return {
    intent: 'order',
    customer_name: null,
    company: null,
    phone: null,
    email: null,
    city: null,
    items: [],
    budget_rub: null,
    deadline_date: null,
    deadline_text: null,
    order_number: null,
    urgency: 'normal',
    summary: 'Заявка клиента',
    missing: [],
    clarifying_question: null,
    transcript: null,
    ...p,
  };
}

export class FakeExtractor implements Extractor {
  calls: ExtractInput[] = [];
  acceptsAudio?: boolean;
  constructor(public queue: (Extraction | Error)[] = []) {}
  async extract(input: ExtractInput): Promise<ExtractOutput> {
    this.calls.push(input);
    const next = this.queue.shift();
    if (!next) throw new Error('FakeExtractor: очередь пуста');
    if (next instanceof Error) throw next;
    return { data: next, model: 'fake', latencyMs: 1, attempts: 1, inputTokens: 10, outputTokens: 5 };
  }
}

export interface Sent {
  chatId: number;
  html: string;
  opts?: SendOptions;
  messageId: number;
}

export class FakeTelegram implements TelegramApi {
  sent: Sent[] = [];
  edits: { chatId: number; messageId: number; html: string; opts?: SendOptions }[] = [];
  answers: { id: string; text?: string }[] = [];
  removed: number[] = [];
  forwards: { to: number; from: number; messageId: number }[] = [];
  private nextId = 1000;

  async sendMessage(chatId: number, html: string, opts?: SendOptions): Promise<TgMessage> {
    const messageId = this.nextId++;
    this.sent.push({ chatId, html, ...(opts ? { opts } : {}), messageId });
    return { message_id: messageId, chat: { id: chatId, type: 'private' }, date: 0, text: html };
  }
  async editMessage(chatId: number, messageId: number, html: string, opts?: SendOptions): Promise<void> {
    this.edits.push({ chatId, messageId, html, ...(opts ? { opts } : {}) });
  }
  async removeButtons(_chatId: number, messageId: number): Promise<void> {
    this.removed.push(messageId);
  }
  async answerCallback(id: string, text?: string): Promise<void> {
    this.answers.push({ id, ...(text ? { text } : {}) });
  }
  async typing(): Promise<void> {}
  async forwardMessage(to: number, from: number, messageId: number): Promise<void> {
    this.forwards.push({ to, from, messageId });
  }
  async downloadFile(): Promise<{ data: Buffer; filePath: string }> {
    return { data: Buffer.from('OggS-fake'), filePath: 'voice/file_1.oga' };
  }
  last(): Sent {
    const s = this.sent.at(-1);
    if (!s) throw new Error('ничего не отправлено');
    return s;
  }
  texts(): string[] {
    return this.sent.map((s) => s.html);
  }
}

export const USER: TgUser = { id: 501, first_name: 'Анна', username: 'anna_test' };
export const USER_NO_NICK: TgUser = { id: 502, first_name: 'Олег' };

let updateId = 1;
export const nextUpdateId = () => updateId++;

export function textUpdate(text: string, from: TgUser = USER): TgUpdate {
  return {
    update_id: nextUpdateId(),
    message: { message_id: nextUpdateId(), from, chat: { id: from.id, type: 'private' }, date: 0, text },
  };
}

export function messageUpdate(msg: Partial<TgMessage>, from: TgUser = USER): TgUpdate {
  return {
    update_id: nextUpdateId(),
    message: { message_id: nextUpdateId(), from, chat: { id: from.id, type: 'private' }, date: 0, ...msg },
  };
}

export function buttonUpdate(data: string, messageId: number, from: TgUser = USER, chatId = from.id): TgUpdate {
  return {
    update_id: nextUpdateId(),
    callback_query: {
      id: `cb${nextUpdateId()}`,
      from,
      data,
      message: { message_id: messageId, chat: { id: chatId, type: chatId < 0 ? 'group' : 'private' }, date: 0 },
    },
  };
}

export const CONFIG: BotConfig = {
  managerChatId: null,
  showManagerView: true,
  companyName: 'ООО «Тест»',
  timeZone: 'Europe/Moscow',
  rateLimitPerHour: 20,
  maxVoiceSeconds: 120,
  publicSheetUrl: null,
};

/** Thursday 17 Dec 2026, 12:00 in Moscow. */
export const NOW = new Date('2026-12-17T09:00:00Z');
