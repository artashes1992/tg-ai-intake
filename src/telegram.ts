/** Minimal Telegram Bot API client: only the methods the bot uses. */

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: string;
}

export interface TgFileRef {
  file_id: string;
  duration?: number;
  mime_type?: string;
  file_size?: number;
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
  caption?: string;
  voice?: TgFileRef;
  audio?: TgFileRef;
  photo?: unknown[];
  document?: TgFileRef;
  contact?: { phone_number: string; first_name: string; last_name?: string; user_id?: number };
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

export type ReplyMarkup =
  | { inline_keyboard: InlineButton[][] }
  | { keyboard: { text: string; request_contact?: boolean }[][]; resize_keyboard?: boolean; one_time_keyboard?: boolean }
  | { remove_keyboard: true };

export interface SendOptions {
  replyMarkup?: ReplyMarkup;
}

export interface TelegramApi {
  sendMessage(chatId: number, html: string, opts?: SendOptions): Promise<TgMessage>;
  editMessage(chatId: number, messageId: number, html: string, opts?: SendOptions): Promise<void>;
  removeButtons(chatId: number, messageId: number): Promise<void>;
  answerCallback(callbackId: string, text?: string): Promise<void>;
  typing(chatId: number): Promise<void>;
  forwardMessage(toChatId: number, fromChatId: number, messageId: number): Promise<void>;
  downloadFile(fileId: string): Promise<{ data: Buffer; filePath: string }>;
}

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = 'TelegramError';
  }
}

export class TelegramClient implements TelegramApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const resp = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await resp.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; error_code?: number };
    if (!body.ok) {
      throw new TelegramError(`${method}: ${body.description ?? `HTTP ${resp.status}`}`, body.error_code ?? resp.status);
    }
    return body.result as T;
  }

  sendMessage(chatId: number, html: string, opts: SendOptions = {}): Promise<TgMessage> {
    return this.call<TgMessage>('sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
    });
  }

  async editMessage(chatId: number, messageId: number, html: string, opts: SendOptions = {}): Promise<void> {
    try {
      await this.call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: opts.replyMarkup ?? { inline_keyboard: [] },
      });
    } catch (e) {
      // Pressing a button twice edits the message to the same text; Telegram reports it as an error.
      if (e instanceof TelegramError && /message is not modified/i.test(e.message)) return;
      throw e;
    }
  }

  async removeButtons(chatId: number, messageId: number): Promise<void> {
    await this.call('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => undefined);
  }

  async answerCallback(callbackId: string, text?: string): Promise<void> {
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, ...(text ? { text } : {}) });
  }

  async typing(chatId: number): Promise<void> {
    await this.call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined);
  }

  async forwardMessage(toChatId: number, fromChatId: number, messageId: number): Promise<void> {
    await this.call('forwardMessage', { chat_id: toChatId, from_chat_id: fromChatId, message_id: messageId });
  }

  async downloadFile(fileId: string): Promise<{ data: Buffer; filePath: string }> {
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!file.file_path) throw new TelegramError('getFile: нет file_path', 0);
    const resp = await this.fetchImpl(`https://api.telegram.org/file/bot${this.token}/${file.file_path}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) throw new TelegramError(`Скачивание файла: HTTP ${resp.status}`, resp.status);
    return { data: Buffer.from(await resp.arrayBuffer()), filePath: file.file_path };
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
