import { beforeEach, describe, expect, it } from 'vitest';
import { IntakeBot, MAX_ROUNDS, type BotConfig } from '../src/flow.js';
import { LlmError } from '../src/llm.js';
import { MemoryStore } from '../src/store.js';
import {
  CONFIG, FakeExtractor, FakeTelegram, NOW, USER, USER_NO_NICK,
  buttonUpdate, ex, messageUpdate, textUpdate,
} from './helpers.js';

let tg: FakeTelegram;
let store: MemoryStore;
let llm: FakeExtractor;
let bot: IntakeBot;

function makeBot(config: Partial<BotConfig> = {}) {
  tg = new FakeTelegram();
  store = new MemoryStore();
  llm = new FakeExtractor();
  bot = new IntakeBot({ tg, store, extractor: llm, config: { ...CONFIG, ...config }, now: () => NOW });
}

const buttonsOf = (s: { opts?: { replyMarkup?: unknown } }) =>
  JSON.stringify((s.opts?.replyMarkup as { inline_keyboard?: unknown })?.inline_keyboard ?? []);

const ORDER_TEXT = 'Нужно 20 пачек бумаги А4 к 20 декабря, Казань, тел 8 916 123-45-67';
const order = ex({
  customer_name: null,
  phone: '89161234567',
  city: 'Казань',
  items: [{ name: 'Бумага А4', quantity: 20, unit: 'пачек' }],
  deadline_date: '2026-12-20',
  deadline_text: 'к 20 декабря',
  summary: 'Заказ 20 пачек бумаги А4 с доставкой в Казань',
});

beforeEach(() => makeBot());

describe('новая заявка', () => {
  it('полная заявка: карточка → отправка → запись, ответ клиенту и карточка менеджера', async () => {
    llm.queue.push(order);
    await bot.handleUpdate(textUpdate(ORDER_TEXT));
    const card = tg.last();
    expect(card.html).toContain('Проверьте заявку');
    expect(card.html).toContain('Бумага А4 — 20 пачек');
    expect(card.html).toContain('20.12.2026 (к 20 декабря)');
    expect(card.html).toContain('+7 916 123-45-67');
    expect(buttonsOf(card)).toContain('c:ok');
    expect(llm.calls[0]?.previous).toBeNull();

    await bot.handleUpdate(buttonUpdate('c:ok', card.messageId));
    expect(store.requests).toHaveLength(1);
    const r = store.requests[0]!;
    expect(r).toMatchObject({
      id: 1, status: 'new', intent: 'order', phone: '+79161234567', city: 'Казань', telegram: '@anna_test',
      customerName: 'Анна', items: 'Бумага А4 — 20 пачек', deadlineDate: '2026-12-20', source: 'text', needsReview: null,
      chatId: USER.id, createdAt: '2026-12-17 12:00',
    });
    expect(r.rawText).toBe(ORDER_TEXT);
    expect(tg.edits.at(-1)?.html).toContain('Отправлено: заявка №1');
    expect(tg.texts().some((t) => t.includes('Заявка №1 принята'))).toBe(true);
    const mgr = tg.last();
    expect(mgr.html).toContain('Заявка №1');
    expect(buttonsOf(mgr)).toContain('m:take:1');
    expect((await store.getSession(USER.id)).state).toBe('idle');
  });

  it('карточка менеджера уходит в MANAGER_CHAT_ID, клиенту — только подтверждение', async () => {
    makeBot({ managerChatId: -100777, showManagerView: false });
    llm.queue.push(order);
    await bot.handleUpdate(textUpdate(ORDER_TEXT));
    await bot.handleUpdate(buttonUpdate('c:ok', tg.last().messageId));
    const toManager = tg.sent.filter((s) => s.chatId === -100777);
    expect(toManager).toHaveLength(1);
    expect(toManager[0]?.html).toContain('tg://user?id=501');
    expect(tg.sent.filter((s) => s.chatId === USER.id).some((s) => s.html.includes('видит менеджер'))).toBe(false);
  });

  it('спам: вежливый ответ, заявка не создаётся', async () => {
    llm.queue.push(ex({ intent: 'spam', summary: 'Реклама' }));
    await bot.handleUpdate(textUpdate('Раскрутка каналов дёшево!!! t.me/xxx'));
    expect(tg.last().html).toContain('не заявка');
    expect(store.requests).toHaveLength(0);
    expect((await store.getSession(USER.id)).state).toBe('idle');
  });

  it('телефон, которого нет в тексте, отбрасывается', async () => {
    llm.queue.push(ex({ phone: '+79990001122', items: [{ name: 'Кофе', quantity: 2, unit: 'кг' }] }));
    await bot.handleUpdate(textUpdate('Нужно 2 кг кофе'));
    expect(tg.last().html).not.toContain('999');
    expect((await store.getSession(USER.id)).draft?.phone).toBeNull();
    expect(store.events.find((e) => e.event === 'extracted')?.details?.dropped).toEqual(['phone']);
  });
});

describe('уточнения', () => {
  it('нет количества → вопрос → ответ дополняет черновик → карточка', async () => {
    llm.queue.push(
      ex({ items: [{ name: 'Бумага А4', quantity: null, unit: null }], missing: ['quantity'], clarifying_question: 'Сколько пачек нужно?' }),
      ex({ items: [{ name: 'Бумага А4', quantity: 30, unit: 'пачек' }] }),
    );
    await bot.handleUpdate(textUpdate('Нужна бумага А4'));
    expect(tg.last().html).toBe('Сколько пачек нужно?');
    expect(buttonsOf(tg.last())).toContain('c:asis');
    await bot.handleUpdate(textUpdate('30 пачек'));
    expect(llm.calls[1]?.previous?.items[0]?.name).toBe('Бумага А4');
    expect(tg.last().html).toContain('Бумага А4 — 30 пачек');
    const s = await store.getSession(USER.id);
    expect(s.state).toBe('awaiting_confirm');
    expect(s.sourceText).toBe('Нужна бумага А4\n30 пачек');
  });

  it(`не больше ${MAX_ROUNDS} вопросов, потом карточка с пометкой и запись «Проверить»`, async () => {
    const vague = ex({ intent: 'question', missing: ['details'], summary: 'Общий вопрос' });
    llm.queue.push(vague, vague, vague);
    await bot.handleUpdate(textUpdate('Здравствуйте'));
    await bot.handleUpdate(textUpdate('Есть вопрос'));
    await bot.handleUpdate(textUpdate('Ну вопрос'));
    expect(llm.calls).toHaveLength(3);
    const card = tg.last();
    expect(card.html).toContain('Не хватает: подробности');
    await bot.handleUpdate(buttonUpdate('c:ok', card.messageId));
    expect(store.requests[0]?.needsReview).toBe('Не хватает: подробности');
  });

  it('«Отправить как есть» сразу показывает карточку', async () => {
    llm.queue.push(ex({ missing: ['quantity'], items: [{ name: 'Стулья', quantity: null, unit: null }] }));
    await bot.handleUpdate(textUpdate('Нужны стулья'));
    await bot.handleUpdate(buttonUpdate('c:asis', tg.last().messageId));
    expect(tg.last().html).toContain('Проверьте заявку');
    expect(llm.calls).toHaveLength(1);
  });

  it('«Исправить» → правка текстом → новая карточка', async () => {
    llm.queue.push(order, { ...order, items: [{ name: 'Бумага А4', quantity: 50, unit: 'пачек' }] });
    await bot.handleUpdate(textUpdate(ORDER_TEXT));
    await bot.handleUpdate(buttonUpdate('c:edit', tg.last().messageId));
    expect(tg.last().html).toContain('что исправить');
    await bot.handleUpdate(textUpdate('не 20, а 50 пачек'));
    expect(tg.last().html).toContain('Бумага А4 — 50 пачек');
    expect(llm.calls[1]?.previous).not.toBeNull();
  });
});

describe('контакты', () => {
  it('нет ника и телефона → просим контакт; кнопка «Отправить номер» → карточка с телефоном', async () => {
    llm.queue.push(ex({ items: [{ name: 'Ремонт ноутбука', quantity: null, unit: null }], intent: 'order' }));
    await bot.handleUpdate(textUpdate('Нужен ремонт ноутбука', USER_NO_NICK));
    expect(tg.last().html).toContain('Как с вами связаться');
    expect(JSON.stringify(tg.last().opts)).toContain('request_contact');
    await bot.handleUpdate(messageUpdate({ contact: { phone_number: '79035551234', first_name: 'Олег', user_id: 502 } }, USER_NO_NICK));
    expect(tg.last().html).toContain('+7 903 555-12-34');
    await bot.handleUpdate(buttonUpdate('c:ok', tg.last().messageId, USER_NO_NICK));
    expect(store.requests[0]?.phone).toBe('+79035551234');
    expect(store.requests[0]?.telegram).toBeNull();
  });

  it('телефон текстом в ответ на просьбу о контакте не тратит запрос к модели', async () => {
    llm.queue.push(ex({ items: [{ name: 'Доставка', quantity: null, unit: null }] }));
    await bot.handleUpdate(textUpdate('Нужна доставка', USER_NO_NICK));
    await bot.handleUpdate(textUpdate('мой номер 8 (903) 555-12-34', USER_NO_NICK));
    expect(llm.calls).toHaveLength(1);
    expect(tg.last().html).toContain('+7 903 555-12-34');
  });

  it('«Без телефона» → карточка с ответом в Telegram', async () => {
    llm.queue.push(ex({ items: [{ name: 'Доставка', quantity: null, unit: null }] }));
    await bot.handleUpdate(textUpdate('Нужна доставка', USER_NO_NICK));
    await bot.handleUpdate(textUpdate('Без телефона', USER_NO_NICK));
    expect(tg.last().html).toContain('ответим здесь, в Telegram');
  });
});

describe('голосовые', () => {
  it('голос скачивается, уходит в модель как audio/ogg, расшифровка видна в карточке', async () => {
    llm.queue.push({ ...order, transcript: 'Нужно двадцать пачек бумаги, телефон 8 916 123-45-67' });
    await bot.handleUpdate(messageUpdate({ voice: { file_id: 'f1', duration: 7, mime_type: 'audio/ogg' } }));
    expect(llm.calls[0]?.audio?.mimeType).toBe('audio/ogg');
    expect(llm.calls[0]?.text).toBeUndefined();
    const card = tg.last();
    expect(card.html).toContain('🎙');
    expect(card.html).toContain('+7 916 123-45-67');
    await bot.handleUpdate(buttonUpdate('c:ok', card.messageId));
    expect(store.requests[0]?.source).toBe('voice');
  });

  it('слишком длинное голосовое отклоняется без запроса к модели', async () => {
    await bot.handleUpdate(messageUpdate({ voice: { file_id: 'f2', duration: 600 } }));
    expect(tg.last().html).toContain('длиннее');
    expect(llm.calls).toHaveLength(0);
  });

  it('модель только для текста: голосовое не уходит в модель, клиента просят написать', async () => {
    llm.acceptsAudio = false;
    await bot.handleUpdate(messageUpdate({ voice: { file_id: 'f4', duration: 5 } }));
    expect(tg.last().html).toContain('не распознаются');
    expect(llm.calls).toHaveLength(0);
    expect(store.requests).toHaveLength(0);

    await bot.handleUpdate(textUpdate('/start'));
    expect(tg.last().html).toContain('Напишите, что вам нужно.');
    expect(tg.last().html).not.toContain('голосов');
  });
});

describe('если модель недоступна', () => {
  it('заявка всё равно сохраняется с пометкой для менеджера', async () => {
    makeBot({ managerChatId: -1001 });
    llm.queue.push(new LlmError('quota', 'rate_limit'));
    await bot.handleUpdate(textUpdate('Срочно нужен счёт на 5 мониторов, почта buh@firma.ru'));
    expect(store.requests).toHaveLength(1);
    expect(store.requests[0]).toMatchObject({ email: 'buh@firma.ru', intent: 'other', status: 'new' });
    expect(store.requests[0]?.needsReview).toContain('исчерпан лимит');
    expect(tg.texts().some((t) => t.includes('Заявка №1 принята'))).toBe(true);
    expect(tg.sent.some((s) => s.chatId === -1001)).toBe(true);
  });

  it('голосовое при сбое пересылается менеджеру', async () => {
    makeBot({ managerChatId: -1001 });
    llm.queue.push(new LlmError('down', 'unavailable'));
    await bot.handleUpdate(messageUpdate({ voice: { file_id: 'f3', duration: 5 } }));
    expect(tg.forwards).toHaveLength(1);
    expect(store.requests[0]?.source).toBe('voice');
  });
});

describe('кнопки менеджера', () => {
  async function created() {
    llm.queue.push(order);
    await bot.handleUpdate(textUpdate(ORDER_TEXT));
    await bot.handleUpdate(buttonUpdate('c:ok', tg.last().messageId));
    return tg.last();
  }

  it('в работу → закрыть; клиент получает уведомления, таблица обновляется', async () => {
    const card = await created();
    await bot.handleUpdate(buttonUpdate('m:take:1', card.messageId));
    expect(store.requests[0]?.status).toBe('in_progress');
    expect(tg.edits.at(-1)?.html).toContain('В работе');
    expect(tg.last().html).toContain('взята в работу');
    await bot.handleUpdate(buttonUpdate('m:done:1', card.messageId));
    expect(store.requests[0]?.status).toBe('done');
    expect(tg.last().html).toContain('закрыта');
  });

  it('чужой чат не может менять статус', async () => {
    const card = await created();
    const stranger = { id: 999, first_name: 'X' };
    await bot.handleUpdate(buttonUpdate('m:take:1', card.messageId, stranger));
    expect(store.requests[0]?.status).toBe('new');
    expect(tg.answers.at(-1)?.text).toBe('Эта кнопка для менеджера.');
  });

  it('закрытую заявку нельзя снова взять в работу', async () => {
    const card = await created();
    await bot.handleUpdate(buttonUpdate('m:done:1', card.messageId));
    await bot.handleUpdate(buttonUpdate('m:take:1', card.messageId));
    expect(store.requests[0]?.status).toBe('done');
    expect(tg.answers.at(-1)?.text).toContain('Статус уже: Закрыта');
  });
});

describe('служебное', () => {
  it('повторная доставка того же update не обрабатывается дважды', async () => {
    llm.queue.push(order);
    const u = textUpdate(ORDER_TEXT);
    await bot.handleUpdate(u);
    await bot.handleUpdate(u);
    expect(llm.calls).toHaveLength(1);
  });

  it('повторное нажатие «Отправить» не создаёт вторую заявку', async () => {
    llm.queue.push(order);
    await bot.handleUpdate(textUpdate(ORDER_TEXT));
    const id = tg.last().messageId;
    await bot.handleUpdate(buttonUpdate('c:ok', id));
    await bot.handleUpdate(buttonUpdate('c:ok', id));
    expect(store.requests).toHaveLength(1);
    expect(tg.answers.at(-1)?.text).toBe('Эта заявка уже отправлена или отменена.');
  });

  it('лимит сообщений в час', async () => {
    makeBot({ rateLimitPerHour: 2 });
    llm.queue.push(ex({ intent: 'spam' }), ex({ intent: 'spam' }));
    await bot.handleUpdate(textUpdate('a'));
    await bot.handleUpdate(textUpdate('b'));
    await bot.handleUpdate(textUpdate('c'));
    expect(llm.calls).toHaveLength(2);
    expect(tg.last().html).toContain('Слишком много сообщений');
  });

  it('/status и /cancel', async () => {
    llm.queue.push(order);
    await bot.handleUpdate(textUpdate(ORDER_TEXT));
    await bot.handleUpdate(buttonUpdate('c:ok', tg.last().messageId));
    await bot.handleUpdate(textUpdate('/status'));
    expect(tg.last().html).toContain('№1 · Заказ · <b>Новая</b>');
    await bot.handleUpdate(textUpdate('/cancel'));
    expect(tg.last().html).toContain('Черновика нет');
  });

  it('групповые чаты и боты игнорируются', async () => {
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, from: USER, chat: { id: -5, type: 'group' }, date: 0, text: 'x' } });
    await bot.handleUpdate(textUpdate('x', { id: 7, first_name: 'Bot', is_bot: true }));
    expect(tg.sent).toHaveLength(0);
  });
});
