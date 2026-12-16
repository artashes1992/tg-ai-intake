/**
 * Which Gemini models answer on this key, and how fast. One extraction per model.
 * Usage: npx tsx scripts/probe-models.ts gemini-2.5-flash gemini-2.5-flash-lite ...
 */
import { GeminiExtractor, LlmError } from '../src/llm.js';
import { loadEnv, need } from './env.js';

loadEnv();
const text =
  'Добрый день! Нужно 20 пачек бумаги А4 и 2 картриджа HP 85A к пятнице, доставка в Казань. Бюджет до 15 тыс. Анна, 8 916 123-45-67';
for (const model of process.argv.slice(2)) {
  const ex = new GeminiExtractor({ apiKey: need('GEMINI_API_KEY'), model });
  try {
    const out = await ex.extract({ text, now: new Date(), timeZone: 'Europe/Moscow' });
    const d = out.data;
    console.log(
      `${model}: OK ${out.latencyMs} ms, tokens ${out.inputTokens}/${out.outputTokens}, attempts ${out.attempts} | ` +
        `${d.intent}, ${d.customer_name}, ${d.phone}, ${d.city}, ${d.items.map((i) => `${i.name}×${i.quantity}`).join('+')}, ` +
        `${d.budget_rub}, ${d.deadline_date}, ${d.urgency}, missing=${d.missing.join(',')}`,
    );
  } catch (e) {
    console.log(`${model}: FAIL ${e instanceof LlmError ? e.kind : ''} ${(e as Error).message.slice(0, 160)}`);
  }
}
