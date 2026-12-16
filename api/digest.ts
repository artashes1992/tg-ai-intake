import { getApp } from '../src/app.js';
import { digestText } from '../src/digest.js';

/** Daily cron (vercel.json). Vercel sends «Authorization: Bearer $CRON_SECRET». */
export async function GET(request: Request): Promise<Response> {
  const { config, store, tg } = getApp();
  if (!config.cronSecret || request.headers.get('authorization') !== `Bearer ${config.cronSecret}`) {
    return new Response('forbidden', { status: 401 });
  }
  if (config.managerChatId === null) return Response.json({ sent: false, reason: 'MANAGER_CHAT_ID не задан' });
  const all = await store.listAll();
  await tg.sendMessage(config.managerChatId, digestText(all, new Date(), config.timeZone));
  return Response.json({ sent: true, requests: all.length });
}
