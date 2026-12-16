/**
 * Points Telegram to the deployed webhook and fills in the bot profile.
 * Usage: npm run set-webhook -- https://your-app.vercel.app
 */
import { TelegramClient } from '../src/telegram.js';
import { loadEnv, need } from './env.js';

loadEnv();
const base = (process.argv[2] ?? process.env.PUBLIC_URL ?? '').replace(/\/+$/, '');
if (!/^https:\/\//.test(base)) throw new Error('Укажите адрес приложения: npm run set-webhook -- https://...');

const tg = new TelegramClient(need('TELEGRAM_BOT_TOKEN'));
await tg.call('setWebhook', {
  url: `${base}/api/telegram`,
  secret_token: need('TELEGRAM_WEBHOOK_SECRET'),
  allowed_updates: ['message', 'callback_query'],
  // One update at a time: no races on request numbers and dialog state in the table.
  max_connections: 1,
  drop_pending_updates: true,
});
await tg.call('setMyCommands', {
  commands: [
    { command: 'start', description: 'Как оставить заявку' },
    { command: 'status', description: 'Мои заявки и их статус' },
    { command: 'cancel', description: 'Отменить черновик заявки' },
    { command: 'help', description: 'Помощь' },
  ],
});
await tg.call('setMyDescription', {
  description:
    'Принимаю заявки текстом и голосом. ИИ разбирает сообщение: что нужно, сколько, к какому сроку, бюджет и контакты. ' +
    'Если чего-то не хватает, задам вопрос, покажу заявку на проверку и запишу её в Google Таблицу. ' +
    'Менеджер получает карточку с кнопками, а вы — уведомления о статусе.',
});
await tg.call('setMyShortDescription', { short_description: 'Заявки текстом и голосом → ИИ → Google Таблица' });
console.log(await tg.call('getWebhookInfo', {}));
