import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_BODY, ROUTES, startServer, type Handler } from '../scripts/serve.js';

let server: Server | null = null;
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

async function serve(routes: Record<string, Handler>): Promise<string> {
  server = startServer(0, '127.0.0.1', routes);
  await new Promise((r) => server!.once('listening', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('scripts/serve.ts: обработчики Vercel на обычном Node', () => {
  it('те же адреса, что на Vercel', () => {
    expect(Object.keys(ROUTES).sort()).toEqual(['GET /api/digest', 'GET /api/health', 'POST /api/telegram']);
  });

  it('передаёт метод, путь, заголовки и тело; возвращает статус, заголовки и ответ', async () => {
    let seen: { method: string; url: string; secret: string | null; body: string } | null = null;
    const base = await serve({
      'POST /api/telegram': async (r) => {
        seen = { method: r.method, url: r.url, secret: r.headers.get('x-telegram-bot-api-secret-token'), body: await r.text() };
        return Response.json({ ok: true }, { status: 201, headers: { 'x-test': '1' } });
      },
    });
    const resp = await fetch(`${base}/api/telegram?x=1`, {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 's3cret', 'content-type': 'application/json' },
      body: JSON.stringify({ update_id: 7, message: { text: 'Привет' } }),
    });
    expect(resp.status).toBe(201);
    expect(resp.headers.get('x-test')).toBe('1');
    expect(await resp.json()).toEqual({ ok: true });
    expect(seen).toEqual({
      method: 'POST',
      url: 'http://localhost/api/telegram?x=1',
      secret: 's3cret',
      body: '{"update_id":7,"message":{"text":"Привет"}}',
    });
  });

  it('чужой метод или адрес → 404, огромное тело → 413, исключение обработчика → 500', async () => {
    const base = await serve({
      'POST /api/telegram': async (r) => new Response(String((await r.text()).length)),
      'GET /api/health': () => {
        throw new Error('boom');
      },
    });
    expect((await fetch(`${base}/api/telegram`)).status).toBe(404);
    expect((await fetch(`${base}/nope`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/api/telegram`, { method: 'POST', body: 'x'.repeat(MAX_BODY + 1) })).status).toBe(413);
    expect(await (await fetch(`${base}/api/telegram`, { method: 'POST', body: 'abc' })).text()).toBe('3');
    expect((await fetch(`${base}/api/health`)).status).toBe(500);
  });

  it('настоящий /api/health отвечает без настроек', async () => {
    const base = await serve(ROUTES);
    expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true, service: 'tg-ai-intake' });
  });
});
