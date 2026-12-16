import { timingSafeEqual } from 'node:crypto';
import { getApp } from '../src/app.js';
import type { TgUpdate } from '../src/telegram.js';

function sameSecret(a: string | null, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Telegram webhook. Always answers 200 to a valid call, so Telegram does not re-send a failed update forever. */
export async function POST(request: Request): Promise<Response> {
  const { bot, config } = getApp();
  if (!sameSecret(request.headers.get('x-telegram-bot-api-secret-token'), config.webhookSecret)) {
    return new Response('forbidden', { status: 401 });
  }
  let update: TgUpdate;
  try {
    update = (await request.json()) as TgUpdate;
  } catch {
    return new Response('bad request', { status: 400 });
  }
  try {
    await bot.handleUpdate(update);
  } catch (err) {
    console.error(JSON.stringify({ event: 'update_failed', updateId: update.update_id, message: (err as Error).message }));
  }
  return new Response('ok');
}
