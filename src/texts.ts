import {
  INTENT_RU,
  STATUS_RU,
  URGENCY_RU,
  type Extraction,
  type Item,
  type MissingField,
  type RequestRecord,
  type Status,
} from './domain.js';
import { escapeHtml as e, type InlineButton } from './telegram.js';
import { ruDate } from './time.js';

export function formatPhone(p: string): string {
  const d = p.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('7')) {
    return `+7 ${d.slice(1, 4)} ${d.slice(4, 7)}-${d.slice(7, 9)}-${d.slice(9)}`;
  }
  return p;
}

export function formatMoney(n: number): string {
  return `${new Intl.NumberFormat('ru-RU').format(n)} ₽`;
}

export function itemText(i: Item): string {
  if (i.quantity === null) return i.name;
  return `${i.name} — ${i.quantity}${i.unit ? ` ${i.unit}` : ' шт.'}`;
}

export function itemsLine(items: Item[]): string {
  return items.map(itemText).join('; ');
}

function deadlineText(date: string | null, words: string | null): string | null {
  if (date && words) return `${ruDate(date)} (${words})`;
  if (date) return ruDate(date);
  return words;
}

const QUESTION_BY_FIELD: Record<MissingField, string> = {
  items: 'Уточните, пожалуйста, что именно вам нужно?',
  quantity: 'Сколько вам нужно? Напишите количество (штук, упаковок, метров).',
  order_number: 'Подскажите, пожалуйста, номер заказа, чтобы мы быстрее его нашли.',
  details: 'Расскажите чуть подробнее, чем мы можем помочь?',
};

export function clarifyingQuestion(d: Extraction): string {
  const first = d.missing[0];
  return d.clarifying_question?.trim() || (first ? QUESTION_BY_FIELD[first] : QUESTION_BY_FIELD.details);
}

export const MISSING_RU: Record<MissingField, string> = {
  items: 'что нужно',
  quantity: 'количество',
  order_number: 'номер заказа',
  details: 'подробности',
};

export interface CardContact {
  telegram: string | null;
  contactPhone: string | null;
  contactInTelegram: boolean;
}

function contactsLine(name: string | null, phone: string | null, email: string | null, telegram: string | null): string {
  const parts = [
    name ? e(name) : null,
    phone ? e(formatPhone(phone)) : null,
    email ? e(email) : null,
    telegram ? e(telegram) : null,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'ответим здесь, в Telegram';
}

/** The card the customer sees before sending. */
export function draftCard(d: Extraction, c: CardContact, source: 'text' | 'voice', footer = 'Всё верно?'): string {
  const lines = ['<b>Проверьте заявку</b>', ''];
  if (source === 'voice' && d.transcript) lines.push(`🎙 <i>${e(d.transcript)}</i>`, '');
  lines.push(`<b>Тип:</b> ${INTENT_RU[d.intent]}`);
  if (d.items.length) {
    lines.push('<b>Что нужно:</b>');
    for (const i of d.items) lines.push(`• ${e(itemText(i))}`);
  }
  if (d.order_number) lines.push(`<b>Номер заказа:</b> ${e(d.order_number)}`);
  const dl = deadlineText(d.deadline_date, d.deadline_text);
  if (dl) lines.push(`<b>Срок:</b> ${e(dl)}`);
  if (d.budget_rub) lines.push(`<b>Бюджет:</b> ${formatMoney(d.budget_rub)}`);
  if (d.city) lines.push(`<b>Город:</b> ${e(d.city)}`);
  if (d.company) lines.push(`<b>Компания:</b> ${e(d.company)}`);
  lines.push(`<b>Контакты:</b> ${contactsLine(d.customer_name, d.phone ?? c.contactPhone, d.email, c.telegram)}`);
  if (d.urgency !== 'normal') lines.push(`<b>Срочность:</b> ${URGENCY_RU[d.urgency]}`);
  lines.push(`<b>Кратко:</b> ${e(d.summary)}`);
  if (d.missing.length) lines.push('', `⚠️ Не хватает: ${d.missing.map((m) => MISSING_RU[m]).join(', ')}. Можно отправить и так.`);
  lines.push('', footer);
  return lines.join('\n');
}

export const DRAFT_BUTTONS: InlineButton[][] = [
  [
    { text: '✅ Отправить', callback_data: 'c:ok' },
    { text: '✏️ Исправить', callback_data: 'c:edit' },
  ],
  [{ text: '✖️ Отменить', callback_data: 'c:cancel' }],
];

export const CLARIFY_BUTTONS: InlineButton[][] = [
  [
    { text: 'Отправить как есть', callback_data: 'c:asis' },
    { text: '✖️ Отменить', callback_data: 'c:cancel' },
  ],
];

const STATUS_ICON: Record<Status, string> = { new: '🆕', in_progress: '🛠', done: '✅', rejected: '🚫' };

/** The card a manager gets. */
export function managerCard(r: RequestRecord): string {
  const head = [`${STATUS_ICON[r.status]} <b>Заявка №${r.id}</b>`, INTENT_RU[r.intent]];
  if (r.urgency === 'high') head.push('🔥 срочно');
  const lines = [head.join(' · ')];
  const who = [r.customerName, r.company, r.city].filter(Boolean).join(', ');
  if (who) lines.push(e(who));
  const contacts = [
    r.phone ? `📞 ${e(formatPhone(r.phone))}` : null,
    r.email ? `✉️ ${e(r.email)}` : null,
    r.telegram ? `💬 ${e(r.telegram)}` : null,
  ].filter(Boolean);
  if (r.chatId > 0) contacts.push(`<a href="tg://user?id=${r.chatId}">написать в Telegram</a>`);
  if (contacts.length) lines.push(contacts.join(' · '));
  if (r.items) {
    lines.push('', '<b>Что нужно:</b>');
    for (const i of r.items.split('; ')) lines.push(`• ${e(i)}`);
  }
  const facts = [
    r.orderNumber ? `Заказ: ${e(r.orderNumber)}` : null,
    deadlineText(r.deadlineDate, r.deadlineText) ? `Срок: ${e(deadlineText(r.deadlineDate, r.deadlineText) ?? '')}` : null,
    r.budgetRub ? `Бюджет: ${formatMoney(r.budgetRub)}` : null,
  ].filter(Boolean);
  if (facts.length) lines.push(facts.join(' · '));
  lines.push('', `<b>Кратко:</b> ${e(r.summary)}`);
  if (r.source === 'voice') lines.push('🎙 Голосовое сообщение');
  if (r.needsReview) lines.push(`⚠️ ${e(r.needsReview)}`);
  lines.push('', `Статус: <b>${STATUS_RU[r.status]}</b>`);
  return lines.join('\n');
}

export function managerButtons(r: RequestRecord): InlineButton[][] {
  if (r.status === 'new') {
    return [
      [{ text: '🛠 Взять в работу', callback_data: `m:take:${r.id}` }],
      [
        { text: '✅ Закрыть', callback_data: `m:done:${r.id}` },
        { text: '🚫 Спам', callback_data: `m:spam:${r.id}` },
      ],
    ];
  }
  if (r.status === 'in_progress') return [[{ text: '✅ Закрыть', callback_data: `m:done:${r.id}` }]];
  return [];
}

export function clientStatusText(r: RequestRecord): string | null {
  if (r.status === 'in_progress') return `🛠 Заявка №${r.id} взята в работу. Менеджер свяжется с вами в ближайшее время.`;
  if (r.status === 'done') return `✅ Заявка №${r.id} закрыта. Спасибо, что обратились к нам!`;
  return null;
}

export function acceptedText(r: RequestRecord): string {
  const when = r.urgency === 'high' ? 'Заявка срочная, ответим как можно скорее.' : 'Менеджер свяжется с вами в рабочее время.';
  return `✅ Заявка №${r.id} принята. ${when}\n\nСтатус можно посмотреть командой /status.`;
}

export function fallbackAcceptedText(id: number): string {
  return `✅ Заявка №${id} принята. Менеджер прочитает её и свяжется с вами.\n\nСтатус можно посмотреть командой /status.`;
}

export function greeting(opts: {
  companyName: string;
  showManagerView: boolean;
  publicSheetUrl: string | null;
  /** false when the model takes text only (a local model). */
  voice?: boolean;
}): string {
  const lines = [
    `Здравствуйте! Это бот для заявок: ${e(opts.companyName)}.`,
    '',
    opts.voice === false
      ? 'Напишите, что вам нужно. Например:'
      : 'Напишите, что вам нужно, текстом или голосовым сообщением — как удобно. Например:',
    '<i>«Нужно 20 пачек бумаги А4 и 2 картриджа HP 85A к пятнице, доставка в Казань, бюджет до 15 тысяч»</i>',
    '',
    'Я разберу сообщение, уточню, если чего-то не хватает, покажу заявку на проверку и передам менеджеру.',
  ];
  if (opts.showManagerView) {
    lines.push(
      '',
      'После отправки вы увидите и карточку, которую получает менеджер: её кнопки работают, а статус заявки меняется в таблице.',
    );
  }
  if (opts.publicSheetUrl) {
    lines.push(
      '',
      `Таблица заявок открыта для просмотра: <a href="${e(opts.publicSheetUrl)}">ссылка</a>. Телефоны, почта и фамилии в ней скрыты, но лучше не указывайте настоящие личные данные.`,
    );
  }
  lines.push('', 'Команды: /status — мои заявки, /cancel — отменить черновик.');
  return lines.join('\n');
}

export const T = {
  spam: 'Похоже, это сообщение не заявка. Если вам нужна помощь, опишите, пожалуйста, что именно нужно.',
  cancelled: 'Черновик заявки удалён. Можно написать новую.',
  nothingToCancel: 'Черновика нет. Напишите, что вам нужно, и я оформлю заявку.',
  editPrompt: 'Напишите, что исправить или добавить. Например: «не 20, а 30 пачек» или «доставка в Самару».',
  askContact:
    'Как с вами связаться? Нажмите кнопку ниже, чтобы отправить номер, или напишите телефон или e-mail.\nМожно и без этого: ответим здесь, в Telegram.',
  contactButton: '📱 Отправить номер',
  noPhoneButton: 'Без телефона',
  contactSaved: 'Спасибо, контакт сохранён.',
  rateLimited: (min: number) => `Слишком много сообщений подряд. Попробуйте, пожалуйста, через ${min} мин.`,
  voiceTooLong: (sec: number) => `Голосовое длиннее ${Math.round(sec / 60)} мин. Запишите покороче или напишите текстом.`,
  unsupported: 'Я понимаю текст и голосовые сообщения. Опишите, пожалуйста, заявку словами.',
  unsupportedTextOnly: 'Я понимаю только текст. Опишите, пожалуйста, заявку словами.',
  voiceOff: 'Голосовые сообщения здесь не распознаются. Напишите, пожалуйста, заявку текстом.',
  noRequests: 'У вас пока нет заявок.',
  staleButton: 'Эта заявка уже отправлена или отменена.',
  notAllowed: 'Эта кнопка для менеджера.',
  notFound: 'Заявка не найдена.',
  managerViewHeader: '👇 Так эту заявку видит менеджер. Кнопки работают: попробуйте взять её в работу.',
  error: 'Что-то пошло не так. Попробуйте, пожалуйста, ещё раз через минуту.',
};

export function statusList(rs: RequestRecord[]): string {
  if (!rs.length) return T.noRequests;
  const lines = ['<b>Ваши заявки</b>'];
  for (const r of rs) {
    lines.push(`№${r.id} · ${INTENT_RU[r.intent]} · <b>${STATUS_RU[r.status]}</b> · ${e(r.createdAt)}\n<i>${e(r.summary)}</i>`);
  }
  return lines.join('\n\n');
}
