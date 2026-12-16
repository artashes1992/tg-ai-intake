import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { emptySession, type RequestRecord } from '../src/domain.js';
import { type Cell, SheetsClient, signJwt } from '../src/sheets.js';
import { requestToRow, rowToRequest, rowToSession, sessionToRow, SheetsStore } from '../src/store.js';
import { ex } from './helpers.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = { clientEmail: 'bot@test.iam.gserviceaccount.com', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };

const REC: RequestRecord = {
  id: 7, createdAt: '2026-12-17 12:00', updatedAt: '2026-12-17 12:00', status: 'in_progress', intent: 'complaint',
  urgency: 'high', customerName: 'Петров Сергей', company: 'ООО «Ромашка»', phone: '+79161234567', email: 'sp@mail.ru',
  telegram: '@sp_test', city: 'Москва', items: 'Чайник — 1 шт.', budgetRub: null, deadlineDate: '2026-12-20',
  deadlineText: 'к выходным', orderNumber: 'A-1043', summary: 'Чайник пришёл разбитым, звоните +7 916 123-45-67',
  source: 'voice', rawText: '=HYPERLINK("http://x") пишите sp@mail.ru', needsReview: null, chatId: 501,
};

describe('JWT для сервисного аккаунта', () => {
  it('подписан RS256 и проверяется открытым ключом', () => {
    const jwt = signJwt(SA, 'scope-x', 1_800_000_000);
    const [h, c, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(c!, 'base64url').toString());
    expect(claims).toMatchObject({ iss: SA.clientEmail, scope: 'scope-x', exp: 1_800_003_600 });
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);
  });
});

describe('строки таблицы', () => {
  it('заявка → строка → заявка без потерь', () => {
    expect(rowToRequest(requestToRow(REC, false))).toEqual(REC);
  });

  it('в открытой копии контакты и фамилия скрыты, chat_id не пишется', () => {
    const row = requestToRow(REC, true);
    expect(row).toContain('Петров С.');
    expect(row).toContain('+7 *** ***-**-67');
    expect(row).toContain('s***@mail.ru');
    expect(row.join(' ')).not.toMatch(/9161234567|sp@mail\.ru|sp_test/);
    expect(row.at(-1)).toBeNull();
  });

  it('фамилия скрыта и в свободном тексте, в том числе в другом падеже', () => {
    const r = { ...REC, customerName: 'Ольга Смирнова', summary: 'Ольга Смирнова просит счёт', rawText: 'Передайте Смирновой, что жду' };
    const row = requestToRow(r, true).join(' | ');
    expect(row).toContain('Ольга С. просит счёт');
    expect(row).toContain('Передайте С., что жду');
    expect(row).not.toMatch(/Смирнов/);
  });

  it('сессия → строка → сессия', () => {
    const s = { ...emptySession(501), state: 'awaiting_info' as const, draft: ex({ city: 'Тула' }), sourceText: 'a\nb', rounds: 1, rlCount: 3, lastUpdateId: 99 };
    expect(rowToSession(sessionToRow(s))).toEqual(s);
  });

  it('битый черновик → начинаем с чистого листа', () => {
    const row = sessionToRow({ ...emptySession(1), state: 'awaiting_confirm', draft: ex() });
    row[2] = '{сломано';
    expect(rowToSession(row).state).toBe('idle');
  });
});

/** In-memory imitation of the few Sheets API calls the store makes. */
class FakeSheets {
  tabs = new Map<string, Cell[][]>();
  private parse(range: string) {
    const m = /^'(.+)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d*))?$/.exec(range);
    if (!m) throw new Error(`range ${range}`);
    const colIdx = (c: string) => c.charCodeAt(0) - 65;
    return { tab: m[1]!, c1: colIdx(m[2]!), r1: Number(m[3]), c2: m[4] ? colIdx(m[4]) : colIdx(m[2]!), r2: m[5] ? Number(m[5]) : Infinity };
  }
  private rows(tab: string) {
    if (!this.tabs.has(tab)) this.tabs.set(tab, [['header']]);
    return this.tabs.get(tab)!;
  }
  async get(_id: string, range: string) {
    const p = this.parse(range);
    return this.rows(p.tab).slice(p.r1 - 1, p.r2 === Infinity ? undefined : p.r2).map((r) => r.slice(p.c1, p.c2 + 1));
  }
  async append(_id: string, range: string, values: Cell[][]) {
    this.rows(this.parse(range).tab).push(...values.map((v) => [...v]));
  }
  async update(_id: string, range: string, values: Cell[][]) {
    const p = this.parse(range);
    values.forEach((v, i) => {
      const row = this.rows(p.tab)[p.r1 - 1 + i]!;
      v.forEach((cell, j) => (row[p.c1 + j] = cell));
    });
  }
}

describe('SheetsStore', () => {
  it('номера заявок, смена статуса в обеих таблицах, сессии', async () => {
    const priv = new FakeSheets();
    const pub = new FakeSheets();
    const client = {
      get: (id: string, r: string) => (id === 'pub' ? pub : priv).get(id, r),
      append: (id: string, r: string, v: Cell[][]) => (id === 'pub' ? pub : priv).append(id, r, v),
      update: (id: string, r: string, v: Cell[][]) => (id === 'pub' ? pub : priv).update(id, r, v),
    } as unknown as SheetsClient;
    const store = new SheetsStore(client, { sheetId: 'priv', publicSheetId: 'pub' });
    const { id: _a, ...base } = REC;
    const r1 = await store.createRequest({ ...base, status: 'new' });
    const r2 = await store.createRequest({ ...base, status: 'new', chatId: 777 });
    expect([r1.id, r2.id]).toEqual([1, 2]);
    const upd = await store.updateStatus(2, 'done', '2026-12-18 10:00');
    expect(upd?.status).toBe('done');
    expect(priv.tabs.get('Заявки')?.[2]?.slice(2, 4)).toEqual(['2026-12-18 10:00', 'Закрыта']);
    expect(pub.tabs.get('Заявки')?.[2]?.slice(2, 4)).toEqual(['2026-12-18 10:00', 'Закрыта']);
    expect(pub.tabs.get('Заявки')?.[2]?.[8]).toBe('+7 *** ***-**-67');
    expect((await store.listByChat(777, 5)).map((r) => r.id)).toEqual([2]);

    const s = await store.getSession(42);
    s.rounds = 1;
    await store.saveSession(s);
    const again = new SheetsStore(client, { sheetId: 'priv' });
    const s2 = await again.getSession(42);
    expect(s2.rounds).toBe(1);
    s2.rounds = 2;
    await again.saveSession(s2);
    expect(priv.tabs.get('Диалоги')).toHaveLength(2);
    expect((await again.getSession(42)).rounds).toBe(2);
  });
});
