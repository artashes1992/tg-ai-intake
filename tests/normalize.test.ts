import { describe, expect, it } from 'vitest';
import { findContacts, guardExtraction, isCleanQuestion, looselyPresent, mergeExtraction, normalizeEmail, normalizePhone } from '../src/normalize.js';
import { clarifyingQuestion } from '../src/texts.js';
import { maskEmail, maskPhone, maskTelegram, maskText } from '../src/pii.js';
import { maskName } from '../src/store.js';
import { ex } from './helpers.js';

describe('телефоны и почта', () => {
  it.each([
    ['8 (916) 123-45-67', '+79161234567'],
    ['+7 916 123 45 67', '+79161234567'],
    ['79161234567', '+79161234567'],
    ['9161234567', '+79161234567'],
    ['8-495-123-45-67', '+74951234567'],
    ['+374 91 234567', '+37491234567'],
    ['12345', null],
    ['', null],
  ])('%s → %s', (raw, want) => expect(normalizePhone(raw)).toBe(want));

  it('почта приводится к нижнему регистру, мусор отбрасывается', () => {
    expect(normalizeEmail(' Ivan.Petrov@Mail.RU ')).toBe('ivan.petrov@mail.ru');
    expect(normalizeEmail('ivan@')).toBeNull();
  });

  it('находит контакты в тексте', () => {
    const c = findContacts('звоните 8 916 123-45-67 или пишите zakaz@shop.ru, заказ на 2500 руб.');
    expect(c.phones).toEqual(['+79161234567']);
    expect(c.emails).toEqual(['zakaz@shop.ru']);
  });
});

describe('проверка ответа модели', () => {
  const today = '2026-12-17';

  it('оставляет то, что есть в тексте, и убирает выдуманное', () => {
    const src = 'Меня зовут Ивана Петрова, тел. 8 916 123-45-67';
    const { data, dropped } = guardExtraction(
      ex({ customer_name: 'Ивана Петрова', phone: '89161234567', email: 'ivan@mail.ru', company: 'ООО Ромашка' }),
      src,
      today,
    );
    expect(data.phone).toBe('+79161234567');
    expect(data.email).toBeNull();
    expect(data.company).toBeNull();
    expect(data.customer_name).toBe('Ивана Петрова');
    expect(dropped.map((d) => d.split(':')[0]).sort()).toEqual(['company', 'email']);
  });

  it('добавляет телефон из текста, если модель его пропустила', () => {
    const { data } = guardExtraction(ex(), 'перезвоните на +7 903 555 12 34', today);
    expect(data.phone).toBe('+79035551234');
  });

  it('убирает срок в прошлом и несуществующую дату', () => {
    expect(guardExtraction(ex({ deadline_date: '2026-12-01' }), 'x', today).data.deadline_date).toBeNull();
    expect(guardExtraction(ex({ deadline_date: '2026-02-30' }), 'x', today).data.deadline_date).toBeNull();
    expect(guardExtraction(ex({ deadline_date: '2026-12-25' }), 'x', today).data.deadline_date).toBe('2026-12-25');
  });

  it('убирает прошедшую дату, которую модель перенесла на следующий год', () => {
    const date = (deadline_date: string, text: string) => guardExtraction(ex({ deadline_date }), text, today).data.deadline_date;
    expect(date('2027-12-10', 'Нужны 3 пачки бумаги к 10 декабря')).toBeNull();
    expect(date('2027-12-10', 'Поставка к 10.12.2027')).toBe('2027-12-10');
    expect(date('2027-12-10', 'к 10 декабря 2027 года')).toBe('2027-12-10');
    expect(date('2027-11-30', 'к концу ноября следующего года')).toBe('2027-11-30');
    expect(date('2027-01-15', 'к 15 января')).toBe('2027-01-15');
  });

  it('битый уточняющий вопрос модели не доходит до клиента', () => {
    // оба текста — настоящие ответы gemini-3.5-flash-lite из прогона eval
    const glued =
      'Укажите, пожалуйста, модель картриджей и необходимое количество в штукахсилуэт заказанных позиций желаете приобрести? Количество картриджей не указано, уточните его, пожалуйста.';
    const looped = 'Уточните, пожалуйста, чем мы можем вам помочьогсудить заказ или ответить на вопросбъясните суть обращениящ?м вопросом';
    for (const q of [glued, looped]) {
      const { data, dropped } = guardExtraction(ex({ missing: ['quantity'], clarifying_question: q }), 'Нужны картриджи', today);
      expect(data.clarifying_question).toBeNull();
      expect(dropped[0]).toMatch(/^clarifying_question:/);
      expect(clarifyingQuestion(data)).toBe('Сколько вам нужно? Напишите количество (штук, упаковок, метров).');
    }
    const fine = 'Уточните, пожалуйста, номер вашего заказа.';
    expect(guardExtraction(ex({ intent: 'complaint', missing: ['order_number'], clarifying_question: fine }), 'x', today).data.clarifying_question).toBe(fine);
    expect(isCleanQuestion('Какое количество песка вам требуется?')).toBe(true);
  });

  it('список недостающего сверяется с правилами промпта', () => {
    // настоящие ответы qwen3.5:9b из прогона eval: из-за них бот задал бы лишний вопрос
    const late = guardExtraction(
      ex({
        intent: 'complaint',
        order_number: 'A-1043',
        items: [{ name: 'Заказ A-1043', quantity: null, unit: null }],
        missing: ['items'],
        clarifying_question: 'Подскажите, пожалуйста, какой именно товар или услуга были в заказе A-1043?',
      }),
      'Третий день жду доставку, заказ A-1043, обещали вчера. Безобразие!',
      today,
    );
    expect(late.data.missing).toEqual([]);
    expect(late.data.clarifying_question).toBeNull();
    expect(late.dropped).toEqual(['missing:items']);

    const pizza = guardExtraction(
      ex({
        intent: 'complaint',
        missing: ['items'],
        clarifying_question: 'Подскажите, пожалуйста, какой именно заказ (номер заказа или название блюда) вы получили?',
      }),
      'Пицца приехала холодная, вообще не вкусно',
      today,
    );
    expect(pizza.data.missing).toEqual(['order_number']);
    expect(clarifyingQuestion(pizza.data)).toBe('Подскажите, пожалуйста, номер заказа, чтобы мы быстрее его нашли.');

    const missing = (p: Parameters<typeof ex>[0]) => guardExtraction(ex(p), 'x', today).data.missing;
    expect(missing({ intent: 'question', items: [{ name: 'цемент М400', quantity: null, unit: null }], missing: ['quantity'] })).toEqual([]);
    expect(missing({ intent: 'partnership', missing: ['items'] })).toEqual([]);
    expect(missing({ items: [{ name: 'Стулья', quantity: 12, unit: 'шт' }], missing: ['quantity'] })).toEqual([]);
    expect(missing({ intent: 'question', order_number: '123', missing: ['order_number'] })).toEqual([]);
    expect(missing({ intent: 'question', missing: ['order_number'] })).toEqual(['order_number']);
    // что остаётся как было: товар не назван, количества нет, сообщение слишком общее
    expect(missing({ missing: ['items'] })).toEqual(['items']);
    expect(missing({ items: [{ name: 'Бумага', quantity: null, unit: null }], missing: ['quantity'] })).toEqual(['quantity']);
    expect(missing({ intent: 'other', missing: ['details'] })).toEqual(['details']);
    expect(missing({ intent: 'return', missing: ['order_number', 'items'] })).toEqual(['order_number']);
  });

  it('имя в другом падеже считается найденным', () => {
    expect(looselyPresent('Иван', 'Пишет Ивану... то есть я, Иван')).toBe(true);
    expect(looselyPresent('Сергей', 'Добрый день, нужна доставка')).toBe(false);
  });

  it('слияние черновика: новое заменяет старое, пустое не стирает', () => {
    const prev = ex({ city: 'Казань', items: [{ name: 'Бумага', quantity: null, unit: null }], urgency: 'high' });
    const next = ex({ city: null, items: [{ name: 'Бумага', quantity: 30, unit: 'пачек' }], urgency: 'normal' });
    const m = mergeExtraction(prev, next);
    expect(m.city).toBe('Казань');
    expect(m.items[0]?.quantity).toBe(30);
    expect(m.urgency).toBe('high');
  });
});

describe('маскировка для открытой таблицы', () => {
  it('скрывает контакты и фамилии', () => {
    expect(maskPhone('+79161234567')).toBe('+7 *** ***-**-67');
    expect(maskEmail('ivan.petrov@mail.ru')).toBe('i***@mail.ru');
    expect(maskTelegram('@anna_test')).toBe('@an***');
    expect(maskName('Петров Сергей')).toBe('Петров С.');
    expect(maskText('звоните 8 916 123-45-67, почта a.b@c.ru, 20 пачек')).toBe(
      'звоните +7 *** ***-**-67, почта a***@c.ru, 20 пачек',
    );
  });
});
