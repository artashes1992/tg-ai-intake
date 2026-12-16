export function GET(): Response {
  return Response.json({ ok: true, service: 'tg-ai-intake' });
}
