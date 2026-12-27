export function readDatabaseSettings(connectionString: string, source: NodeJS.ProcessEnv) {
  const rawMax = source.DB_POOL_MAX?.trim();
  const poolMax = rawMax ? Number(rawMax) : 10;
  if ((rawMax && !/^\d+$/.test(rawMax)) || !Number.isSafeInteger(poolMax) || poolMax < 1) {
    throw new Error("DB_POOL_MAX must be a positive integer");
  }

  const realtimeUrl = source.REALTIME_DATABASE_URL?.trim();
  if (realtimeUrl) {
    const url = URL.parse(realtimeUrl);
    if (!url || !/^postgres(?:ql)?:\/\//i.test(realtimeUrl)) {
      throw new Error("REALTIME_DATABASE_URL must be a Postgres URL");
    }
  }
  return { poolMax, realtimeUrl: realtimeUrl || connectionString };
}
