import type { Config } from './config.js';
import { STATUS_RU, resetDialog, type NewRequest, type RequestRecord, type Session, type Status } from './domain.js';
import { LlmError, type ExtractOutput, type Extractor } from './llm.js';
import { findContacts, guardExtraction, mergeExtraction, normalizePhone } from './normalize.js';
import type { Store } from './store.js';
import { escapeHtml, type TelegramApi, type TgCallbackQuery, type TgFileRef, type TgMessage, type TgUpdate, type TgUser } from './telegram.js';
import {
  CLARIFY_BUTTONS,
  DRAFT_BUTTONS,
  MISSING_RU,
  T,
  acceptedText,
  clarifyingQuestion,
  clientStatusText,
  draftCard,
  fallbackAcceptedText,
  greeting,
  itemsLine,
  managerButtons,
  managerCard,
  statusList,
} from './texts.js';
import { isoDate, stamp } from './time.js';

export type BotConfig = Pick<
  Config,
  'managerChatId' | 'showManagerView' | 'companyName' | 'timeZone' | 'rateLimitPerHour' | 'maxVoiceSeconds' | 'publicSheetUrl'
>;

export interface BotDeps {
  tg: TelegramApi;
  store: Store;
  extractor: Extractor;
  config: BotConfig;
  now?: () => Date;
}

/** How many clarifying questions the bot may ask before it offers to send the request as is. */
export const MAX_ROUNDS = 2;
const MAX_SOURCE_CHARS = 6000;

const NEXT_STATUS: Record<string, Status> = { take: 'in_progress', done: 'done', spam: 'rejected' };
const ALLOWED_MOVES: Record<Status, Status[]> = {
  new: ['in_progress', 'done', 'rejected'],
  in_progress: ['done', 'rejected'],
  done: [],
  rejected: [],
};

const LLM_KIND_RU: Record<string, string> = {
  rate_limit: 'исчерпан лимит запросов к модели',
  unavailable: 'модель недоступна',
  invalid_output: 'модель вернула некорректный ответ',
  blocked: 'модель отказалась отвечать',
  bad_request: 'ошибка запроса к модели',
  download: 'не удалось скачать голосовое',
};

const AUDIO_MIME: Record<string, string> = { 'audio/mpeg': 'audio/mp3', 'audio/x-wav': 'audio/wav', 'audio/x-flac': 'audio/flac' };

const fullName = (u: TgUser) => [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || null;
const tgHandle = (u: TgUser) => (u.username ? `@${u.username}` : null);

export class IntakeBot {
  constructor(private readonly d: BotDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }
  private stamp(): string {
    return stamp(this.now(), this.d.config.timeZone);
  }
  private send(chatId: number, html: string, replyMarkup?: Parameters<TelegramApi['sendMessage']>[2]) {
    return this.d.tg.sendMessage(chatId, html, replyMarkup);
  }

  private async log(chatId: number | null, event: string, details?: Record<string, unknown>): Promise<void> {
    console.log(JSON.stringify({ event, chatId, ...details }));
    try {
      await this.d.store.log({ at: this.stamp(), chatId, event, ...(details ? { details } : {}) });
    } catch (err) {
      console.error(JSON.stringify({ event: 'log_failed', message: (err as Error).message }));
    }
  }

  private async reportError(chatId: number, err: unknown): Promise<void> {
    await this.log(chatId, 'error', { message: String((err as Error)?.message ?? err).slice(0, 500) });
    await this.d.tg.sendMessage(chatId, T.error).catch(() => undefined);
  }

  /** Entry point: one Telegram update. Never throws for a customer-facing problem. */
  async handleUpdate(u: TgUpdate): Promise<void> {
    if (u.callback_query) return this.onCallback(u.callback_query, u.update_id);
    const m = u.message;
    if (!m?.from || m.from.is_bot || m.chat.type !== 'private') return;
    await this.withSession(m.chat.id, u.update_id, (s) => this.onMessage(m, m.from as TgUser, s));
  }

  private async withSession(chatId: number, updateId: number, fn: (s: Session) => Promise<void>): Promise<void> {
    let s: Session;
    try {
      s = await this.d.store.getSession(chatId);
    } catch (err) {
      return this.reportError(chatId, err);
    }
    if (updateId <= s.lastUpdateId) return; // Telegram re-sent an update that was already handled
    s.lastUpdateId = updateId;
    try {
      await fn(s);
    } catch (err) {
      await this.reportError(chatId, err);
    } finally {
      s.updatedAt = this.stamp();
      await this.d.store.saveSession(s).catch((err) => this.log(chatId, 'session_save_failed', { message: String(err?.message) }));
    }
  }

  // ---------- messages ----------

  private async onMessage(m: TgMessage, from: TgUser, s: Session): Promise<void> {
    const chatId = m.chat.id;
    if (m.text?.startsWith('/')) return this.onCommand(m.text, chatId, s);
    if (m.contact) return this.onContact(m, from, s);
    const audio = m.voice ?? m.audio ?? (m.document?.mime_type?.startsWith('audio/') ? m.document : undefined);
    if (audio) return this.onVoice(m, from, s, audio);
    const text = (m.text ?? m.caption ?? '').trim();
    if (!text) {
      await this.send(chatId, this.voiceOn() ? T.unsupported : T.unsupportedTextOnly);
      return;
    }
    if (s.state === 'awaiting_contact' && s.draft) {
      if (text === T.noPhoneButton) {
        s.contactInTelegram = true;
        await this.send(chatId, T.contactSaved, { replyMarkup: { remove_keyboard: true } });
        return this.proceed(chatId, from, s);
      }
      // A bare phone or e-mail does not need the model.
      const c = findContacts(text);
      const rest = text
        .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '')
        .replace(/\+?\d[\d\s\-().]{7,}\d/g, '')
        .replace(/[^\p{L}]/gu, '');
      if ((c.phones.length || c.emails.length) && rest.length <= 12) {
        s.draft.phone ??= c.phones[0] ?? null;
        s.draft.email ??= c.emails[0] ?? null;
        s.sourceText = `${s.sourceText}\n${text}`.slice(-MAX_SOURCE_CHARS);
        await this.send(chatId, T.contactSaved, { replyMarkup: { remove_keyboard: true } });
        return this.proceed(chatId, from, s);
      }
    }
    if (!this.takeRateSlot(chatId, s)) return this.rateLimited(chatId, s);
    return this.extractAndContinue(chatId, from, s, { text }, 'text', m.message_id);
  }

  private async onCommand(text: string, chatId: number, s: Session): Promise<void> {
    const cmd = (text.split(/[\s@]/)[0] ?? '').toLowerCase();
    if (cmd === '/start' || cmd === '/help') {
      if (cmd === '/start') resetDialog(s);
      await this.send(chatId, greeting({ ...this.d.config, voice: this.voiceOn() }), {
        replyMarkup: { remove_keyboard: true },
      });
      return;
    }
    if (cmd === '/status') {
      await this.send(chatId, statusList(await this.d.store.listByChat(chatId, 5)));
      return;
    }
    if (cmd === '/cancel') {
      const had = s.state !== 'idle';
      resetDialog(s);
      await this.send(chatId, had ? T.cancelled : T.nothingToCancel, { replyMarkup: { remove_keyboard: true } });
      return;
    }
    await this.send(chatId, 'Не знаю такой команды. /help — как пользоваться ботом.');
  }

  private async onContact(m: TgMessage, from: TgUser, s: Session): Promise<void> {
    const chatId = m.chat.id;
    s.contactPhone = normalizePhone(m.contact?.phone_number) ?? normalizePhone(`+${m.contact?.phone_number ?? ''}`);
    if (!s.draft) {
      await this.send(chatId, `${T.contactSaved} Теперь напишите, что вам нужно.`, { replyMarkup: { remove_keyboard: true } });
      return;
    }
    await this.send(chatId, T.contactSaved, { replyMarkup: { remove_keyboard: true } });
    return this.proceed(chatId, from, s);
  }

  /** A text-only model (a local one) cannot hear voice notes. */
  private voiceOn(): boolean {
    return this.d.extractor.acceptsAudio !== false;
  }

  private async onVoice(m: TgMessage, from: TgUser, s: Session, f: TgFileRef): Promise<void> {
    const chatId = m.chat.id;
    if (!this.voiceOn()) {
      await this.send(chatId, T.voiceOff);
      return;
    }
    const max = this.d.config.maxVoiceSeconds;
    if ((f.duration ?? 0) > max || (f.file_size ?? 0) > 15 * 1024 * 1024) {
      await this.send(chatId, T.voiceTooLong(max));
      return;
    }
    if (!this.takeRateSlot(chatId, s)) return this.rateLimited(chatId, s);
    let file: { data: Buffer; filePath: string };
    try {
      file = await this.d.tg.downloadFile(f.file_id);
    } catch (err) {
      return this.saveWithoutAi(chatId, from, s, null, 'voice', m.message_id, err, 'download');
    }
    const declared = f.mime_type ?? (/\.(oga|ogg)$/i.test(file.filePath) ? 'audio/ogg' : 'audio/mpeg');
    const mimeType = AUDIO_MIME[declared] ?? declared;
    return this.extractAndContinue(chatId, from, s, { audio: { mimeType, data: file.data } }, 'voice', m.message_id);
  }

  private takeRateSlot(_chatId: number, s: Session): boolean {
    const now = this.now().getTime();
    if (now - s.rlWindowStart >= 3_600_000) {
      s.rlWindowStart = now;
      s.rlCount = 0;
    }
    if (s.rlCount >= this.d.config.rateLimitPerHour) return false;
    s.rlCount++;
    return true;
  }

  private async rateLimited(chatId: number, s: Session): Promise<void> {
    const min = Math.max(1, Math.ceil((s.rlWindowStart + 3_600_000 - this.now().getTime()) / 60_000));
    await this.log(chatId, 'rate_limited');
    await this.send(chatId, T.rateLimited(min));
  }

  /** Runs the model on a new message, merges it into the draft and decides what to ask next. */
  private async extractAndContinue(
    chatId: number,
    from: TgUser,
    s: Session,
    input: { text?: string; audio?: { mimeType: string; data: Buffer } },
    source: 'text' | 'voice',
    messageId: number,
  ): Promise<void> {
    await this.d.tg.typing(chatId);
    const previous = s.state === 'idle' ? null : s.draft;
    if (!previous) resetDialog(s);
    let out: ExtractOutput;
    try {
      out = await this.d.extractor.extract({
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.audio ? { audio: input.audio } : {}),
        previous,
        now: this.now(),
        timeZone: this.d.config.timeZone,
      });
    } catch (err) {
      return this.saveWithoutAi(chatId, from, s, input.text ?? null, source, messageId, err);
    }

    const piece = input.text ?? out.data.transcript ?? '';
    s.sourceText = [s.sourceText, piece].filter(Boolean).join('\n').slice(-MAX_SOURCE_CHARS);
    if (source === 'voice') s.source = 'voice';
    const merged = mergeExtraction(previous, out.data);
    if (previous && merged.intent === 'spam') merged.intent = previous.intent;
    const { data, dropped } = guardExtraction(merged, s.sourceText, isoDate(this.now(), this.d.config.timeZone));
    s.draft = data;
    await this.log(chatId, 'extracted', {
      model: out.model,
      latencyMs: out.latencyMs,
      attempts: out.attempts,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
      source,
      intent: data.intent,
      missing: data.missing,
      dropped: dropped.map((x) => x.split(':')[0]),
    });

    if (data.intent === 'spam') {
      resetDialog(s);
      await this.send(chatId, T.spam);
      return;
    }
    if (data.missing.length && s.rounds < MAX_ROUNDS) {
      s.rounds++;
      s.state = 'awaiting_info';
      const heard = source === 'voice' && out.data.transcript ? `🎙 <i>${escapeHtml(out.data.transcript)}</i>\n\n` : '';
      await this.send(chatId, heard + escapeHtml(clarifyingQuestion(data)), { replyMarkup: { inline_keyboard: CLARIFY_BUTTONS } });
      return;
    }
    return this.proceed(chatId, from, s);
  }

  /** The content is collected: ask for a way to contact if there is none, then show the card. */
  private async proceed(chatId: number, from: TgUser, s: Session): Promise<void> {
    const d = s.draft;
    if (!d) return;
    const hasContact = Boolean(d.phone || d.email || s.contactPhone || from.username || s.contactInTelegram);
    if (!hasContact) {
      s.state = 'awaiting_contact';
      await this.send(chatId, T.askContact, {
        replyMarkup: {
          keyboard: [[{ text: T.contactButton, request_contact: true }], [{ text: T.noPhoneButton }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      });
      return;
    }
    s.state = 'awaiting_confirm';
    await this.send(chatId, draftCard(d, this.cardContact(from, s), s.source), {
      replyMarkup: { inline_keyboard: DRAFT_BUTTONS },
    });
  }

  private cardContact(from: TgUser, s: Session) {
    return { telegram: tgHandle(from), contactPhone: s.contactPhone, contactInTelegram: s.contactInTelegram };
  }

  private toRequest(s: Session, from: TgUser, chatId: number): NewRequest {
    const d = s.draft;
    if (!d) throw new Error('Нет черновика заявки');
    const now = this.stamp();
    return {
      createdAt: now,
      updatedAt: now,
      status: 'new',
      intent: d.intent,
      urgency: d.urgency,
      customerName: d.customer_name ?? fullName(from),
      company: d.company,
      phone: d.phone ?? s.contactPhone,
      email: d.email,
      telegram: tgHandle(from),
      city: d.city,
      items: itemsLine(d.items),
      budgetRub: d.budget_rub,
      deadlineDate: d.deadline_date,
      deadlineText: d.deadline_text,
      orderNumber: d.order_number,
      summary: d.summary,
      source: s.source,
      rawText: s.sourceText.slice(0, 5000),
      needsReview: d.missing.length ? `Не хватает: ${d.missing.map((m) => MISSING_RU[m]).join(', ')}` : null,
      chatId,
    };
  }

  /** The model failed: save what we have so the request is not lost, and let a person read it. */
  private async saveWithoutAi(
    chatId: number,
    from: TgUser,
    s: Session,
    text: string | null,
    source: 'text' | 'voice',
    messageId: number,
    err: unknown,
    kindOverride?: string,
  ): Promise<void> {
    const kind = kindOverride ?? (err instanceof LlmError ? err.kind : 'unavailable');
    await this.log(chatId, 'llm_failed', { kind, message: String((err as Error)?.message ?? err).slice(0, 300) });
    const d = s.draft;
    const piece = text ?? (source === 'voice' ? '(голосовое сообщение, расшифровать не удалось)' : '');
    const raw = [s.sourceText, piece].filter(Boolean).join('\n');
    const found = findContacts(raw);
    const now = this.stamp();
    const rec = await this.d.store.createRequest({
      createdAt: now,
      updatedAt: now,
      status: 'new',
      intent: d?.intent ?? 'other',
      urgency: d?.urgency ?? 'normal',
      customerName: d?.customer_name ?? fullName(from),
      company: d?.company ?? null,
      phone: d?.phone ?? s.contactPhone ?? found.phones[0] ?? null,
      email: d?.email ?? found.emails[0] ?? null,
      telegram: tgHandle(from),
      city: d?.city ?? null,
      items: d ? itemsLine(d.items) : '',
      budgetRub: d?.budget_rub ?? null,
      deadlineDate: d?.deadline_date ?? null,
      deadlineText: d?.deadline_text ?? null,
      orderNumber: d?.order_number ?? null,
      summary: d?.summary ?? (raw.length > 200 ? `${raw.slice(0, 197)}...` : raw),
      source: source === 'voice' || s.source === 'voice' ? 'voice' : 'text',
      rawText: raw.slice(0, 5000),
      needsReview: `ИИ не обработал сообщение: ${LLM_KIND_RU[kind] ?? kind}. Прочитайте текст обращения.`,
      chatId,
    });
    await this.send(chatId, fallbackAcceptedText(rec.id), { replyMarkup: { remove_keyboard: true } });
    await this.log(chatId, 'request_created', { id: rec.id, intent: rec.intent, withoutAi: true });
    await this.notifyManager(rec, source === 'voice' ? { fromChatId: chatId, messageId } : null);
    resetDialog(s);
  }

  private async notifyManager(rec: RequestRecord, forward: { fromChatId: number; messageId: number } | null): Promise<void> {
    const { managerChatId, showManagerView } = this.d.config;
    const markup = { inline_keyboard: managerButtons(rec) };
    if (managerChatId !== null) {
      try {
        await this.send(managerChatId, managerCard(rec), { replyMarkup: markup });
        if (forward) await this.d.tg.forwardMessage(managerChatId, forward.fromChatId, forward.messageId);
      } catch (err) {
        await this.log(rec.chatId, 'manager_notify_failed', { id: rec.id, message: String((err as Error)?.message) });
      }
    }
    if (showManagerView && rec.chatId !== managerChatId) {
      await this.send(rec.chatId, T.managerViewHeader);
      await this.send(rec.chatId, managerCard(rec), { replyMarkup: markup });
    }
  }

  // ---------- buttons ----------

  private async onCallback(cb: TgCallbackQuery, updateId: number): Promise<void> {
    const data = cb.data ?? '';
    const msg = cb.message;
    if (!msg) {
      await this.d.tg.answerCallback(cb.id);
      return;
    }
    if (data.startsWith('m:')) {
      try {
        await this.onManagerAction(cb, msg, data);
      } catch (err) {
        await this.d.tg.answerCallback(cb.id).catch(() => undefined);
        await this.reportError(msg.chat.id, err);
      }
      return;
    }
    if (msg.chat.type !== 'private') {
      await this.d.tg.answerCallback(cb.id);
      return;
    }
    await this.withSession(msg.chat.id, updateId, (s) => this.onClientButton(cb, msg, s, data));
  }

  private async onClientButton(cb: TgCallbackQuery, msg: TgMessage, s: Session, data: string): Promise<void> {
    const chatId = msg.chat.id;
    const tg = this.d.tg;
    if (data === 'c:ok') {
      if (s.state !== 'awaiting_confirm' || !s.draft) return tg.answerCallback(cb.id, T.staleButton);
      await tg.answerCallback(cb.id);
      const rec = await this.d.store.createRequest(this.toRequest(s, cb.from, chatId));
      await tg.editMessage(chatId, msg.message_id, draftCard(s.draft, this.cardContact(cb.from, s), s.source, `✅ Отправлено: заявка №${rec.id}`));
      await this.send(chatId, acceptedText(rec));
      await this.log(chatId, 'request_created', { id: rec.id, intent: rec.intent, rounds: s.rounds, incomplete: !!rec.needsReview });
      await this.notifyManager(rec, null);
      resetDialog(s);
      return;
    }
    if (data === 'c:asis') {
      if (s.state !== 'awaiting_info' || !s.draft) return tg.answerCallback(cb.id, T.staleButton);
      await tg.answerCallback(cb.id);
      await tg.removeButtons(chatId, msg.message_id);
      s.rounds = MAX_ROUNDS;
      return this.proceed(chatId, cb.from, s);
    }
    if (data === 'c:edit') {
      if (s.state !== 'awaiting_confirm' || !s.draft) return tg.answerCallback(cb.id, T.staleButton);
      await tg.answerCallback(cb.id);
      await tg.removeButtons(chatId, msg.message_id);
      s.state = 'awaiting_info';
      await this.send(chatId, T.editPrompt);
      return;
    }
    if (data === 'c:cancel') {
      await tg.answerCallback(cb.id);
      await tg.removeButtons(chatId, msg.message_id);
      if (s.state === 'idle') return;
      resetDialog(s);
      await this.send(chatId, T.cancelled, { replyMarkup: { remove_keyboard: true } });
      return;
    }
    await tg.answerCallback(cb.id);
  }

  private async onManagerAction(cb: TgCallbackQuery, msg: TgMessage, data: string): Promise<void> {
    const tg = this.d.tg;
    const [, action, idText] = data.split(':');
    const next = NEXT_STATUS[action ?? ''];
    const id = Number(idText);
    if (!next || !Number.isInteger(id)) return tg.answerCallback(cb.id);
    const rec = await this.d.store.getRequest(id);
    if (!rec) return tg.answerCallback(cb.id, T.notFound);
    const { managerChatId, showManagerView } = this.d.config;
    const chatId = msg.chat.id;
    const allowed = (managerChatId !== null && chatId === managerChatId) || (showManagerView && chatId === rec.chatId);
    if (!allowed) return tg.answerCallback(cb.id, T.notAllowed);
    if (!ALLOWED_MOVES[rec.status].includes(next)) {
      await tg.answerCallback(cb.id, `Статус уже: ${STATUS_RU[rec.status]}`);
      await tg.editMessage(chatId, msg.message_id, managerCard(rec), { replyMarkup: { inline_keyboard: managerButtons(rec) } });
      return;
    }
    const updated = await this.d.store.updateStatus(id, next, this.stamp());
    if (!updated) return tg.answerCallback(cb.id, T.notFound);
    await tg.answerCallback(cb.id, `Статус: ${STATUS_RU[next]}`);
    await tg.editMessage(chatId, msg.message_id, managerCard(updated), { replyMarkup: { inline_keyboard: managerButtons(updated) } });
    await this.log(chatId, 'status_changed', { id, status: next, by: cb.from.id === rec.chatId ? 'client_view' : 'manager' });
    const note = clientStatusText(updated);
    if (note && updated.chatId) await this.send(updated.chatId, note).catch(() => undefined);
  }
}
