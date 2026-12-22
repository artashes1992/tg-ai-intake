import { loadConfig, type Config } from './config.js';
import { IntakeBot } from './flow.js';
import { FallbackExtractor, GeminiExtractor, OpenAICompatExtractor, type Extractor } from './llm.js';
import { SheetsClient } from './sheets.js';
import { SheetsStore } from './store.js';
import { TelegramClient } from './telegram.js';

/** Clients live at module level so a warm serverless instance reuses the Google access token. */
let cached: { config: Config; bot: IntakeBot; store: SheetsStore; tg: TelegramClient } | null = null;

export function getApp() {
  if (cached) return cached;
  const config = loadConfig();
  const sheets = new SheetsClient(config.serviceAccount);
  const store = new SheetsStore(sheets, { sheetId: config.sheetId, publicSheetId: config.publicSheetId });
  const tg = new TelegramClient(config.telegramToken);
  const extractor: Extractor =
    config.llmProvider === 'openai'
      ? new OpenAICompatExtractor({
          baseUrl: config.openaiBaseUrl,
          apiKey: config.openaiApiKey,
          model: config.openaiModel,
          reasoningEffort: config.openaiReasoningEffort,
          timeoutMs: 25_000,
        })
      : new FallbackExtractor(
          [config.geminiModel, ...config.geminiFallbackModels].map(
            (model) => new GeminiExtractor({ apiKey: config.geminiApiKey, model, timeoutMs: 15_000 }),
          ),
        );
  const bot = new IntakeBot({ tg, store, extractor, config });
  cached = { config, bot, store, tg };
  return cached;
}
