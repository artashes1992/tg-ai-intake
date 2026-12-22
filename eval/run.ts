/**
 * Runs the labelled cases through the same steps as the bot (Gemini, then guardExtraction)
 * and writes eval/results.jsonl and eval/report.md.
 * The date is fixed (Thursday 2026-12-17, Europe/Moscow), so «к пятнице» always means 2026-12-18.
 *
 * Usage: npm run eval -- [--model gemini-3.5-flash-lite] [--delay 4000] [--limit 10] [--ids 5,88] [--tag -31]
 *        npm run eval -- --provider openai --base-url http://127.0.0.1:11434/v1 --model qwen3.5:9b --reasoning none --delay 0 --tag -qwen
 *        npm run eval -- --rescore   (score the saved answers again after a label or check change)
 *
 * Labels (eval/cases.jsonl): intent is one value or a list of acceptable ones; a field that is not
 * labelled must stay empty (otherwise it counts as an invented value); "*" means «not checked».
 */
import fs from 'node:fs';
import type { Extraction } from '../src/domain.js';
import { GeminiExtractor, LlmError, OpenAICompatExtractor, type Extractor } from '../src/llm.js';
import { guardExtraction, normalizePhone } from '../src/normalize.js';
import { clarifyingQuestion } from '../src/texts.js';
import { loadEnv, need } from '../scripts/env.js';

interface Case {
  id: number;
  text: string;
  intent: string | string[];
  name?: string;
  company?: string;
  phone?: string;
  email?: string;
  city?: string;
  budget?: number | '*';
  deadline?: string;
  order?: string;
  urgency?: string;
  items?: [string, number | null][];
  clarify?: boolean;
}

const FIELDS = ['name', 'company', 'phone', 'email', 'city', 'budget', 'deadline', 'order'] as const;
type Field = (typeof FIELDS)[number];
const FIELD_RU: Record<Field, string> = {
  name: 'Имя',
  company: 'Компания',
  phone: 'Телефон',
  email: 'E-mail',
  city: 'Город',
  budget: 'Бюджет',
  deadline: 'Срок (дата)',
  order: '№ заказа',
};

const STOP = new Set(['ооо', 'ип', 'оао', 'зао', 'ао', 'г', 'компания', 'клиника', 'кафе', 'школа']);
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'“”„.,()№]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t))
    .join(' ');

function pick(ex: Extraction, f: Field): string | number | null {
  switch (f) {
    case 'name':
      return ex.customer_name;
    case 'company':
      return ex.company;
    case 'phone':
      return ex.phone;
    case 'email':
      return ex.email;
    case 'city':
      return ex.city;
    case 'budget':
      return ex.budget_rub;
    case 'deadline':
      return ex.deadline_date;
    case 'order':
      return ex.order_number;
  }
}

function same(f: Field, got: string | number | null, want: string | number): boolean {
  if (got === null) return false;
  switch (f) {
    case 'phone':
      return normalizePhone(String(got)) === want;
    case 'email':
      return String(got).trim().toLowerCase() === String(want).toLowerCase();
    case 'budget':
      return Number(got) === Number(want);
    case 'deadline':
      return got === want;
    case 'order': {
      const n = (s: string) => s.toUpperCase().replace(/[\s№#]/g, '');
      return n(String(got)) === n(String(want));
    }
    default: {
      // every word of the label must be in the answer, in any order: «Сергей Петров» ⊂ «Петров Сергей Иванович»
      const have = new Set(norm(String(got)).split(' '));
      const need = norm(String(want)).split(' ').filter(Boolean);
      return need.length > 0 && need.every((w) => have.has(w));
    }
  }
}

function matchItems(ex: Extraction, want: [string, number | null][]): number {
  const used = new Set<number>();
  let hit = 0;
  for (const [stem, qty] of want) {
    const i = ex.items.findIndex(
      (it, k) => !used.has(k) && new RegExp(stem, 'iu').test(norm(it.name)) && it.quantity === qty,
    );
    if (i >= 0) {
      used.add(i);
      hit++;
    }
  }
  return hit;
}

interface Result {
  id: number;
  text: string;
  model: string | null;
  error: string | null;
  intentWant: string | string[];
  intentGot: string | null;
  intentOk: boolean;
  fields: Partial<Record<Field, { want: string | number | null; got: string | number | null; ok: boolean }>>;
  /** Fields with no value in the text: the answer must leave them empty. */
  empty: Field[];
  invented: Field[];
  guardDropped: string[];
  items: { hit: number; total: number } | null;
  clarify: { want: boolean; got: boolean } | null;
  urgency: { want: string; got: string } | null;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** When the API was called (ISO). */
  ranAt: string;
  /** The model's answer before the guard, so the run can be scored again without new API calls. */
  raw: Extraction | null;
  output: Extraction | null;
}

/** What one API call gave; everything else in Result is computed from it and the labels. */
type Call = Pick<Result, 'id' | 'model' | 'error' | 'latencyMs' | 'inputTokens' | 'outputTokens' | 'raw' | 'ranAt'>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (a: number, b: number) => (b === 0 ? '—' : `${((100 * a) / b).toFixed(1)}%`);
const frac = (a: number, b: number) => `${a} из ${b} (${pct(a, b)})`;
const TODAY = '2026-12-17';
const NOW = new Date('2026-12-17T09:00:00+03:00');

function score(c: Case, call: Call, earlierDropped: string[] = []): Result {
  const r: Result = {
    ...call,
    text: c.text,
    intentWant: c.intent,
    intentGot: null,
    intentOk: false,
    fields: {},
    empty: [],
    invented: [],
    guardDropped: [],
    items: null,
    clarify: null,
    urgency: null,
    output: null,
  };
  if (!call.raw) return r;
  const { data, dropped } = guardExtraction(call.raw, c.text, TODAY);
  r.output = data;
  r.guardDropped = [...earlierDropped, ...dropped];
  r.intentGot = data.intent;
  r.intentOk = Array.isArray(c.intent) ? c.intent.includes(data.intent) : c.intent === data.intent;
  for (const f of FIELDS) {
    const want = c[f];
    if (want === '*') continue;
    const got = pick(data, f);
    if (want === undefined) {
      r.empty.push(f);
      if (got !== null) r.invented.push(f);
      continue;
    }
    r.fields[f] = { want, got, ok: same(f, got, want) };
  }
  if (c.items) r.items = { hit: matchItems(data, c.items), total: c.items.length };
  if (c.clarify !== undefined) r.clarify = { want: c.clarify, got: data.missing.length > 0 };
  if (c.urgency) r.urgency = { want: c.urgency, got: data.urgency };
  return r;
}

async function callModel(extractor: Extractor, c: Case): Promise<Call> {
  let error: string | null = null;
  const ranAt = new Date().toISOString();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const out = await extractor.extract({ text: c.text, now: NOW, timeZone: 'Europe/Moscow' });
      const { model, latencyMs, inputTokens, outputTokens } = out;
      return { id: c.id, model, error: null, latencyMs, inputTokens, outputTokens, raw: out.data, ranAt };
    } catch (e) {
      error = e instanceof LlmError ? `${e.kind}: ${e.message}` : String(e);
      const busy = e instanceof LlmError && (e.kind === 'unavailable' || e.kind === 'rate_limit');
      if (!busy) break;
      await sleep(20_000 * attempt);
    }
  }
  return { id: c.id, model: null, error, latencyMs: null, inputTokens: null, outputTokens: null, raw: null, ranAt };
}

async function main() {
  loadEnv();
  const args = process.argv.slice(2);
  const arg = (k: string, d: string) => {
    const i = args.indexOf(`--${k}`);
    return i >= 0 && args[i + 1] ? args[i + 1]! : d;
  };
  const provider = arg('provider', 'gemini');
  if (provider !== 'gemini' && provider !== 'openai') throw new Error('--provider: gemini или openai');
  const model =
    arg('model', '') ||
    (provider === 'openai' ? need('OPENAI_MODEL') : process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite');
  const delay = Number(arg('delay', '4000'));
  const limit = Number(arg('limit', '0'));
  const tag = arg('tag', '');
  const resultsPath = `eval/results${tag}.jsonl`;
  const reportPath = `eval/report${tag}.md`;

  const all: Case[] = fs
    .readFileSync('eval/cases.jsonl', 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Case);
  const byId = new Map(all.map((c) => [c.id, c]));

  if (args.includes('--rescore')) {
    // Labels or checks changed: score the saved answers again, no API calls.
    const saved = fs
      .readFileSync(resultsPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Result);
    const results = saved.map((s) => {
      const c = byId.get(s.id);
      if (!c) throw new Error(`нет случая №${s.id} в разметке`);
      // older files kept only the answer after the guard; the guard can safely run on it again
      const ranAt = s.ranAt ?? fs.statSync(resultsPath).mtime.toISOString();
      return score(c, { ...s, ranAt, raw: s.raw ?? s.output }, s.raw ? [] : s.guardDropped);
    });
    const ran = new Date(results.map((r) => r.ranAt).sort()[0] ?? Date.now());
    const used = results.find((r) => r.model)?.model ?? model;
    fs.writeFileSync(resultsPath, results.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(reportPath, report(results, used, ran, resultsPath, arg('note', '')));
    console.log(`Пересчитано: ${reportPath}`);
    return;
  }

  const ids = arg('ids', '');
  let cases = ids ? ids.split(',').map((x) => byId.get(Number(x))!).filter(Boolean) : all;
  if (limit > 0) cases = cases.slice(0, limit);
  const extractor: Extractor =
    provider === 'openai'
      ? new OpenAICompatExtractor({
          baseUrl: arg('base-url', process.env.OPENAI_BASE_URL?.trim() || 'http://127.0.0.1:11434/v1'),
          apiKey: process.env.OPENAI_API_KEY?.trim() || null,
          model,
          reasoningEffort: arg('reasoning', process.env.OPENAI_REASONING_EFFORT?.trim() || '') || null,
          // the first call also loads the model into memory
          timeoutMs: 180_000,
        })
      : new GeminiExtractor({ apiKey: need('GEMINI_API_KEY'), model, timeoutMs: 30_000 });
  if (provider === 'openai') {
    // A local model is loaded into memory on the first request: do that before the clock starts.
    const t = Date.now();
    await extractor.extract({ text: 'Нужно 2 кг кофе', now: NOW, timeZone: 'Europe/Moscow' }).catch(() => {});
    console.log(`Прогрев модели: ${Date.now() - t} мс`);
  }
  const note = arg('note', '');
  const results: Result[] = [];
  const started = new Date();
  for (const c of cases) {
    const r = score(c, await callModel(extractor, c));
    results.push(r);
    const mark = r.error ? `ОШИБКА ${r.error.slice(0, 80)}` : `${r.intentOk ? 'ok' : 'XX'} ${r.intentGot}`;
    console.log(`#${c.id} ${mark} ${r.latencyMs ?? '-'} мс`);
    await sleep(delay);
  }
  fs.writeFileSync(resultsPath, results.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(reportPath, report(results, model, started, resultsPath, note));
  console.log(`Готово: ${reportPath}`);
}

function report(rs: Result[], model: string, started: Date, resultsFile: string, note = ''): string {
  const ok = rs.filter((r) => !r.error);
  const L: string[] = [];
  const models = [...new Set(ok.map((r) => r.model))].join(', ');
  L.push('# Оценка качества разбора заявок', '');
  L.push(
    `Прогон ${started.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' })} по Москве, модель \`${model}\` (ответила как ${models || '—'}).`,
    `Случаев: ${rs.length}, без ответа API: ${rs.length - ok.length}. Дата в запросах зафиксирована: четверг 17.12.2026, Europe/Moscow.`,
    `Путь тот же, что в боте: ${/^gemini/.test(model) ? 'Gemini' : 'OpenAI-совместимый API (локальная модель)'} с JSON-схемой и temperature 0, затем проверка \`guardExtraction\` (контакты и даты сверяются с текстом, список недостающего — с правилами промпта).`,
    `Разметка — \`eval/cases.jsonl\`, ответы по каждому случаю — \`${resultsFile}\`.`,
    ...(note ? [note] : []),
    '',
  );

  const intentOk = ok.filter((r) => r.intentOk).length;
  let fieldOk = 0;
  let fieldAll = 0;
  let emptyAll = 0;
  let invented = 0;
  for (const r of ok) {
    for (const v of Object.values(r.fields)) {
      fieldAll++;
      if (v.ok) fieldOk++;
    }
    invented += r.invented.length;
    emptyAll += r.empty.length;
  }
  const items = ok.filter((r) => r.items);
  const itemHit = items.reduce((s, r) => s + r.items!.hit, 0);
  const itemAll = items.reduce((s, r) => s + r.items!.total, 0);
  const cl = ok.filter((r) => r.clarify);
  const tp = cl.filter((r) => r.clarify!.want && r.clarify!.got).length;
  const fp = cl.filter((r) => !r.clarify!.want && r.clarify!.got).length;
  const fn = cl.filter((r) => r.clarify!.want && !r.clarify!.got).length;
  const clOk = cl.filter((r) => r.clarify!.want === r.clarify!.got).length;
  const single = ok.filter((r) => typeof r.intentWant === 'string');
  const sTp = single.filter((r) => r.intentWant === 'spam' && r.intentGot === 'spam').length;
  const sFp = single.filter((r) => r.intentWant !== 'spam' && r.intentGot === 'spam').length;
  const sFn = single.filter((r) => r.intentWant === 'spam' && r.intentGot !== 'spam').length;
  const urg = ok.filter((r) => r.urgency);
  const urgOk = urg.filter((r) => r.urgency!.want === r.urgency!.got).length;
  const lat = ok.map((r) => r.latencyMs ?? 0).sort((a, b) => a - b);
  const q = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]! : 0);
  const avg = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null);
    return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : 0;
  };

  L.push('## Итог', '', '| Метрика | Результат |', '|---|---|');
  L.push(`| Тип обращения (заказ, вопрос, жалоба, возврат, сотрудничество, спам, прочее) | ${frac(intentOk, ok.length)} |`);
  L.push(`| Поля заявки найдены верно (имя, компания, телефон, e-mail, город, бюджет, срок, № заказа) | ${frac(fieldOk, fieldAll)} |`);
  L.push(`| Придуманные значения: поле заполнено, хотя в тексте его нет | ${frac(invented, emptyAll)} |`);
  L.push(`| Позиции заказа: товар и количество совпали | ${frac(itemHit, itemAll)} |`);
  L.push(`| Решение «нужен уточняющий вопрос» совпало с разметкой | ${frac(clOk, cl.length)} |`);
  L.push(`| — вопрос задан, хотя данных хватало | ${fp} из ${cl.filter((r) => !r.clarify!.want).length} |`);
  L.push(`| — вопрос нужен, но не задан | ${fn} из ${cl.filter((r) => r.clarify!.want).length} |`);
  L.push(`| Спам: найдено / ложных срабатываний | ${sTp} из ${sTp + sFn} / ${sFp} |`);
  L.push(`| Срочность (где размечена) | ${frac(urgOk, urg.length)} |`);
  const badQ = ok.filter((r) => r.guardDropped.some((d) => d.startsWith('clarifying_question:'))).length;
  const allQ = ok.filter((r) => r.raw?.clarifying_question).length;
  L.push(`| Уточняющий вопрос модели с битым текстом, заменён готовым | ${badQ} из ${allQ} |`);
  L.push(`| Время ответа модели, медиана / 95-й перцентиль | ${(q(0.5) / 1000).toFixed(1)} с / ${(q(0.95) / 1000).toFixed(1)} с |`);
  L.push(`| Токены на запрос в среднем, вход / выход | ${avg(ok.map((r) => r.inputTokens))} / ${avg(ok.map((r) => r.outputTokens))} |`);
  L.push('');

  L.push('## По полям', '', '| Поле | Найдено верно | Придумано при пустом |', '|---|---|---|');
  for (const f of FIELDS) {
    const lab = ok.filter((r) => r.fields[f]);
    const good = lab.filter((r) => r.fields[f]!.ok).length;
    const inv = ok.filter((r) => r.invented.includes(f)).length;
    const empty = ok.filter((r) => r.empty.includes(f)).length;
    L.push(`| ${FIELD_RU[f]} | ${frac(good, lab.length)} | ${inv} из ${empty} |`);
  }
  L.push('', `Проверка guard убрала значений: ${ok.reduce((s, r) => s + r.guardDropped.length, 0)}.`);
  const drops = ok.filter((r) => r.guardDropped.length);
  for (const r of drops) L.push(`- №${r.id}: ${r.guardDropped.join('; ')}`);
  L.push('');

  L.push('## Расхождения с разметкой', '');
  const show = (v: unknown) => (v === null || v === undefined ? '∅' : Array.isArray(v) ? v.join(' / ') : String(v));
  for (const r of rs) {
    const issues: string[] = [];
    if (r.error) issues.push(`ошибка API: ${r.error}`);
    if (!r.error && !r.intentOk) issues.push(`тип: ждали ${show(r.intentWant)}, получили ${show(r.intentGot)}`);
    for (const f of FIELDS) {
      const v = r.fields[f];
      if (v && !v.ok) issues.push(`${FIELD_RU[f]}: ждали «${show(v.want)}», получили «${show(v.got)}»`);
    }
    for (const f of r.invented) issues.push(`${FIELD_RU[f]} придумано: «${show(r.output ? pick(r.output, f) : null)}»`);
    if (r.items && r.items.hit < r.items.total) {
      const got = (r.output?.items ?? []).map((i) => `${i.name} × ${i.quantity ?? '∅'}`).join('; ');
      issues.push(`позиции ${r.items.hit} из ${r.items.total}: ${got || 'пусто'}`);
    }
    if (r.clarify && r.clarify.want !== r.clarify.got) {
      const asked = r.output ? clarifyingQuestion(r.output) : '∅';
      issues.push(r.clarify.want ? 'уточнение нужно, но не задано' : `лишнее уточнение: «${asked}»`);
    }
    if (r.urgency && r.urgency.want !== r.urgency.got) issues.push(`срочность: ждали ${r.urgency.want}, получили ${r.urgency.got}`);
    if (issues.length) L.push(`- **№${r.id}** «${r.text.length > 90 ? `${r.text.slice(0, 90)}…` : r.text}» — ${issues.join('; ')}`);
  }
  L.push('');
  return L.join('\n');
}

await main();
