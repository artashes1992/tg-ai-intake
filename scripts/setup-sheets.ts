/**
 * Prepares the spreadsheet(s): tabs, headers, column widths, a status dropdown.
 * Run once after you share the table with the service account: npm run setup:sheets
 */
import { parseServiceAccount } from '../src/config.js';
import { STATUS_RU, URGENCY_RU } from '../src/domain.js';
import { SheetsClient } from '../src/sheets.js';
import { LOG_HEADERS, REQUEST_HEADERS, SESSION_HEADERS, TAB_LOG, TAB_REQUESTS, TAB_SESSIONS } from '../src/store.js';
import { loadEnv, need } from './env.js';

loadEnv();
const sheets = new SheetsClient(parseServiceAccount(need('GOOGLE_SERVICE_ACCOUNT')));

interface Tab {
  title: string;
  headers: readonly string[];
  widths: number[];
  wrap?: number[];
}

const REQUEST_WIDTHS = [45, 115, 115, 90, 120, 90, 140, 150, 135, 170, 120, 120, 260, 90, 90, 120, 85, 320, 120, 360, 230, 100];
const TABS: Record<string, Tab> = {
  requests: { title: TAB_REQUESTS, headers: REQUEST_HEADERS, widths: REQUEST_WIDTHS, wrap: [12, 17, 20] },
  sessions: { title: TAB_SESSIONS, headers: SESSION_HEADERS, widths: [110, 130, 300, 300, 80, 90, 140, 110, 140, 110, 130, 130] },
  log: { title: TAB_LOG, headers: LOG_HEADERS, widths: [130, 110, 150, 600] },
};

const rgb = (hex: string) => ({
  red: parseInt(hex.slice(1, 3), 16) / 255,
  green: parseInt(hex.slice(3, 5), 16) / 255,
  blue: parseInt(hex.slice(5, 7), 16) / 255,
});

async function setup(spreadsheetId: string, tabs: Tab[], isPublic: boolean) {
  let existing = await sheets.sheetTitles(spreadsheetId);
  const missing = tabs.filter((t) => !existing.some((e) => e.title === t.title));
  if (missing.length) {
    await sheets.batchUpdate(spreadsheetId, missing.map((t) => ({ addSheet: { properties: { title: t.title } } })));
    existing = await sheets.sheetTitles(spreadsheetId);
  }
  const requests: unknown[] = [];
  for (const t of tabs) {
    const sheetId = existing.find((e) => e.title === t.title)?.sheetId;
    if (sheetId === undefined) continue;
    await sheets.update(spreadsheetId, `'${t.title}'!A1`, [[...t.headers]]);
    requests.push(
      { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1 },
          cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: rgb('#E8EEF7'), verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP' } },
          fields: 'userEnteredFormat(textFormat,backgroundColor,verticalAlignment,wrapStrategy)',
        },
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1 },
          cell: { userEnteredFormat: { verticalAlignment: 'TOP', wrapStrategy: 'CLIP' } },
          fields: 'userEnteredFormat(verticalAlignment,wrapStrategy)',
        },
      },
      ...t.widths.map((px, i) => ({
        updateDimensionProperties: {
          range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 },
          properties: { pixelSize: px },
          fields: 'pixelSize',
        },
      })),
      ...(t.wrap ?? []).map((i) => ({
        repeatCell: {
          range: { sheetId, startRowIndex: 1, startColumnIndex: i, endColumnIndex: i + 1 },
          cell: { userEnteredFormat: { wrapStrategy: 'WRAP' } },
          fields: 'userEnteredFormat.wrapStrategy',
        },
      })),
    );
    if (t.title === TAB_REQUESTS) {
      requests.push({
        setDataValidation: {
          range: { sheetId, startRowIndex: 1, startColumnIndex: 3, endColumnIndex: 4 },
          rule: {
            condition: { type: 'ONE_OF_LIST', values: Object.values(STATUS_RU).map((v) => ({ userEnteredValue: v })) },
            showCustomUi: true,
            strict: true,
          },
        },
      });
      const colors: [number, string, string][] = [
        [3, STATUS_RU.new, '#DCEBFF'],
        [3, STATUS_RU.in_progress, '#FFF2CC'],
        [3, STATUS_RU.done, '#D9EAD3'],
        [3, STATUS_RU.rejected, '#EEEEEE'],
        [5, URGENCY_RU.high, '#F4CCCC'],
      ];
      colors.forEach(([column, value, color], index) =>
        requests.push({
          addConditionalFormatRule: {
            index,
            rule: {
              ranges: [{ sheetId, startRowIndex: 1, startColumnIndex: column, endColumnIndex: column + 1 }],
              booleanRule: { condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: value }] }, format: { backgroundColor: rgb(color) } },
            },
          },
        }),
      );
      if (isPublic) {
        requests.push({
          updateDimensionProperties: {
            range: { sheetId, dimension: 'COLUMNS', startIndex: REQUEST_HEADERS.length - 1, endIndex: REQUEST_HEADERS.length },
            properties: { hiddenByUser: true },
            fields: 'hiddenByUser',
          },
        });
      }
    }
  }
  // Remove the empty default sheet («Лист1» / «Sheet1») if it is still there.
  const ours = new Set(tabs.map((t) => t.title));
  for (const e of existing) {
    if (!ours.has(e.title) && /^(Лист|Sheet)\s?1$/.test(e.title)) requests.push({ deleteSheet: { sheetId: e.sheetId } });
  }
  await sheets.batchUpdate(spreadsheetId, requests);
  console.log(`Готово: ${spreadsheetId} (${tabs.map((t) => t.title).join(', ')})`);
}

await setup(need('SHEET_ID'), [TABS.requests!, TABS.sessions!, TABS.log!], false);
if (process.env.PUBLIC_SHEET_ID?.trim()) await setup(process.env.PUBLIC_SHEET_ID.trim(), [TABS.requests!], true);
