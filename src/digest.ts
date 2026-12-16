import { INTENT_RU, type RequestRecord } from './domain.js';
import { escapeHtml } from './telegram.js';
import { isoDate } from './time.js';

/** Morning summary for the manager: what is open, what is overdue, what came in the last day. */
export function digestText(all: RequestRecord[], now: Date, timeZone: string): string {
  const today = isoDate(now, timeZone);
  const yesterday = isoDate(new Date(now.getTime() - 86_400_000), timeZone);
  const open = all.filter((r) => r.status === 'new' || r.status === 'in_progress');
  const fresh = all.filter((r) => r.createdAt.slice(0, 10) >= yesterday);
  const overdue = open.filter((r) => r.deadlineDate && r.deadlineDate < today);
  const dueToday = open.filter((r) => r.deadlineDate === today);
  const line = (r: RequestRecord) =>
    `№${r.id} · ${INTENT_RU[r.intent]}${r.urgency === 'high' ? ' · 🔥' : ''} — ${escapeHtml(r.summary)}`;
  const parts = [
    '<b>Заявки на утро</b>',
    `Новых за сутки: ${fresh.length}. Открыто: ${open.length} (новых ${open.filter((r) => r.status === 'new').length}, в работе ${open.filter((r) => r.status === 'in_progress').length}).`,
  ];
  if (overdue.length) parts.push(`\n⏰ <b>Срок прошёл</b>\n${overdue.map(line).join('\n')}`);
  if (dueToday.length) parts.push(`\n📅 <b>Срок сегодня</b>\n${dueToday.map(line).join('\n')}`);
  const waiting = open.filter((r) => r.status === 'new' && !overdue.includes(r) && !dueToday.includes(r));
  if (waiting.length) parts.push(`\n🆕 <b>Ждут ответа</b>\n${waiting.slice(0, 15).map(line).join('\n')}`);
  return parts.join('\n');
}
