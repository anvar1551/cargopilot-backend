type Tx = {
  $queryRawUnsafe<T = unknown>(sql: string, ...args: unknown[]): Promise<T>;
};
type Source = { kind: 'trip' | 'warehouse'; operationId: string };
const pending = new WeakMap<object, Map<string, Source>>();

export function pilotEnabled() {
  if (process.env.CP_FRESHNESS_PILOT !== '1') return false;
  const url = new URL(process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL || 'invalid:');
  if (url.hostname !== '127.0.0.1' || !/^\/cp_worker_[a-f0-9]{12}$/.test(url.pathname)
      || url.pathname !== '/cp_worker_' + process.env.CARGOPILOT_WORKER_RUN_ID
      || process.env.PRISMA_ACCELERATE_URL
      || process.env.DATABASE_URL !== url.href) throw Error('Disposable freshness target required');
  return true;
}

/** Nested domain helpers only collect. The owning transaction appends after its callback. */
export function collectChange(tx: object, source: Source) {
  if (!pilotEnabled()) return;
  const entries = pending.get(tx);
  if (!entries) throw Error('Missing outer freshness transaction boundary');
  if (entries.size >= 128 && !entries.has(`${source.kind}:${source.operationId}`)) throw Error('Freshness capture bound exceeded');
  entries.set(`${source.kind}:${source.operationId}`, source);
}

async function finalize(tx: Tx, entries: Iterable<Source>) {
  const sources = [...entries];
  if (!sources.length) return;
  await tx.$queryRawUnsafe(
    'SELECT freshness.capture($1::jsonb)::text',
    JSON.stringify(sources.map(source => ({ kind: source.kind, operation: source.operationId }))),
  );
}

/** Proxy only changes callback transactions in an explicitly disposable process. */
export function withFreshnessCapture<T extends object>(client: T): T {
  if (!pilotEnabled()) return client;
  return new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key !== '$transaction') return typeof value === 'function' ? value.bind(target) : value;
      if (typeof value !== 'function') throw Error('Transaction method required');
      return (callback: unknown, options?: unknown) => {
        if (typeof callback !== 'function') return value.call(target, callback, options);
        return value.call(target, async (tx: Tx) => {
          const entries = new Map<string, Source>();
          pending.set(tx, entries);
          try {
            const result = await callback(tx);
            await finalize(tx, entries.values());
            return result;
          } finally { pending.delete(tx); }
        }, options);
      };
    },
  });
}
