/**
 * Rebuilds the public copy of «Заявки» from the main sheet with the current masking rules.
 * Run after changing what is hidden: status updates touch only the status cells of the copy.
 */
import { parseServiceAccount } from '../src/config.js';
import { SheetsClient } from '../src/sheets.js';
import { requestToRow, SheetsStore } from '../src/store.js';
import { loadEnv, need } from './env.js';

loadEnv();
const publicId = need('PUBLIC_SHEET_ID');
const sheets = new SheetsClient(parseServiceAccount(need('GOOGLE_SERVICE_ACCOUNT')));
const store = new SheetsStore(sheets, { sheetId: need('SHEET_ID'), publicSheetId: publicId });
const all = (await store.listAll()).sort((a, b) => a.id - b.id);
const current = await sheets.get(publicId, 'Заявки!A2:A');
const rows = all.map((r) => requestToRow(r, true));
// blank rows below, if the copy had more lines than the main sheet
while (rows.length < current.length) rows.push(rows[0] ? rows[0].map(() => '') : []);
if (rows.length > 0) await sheets.update(publicId, `Заявки!A2:V${rows.length + 1}`, rows);
console.log(`Открытая копия пересобрана: ${all.length} заявок`);
