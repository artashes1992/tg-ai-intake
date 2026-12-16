/** Loads .env for local scripts (Node 20.12+). On Vercel the variables come from project settings. */
export function loadEnv(file = '.env'): void {
  try {
    process.loadEnvFile(file);
  } catch {
    /* no .env: use the environment as is */
  }
}

export function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Не задана переменная ${name} (см. .env.example)`);
  return v;
}
