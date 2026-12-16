/** Prints the last rows of «Заявки» in the main sheet and in the public copy (for checking after a test). */
import { parseServiceAccount } from '../src/config.js';
import { SheetsClient } from '../src/sheets.js';
import { loadEnv, need } from './env.js';

loadEnv();
const sheets = new SheetsClient(parseServiceAccount(need('GOOGLE_SERVICE_ACCOUNT')));
for (const [label, id] of [['основная', need('SHEET_ID')], ['открытая', process.env.PUBLIC_SHEET_ID ?? '']] as const) {
  if (!id) continue;
  const rows = await sheets.get(id, 'Заявки!A1:V');
  const head = rows[0] ?? [];
  console.log(`--- ${label}: ${rows.length - 1} заявок`);
  for (const row of rows.slice(-2)) {
    if (row === head) continue;
    console.log(head.map((h, i) => `${h}: ${row[i] ?? ''}`).filter((s) => !/: $/.test(s)).join(' | '));
  }
}
