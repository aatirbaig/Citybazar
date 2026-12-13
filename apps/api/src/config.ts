export interface AppConfig {
  databaseUrl: string;
  sessionTtlHours: number;
  loginMaxFailures: number;
  loginLockMinutes: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.APP_DATABASE_URL;
  if (!databaseUrl) throw new Error('APP_DATABASE_URL is required (connect as the non-owner app role so RLS applies)');
  return {
    databaseUrl,
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 12),
    loginMaxFailures: Number(env.LOGIN_MAX_FAILURES ?? 5),
    loginLockMinutes: Number(env.LOGIN_LOCK_MINUTES ?? 15),
  };
}
export const APP_CONFIG = Symbol('APP_CONFIG');
