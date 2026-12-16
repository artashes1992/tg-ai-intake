import { describe, expect, it } from 'vitest';
import { digestText } from '../src/digest.js';
import type { RequestRecord } from '../src/domain.js';

const NOW = new Date('2026-12-17T06:00:00Z'); // 09:00 по Москве

let nextId = 1;
function rec(p: Partial<RequestRecord>): RequestRecord {
  return {
    id: nextId++,
    createdAt: '2026-12-10T10:00:00+03:00',
    updatedAt: '2026-12-10T10:00:00+03:00',
    status: 'new',
    intent: 'order',
    urgency: 'normal',
    customerName: 'Анна',
    company: null,
    phone: null,
    email: null,
    telegram: null,
    city: null,
    items: '',
    budgetRub: null,
    deadlineDate: null,
    deadlineText: null,
    orderNumber: null,
    summary: 'Заявка',
    source: 'text',
    rawText: '',
    needsReview: null,
    chatId: 1,
    ...p,
  };
}

describe('утренняя сводка менеджеру', () => {
  it('делит открытые заявки на просроченные, срок сегодня и ждущие ответа', () => {
    const all = [
      rec({ id: 1, summary: 'Бумага А4', deadlineDate: '2026-12-15' }),
      rec({ id: 2, summary: 'Картриджи <HP>', deadlineDate: '2026-12-17', status: 'in_progress', urgency: 'high' }),
      rec({ id: 3, summary: 'Вопрос о доставке', intent: 'question', createdAt: '2026-12-16T18:00:00+03:00' }),
      rec({ id: 4, summary: 'Закрытая', status: 'done', deadlineDate: '2026-12-01' }),
    ];
    const text = digestText(all, NOW, 'Europe/Moscow');

    expect(text).toContain('Новых за сутки: 1. Открыто: 3 (новых 2, в работе 1).');
    const overdue = text.slice(text.indexOf('Срок прошёл'), text.indexOf('Срок сегодня'));
    expect(overdue).toContain('№1');
    expect(overdue).not.toContain('№4'); // закрытые не попадают
    const today = text.slice(text.indexOf('Срок сегодня'), text.indexOf('Ждут ответа'));
    expect(today).toContain('№2 · Заказ · 🔥 — Картриджи &lt;HP&gt;'); // текст клиента экранирован для HTML
    expect(text.slice(text.indexOf('Ждут ответа'))).toContain('№3 · Вопрос');
  });

  it('без открытых заявок — только счётчики', () => {
    const text = digestText([rec({ status: 'done' })], NOW, 'Europe/Moscow');
    expect(text).toContain('Открыто: 0');
    expect(text).not.toContain('Срок прошёл');
    expect(text).not.toContain('Ждут ответа');
  });
});
