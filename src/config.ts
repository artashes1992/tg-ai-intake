export interface ServiceAccount {
  clientEmail: string;
  privateKey: string;
}

export interface Config {
  telegramToken: string;
  webhookSecret: string;
  /** gemini (default) or openai: any OpenAI-compatible API — Ollama or vLLM on your own server, LM Studio, OpenAI. */
  llmProvider: 'gemini' | 'openai';
  /** Empty when llmProvider is openai. */
  geminiApiKey: string;
  geminiModel: string;
  /** Models tried in order when the main one is overloaded or out of quota. */
  geminiFallbackModels: string[];
  /** OpenAI-compatible API (llmProvider openai): base URL with /v1, key if the server needs one, model name. */
  openaiBaseUrl: string;
  openaiApiKey: string | null;
  openaiModel: string;
  /** reasoning_effort for thinking models (none = off); null = not sent. */
  openaiReasoningEffort: string | null;
  serviceAccount: ServiceAccount;
  /** Main spreadsheet: tabs «Заявки», «Диалоги», «Журнал». */
  sheetId: string;
  /** Optional copy of «Заявки» with phones, e-mails and names masked (for a table open to everyone). */
  publicSheetId: string | null;
  /** Link to the table that is shown to customers in /start (optional). */
  publicSheetUrl: string | null;
  /** Chat that receives request cards (a manager or a group). Not set: cards go nowhere. */
  managerChatId: number | null;
  /** Show the customer the manager's card with working buttons (for a showcase bot). */
  showManagerView: boolean;
  companyName: string;
  timeZone: string;
  rateLimitPerHour: number;
  maxVoiceSeconds: number;
  cronSecret: string | null;
}

export class ConfigError extends Error {}

function req(env: Record<string, string | undefined>, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new ConfigError(`Не задана переменная окружения ${name}`);
  return v;
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v.trim() === '') return dflt;
  return ['1', 'true', 'yes', 'да'].includes(v.trim().toLowerCase());
}

function int(v: string | undefined, dflt: number): number {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

/** Service account JSON: as is or base64-encoded (convenient for hosting env settings). */
export function parseServiceAccount(raw: string): ServiceAccount {
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  const j = JSON.parse(text) as { client_email?: string; private_key?: string };
  if (!j.client_email || !j.private_key) throw new ConfigError('В GOOGLE_SERVICE_ACCOUNT нет client_email или private_key');
  return { clientEmail: j.client_email, privateKey: j.private_key.replace(/\\n/g, '\n') };
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const manager = env.MANAGER_CHAT_ID?.trim();
  const provider = env.LLM_PROVIDER?.trim().toLowerCase() || 'gemini';
  if (provider !== 'gemini' && provider !== 'openai') {
    throw new ConfigError(`LLM_PROVIDER: ожидается gemini или openai, получено «${provider}»`);
  }
  return {
    telegramToken: req(env, 'TELEGRAM_BOT_TOKEN'),
    webhookSecret: req(env, 'TELEGRAM_WEBHOOK_SECRET'),
    llmProvider: provider,
    geminiApiKey: provider === 'gemini' ? req(env, 'GEMINI_API_KEY') : (env.GEMINI_API_KEY?.trim() ?? ''),
    geminiModel: env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite',
    geminiFallbackModels: (env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.1-flash-lite')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean),
    openaiBaseUrl: env.OPENAI_BASE_URL?.trim() || 'http://127.0.0.1:11434/v1',
    openaiApiKey: env.OPENAI_API_KEY?.trim() || null,
    openaiModel: provider === 'openai' ? req(env, 'OPENAI_MODEL') : (env.OPENAI_MODEL?.trim() ?? ''),
    openaiReasoningEffort: env.OPENAI_REASONING_EFFORT?.trim() || null,
    serviceAccount: parseServiceAccount(req(env, 'GOOGLE_SERVICE_ACCOUNT')),
    sheetId: req(env, 'SHEET_ID'),
    publicSheetId: env.PUBLIC_SHEET_ID?.trim() || null,
    publicSheetUrl: env.PUBLIC_SHEET_URL?.trim() || null,
    managerChatId: manager && /^-?\d+$/.test(manager) ? Number(manager) : null,
    showManagerView: bool(env.SHOW_MANAGER_VIEW, false),
    companyName: env.COMPANY_NAME?.trim() || 'Компания',
    timeZone: env.TIME_ZONE?.trim() || 'Europe/Moscow',
    rateLimitPerHour: int(env.RATE_LIMIT_PER_HOUR, 20),
    maxVoiceSeconds: int(env.MAX_VOICE_SECONDS, 120),
    cronSecret: env.CRON_SECRET?.trim() || null,
  };
}
