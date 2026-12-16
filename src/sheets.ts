import { createSign } from 'node:crypto';
import type { ServiceAccount } from './config.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** Signed JWT for the OAuth 2.0 service account flow (RFC 7523). */
export function signJwt(sa: ServiceAccount, scope: string, nowSec: number): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({ iss: sa.clientEmail, scope, aud: TOKEN_URL, iat: nowSec, exp: nowSec + 3600 }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(sa.privateKey))}`;
}

export class SheetsError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'SheetsError';
  }
}

export type Cell = string | number | boolean | null;

/** Google Sheets API v4 over fetch, authorized as a service account. */
export class SheetsClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly sa: ServiceAccount,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > Date.now()) return this.token.value;
    const assertion = signJwt(this.sa, SHEETS_SCOPE, Math.floor(Date.now() / 1000));
    const resp = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await resp.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!resp.ok || !body.access_token) {
      throw new SheetsError(`Google OAuth: ${body.error_description ?? `HTTP ${resp.status}`}`, resp.status);
    }
    this.token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }

  private async request<T>(method: string, url: string, body?: unknown): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const resp = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${await this.accessToken()}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
      if ((resp.status === 429 || resp.status >= 500) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 700 * attempt));
        continue;
      }
      const data = (await resp.json().catch(() => ({}))) as T & { error?: { message?: string } };
      if (!resp.ok) throw new SheetsError(`Sheets API: ${data.error?.message ?? `HTTP ${resp.status}`}`, resp.status);
      return data;
    }
  }

  private url(spreadsheetId: string, path = ''): string {
    return `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}${path}`;
  }

  async get(spreadsheetId: string, range: string): Promise<Cell[][]> {
    const r = await this.request<{ values?: Cell[][] }>(
      'GET',
      this.url(spreadsheetId, `/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE`),
    );
    return r.values ?? [];
  }

  /** RAW: values are stored as typed; a text starting with «=» stays text, so no formula injection. */
  async append(spreadsheetId: string, range: string, rows: Cell[][]): Promise<void> {
    await this.request(
      'POST',
      this.url(spreadsheetId, `/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`),
      { values: rows },
    );
  }

  async update(spreadsheetId: string, range: string, rows: Cell[][]): Promise<void> {
    await this.request('PUT', this.url(spreadsheetId, `/values/${encodeURIComponent(range)}?valueInputOption=RAW`), {
      values: rows,
    });
  }

  async batchUpdate(spreadsheetId: string, requests: unknown[]): Promise<void> {
    await this.request('POST', this.url(spreadsheetId, ':batchUpdate'), { requests });
  }

  async sheetTitles(spreadsheetId: string): Promise<{ title: string; sheetId: number }[]> {
    const r = await this.request<{ sheets?: { properties: { title: string; sheetId: number } }[] }>(
      'GET',
      this.url(spreadsheetId, '?fields=sheets.properties(title,sheetId)'),
    );
    return (r.sheets ?? []).map((s) => s.properties);
  }
}
