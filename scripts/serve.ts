/**
 * The same endpoints as on Vercel, on a plain Node server: for running the bot on your own server next to
 * a local model. Telegram sends webhooks only over HTTPS, so put nginx or Caddy in front and run
 * `npm run set-webhook -- https://your-domain`. The morning summary is a GET to /api/digest with
 * «Authorization: Bearer $CRON_SECRET»: call it from cron instead of Vercel Cron.
 * Usage: npm run serve   (HOST, default 127.0.0.1; PORT, default 8080)
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { GET as digest } from '../api/digest.js';
import { GET as health } from '../api/health.js';
import { POST as telegram } from '../api/telegram.js';
import { loadEnv } from './env.js';

export type Handler = (request: Request) => Response | Promise<Response>;

export const ROUTES: Record<string, Handler> = {
  'POST /api/telegram': telegram,
  'GET /api/health': () => health(),
  'GET /api/digest': digest,
};

/** Telegram updates are a few kilobytes; anything near this size is not one. */
export const MAX_BODY = 1_000_000;

class TooLarge extends Error {}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new TooLarge();
    chunks.push(chunk as Buffer);
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) headers.append(k, x);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(new URL(req.url ?? '/', 'http://localhost'), {
    method: req.method,
    headers,
    body: hasBody ? Buffer.concat(chunks) : undefined,
  });
}

export function startServer(port: number, host: string, routes: Record<string, Handler> = ROUTES): Server {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const handler = routes[`${req.method} ${path}`];
    if (!handler) {
      res.writeHead(404).end('not found');
      return;
    }
    try {
      const response = await handler(await toRequest(req));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      if (err instanceof TooLarge) {
        res.writeHead(413).end('too large');
        return;
      }
      console.error(JSON.stringify({ event: 'request_failed', path, message: (err as Error).message }));
      if (!res.headersSent) res.writeHead(500);
      res.end('error');
    }
  });
  return server.listen(port, host);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnv();
  const host = process.env.HOST?.trim() || '127.0.0.1';
  const port = Number(process.env.PORT ?? 8080);
  startServer(port, host).on('listening', () => console.log(`Слушаю http://${host}:${port}`));
}
