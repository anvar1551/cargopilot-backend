import { FreshnessReadBudget, TripFreshness } from '../../src/modules/freshness-core/client';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 80; i++) {
    if (check()) return;
    await sleep(20);
  }
  throw Error('Coordinator condition not reached');
}
function source(snapshot: (signal: AbortSignal) => Promise<{ data: string; cursor: string }>) {
  return {
    snapshot, fallback: async () => 'fallback', reconcile: async () => ({ resync: false }),
    connect: (_: string, handlers: { ready: () => void }) => handlers.ready(),
  };
}

it('replaces a selected trip even when its cancelled read never settles', async () => {
  const view = new TripFreshness<string>();
  let oldSignal: AbortSignal | undefined;
  try {
    view.select('A', source(signal => { oldSignal = signal; return new Promise(() => {}); }));
    await until(() => !!oldSignal);
    view.select('B', source(async () => ({ data: 'B', cursor: 'B' })));
    expect(oldSignal?.aborted).toBe(true);
    await until(() => view.get().connected);
    expect(view.get()).toMatchObject({ key: 'B', data: 'B', state: 'current' });
  } finally { view.clear(); }
});

it('bounds underlying reads even when both abandoned readers ignore abort', async () => {
  const budget = new FreshnessReadBudget(1000);
  const a = new AbortController(), b = new AbortController();
  const finished: ((value: string) => void)[] = [];
  const read = () => new Promise<string>(resolve => finished.push(resolve));
  const first = budget.run(a.signal, read);
  const second = budget.run(b.signal, read);
  try {
    await until(() => finished.length === 2);
    a.abort(); b.abort();
    await Promise.all([expect(first).rejects.toThrow('cancelled'), expect(second).rejects.toThrow('cancelled')]);
    await expect(budget.run(new AbortController().signal, read)).rejects.toThrow('unavailable');
    expect(finished).toHaveLength(2);
    finished[0]('late A');
    await sleep(0);
    await expect(budget.run(new AbortController().signal, async () => 'next')).resolves.toBe('next');
  } finally { finished.forEach(resolve => resolve('cleanup')); }
});

it.each([401, 403])('clears immediately on transport %i and ignores a late authorized snapshot', async status => {
  const view = new TripFreshness<string>();
  let count = 0, rejectStream: ((error: unknown) => void) | undefined;
  let complete: ((value: { data: string; cursor: string }) => void) | undefined;
  const adapter = source(async () => {
    if (++count === 1) return { data: 'visible', cursor: 'opaque' };
    return new Promise(resolve => { complete = resolve; });
  });
  const connect = (_cursor: string, handlers: { ready: () => void; lost: (error?: unknown) => void }) => {
    rejectStream = handlers.lost;
    handlers.ready();
  };
  try {
    view.select('selected', { ...adapter, connect });
    await until(() => !!rejectStream);
    const refresh = view.refresh();
    await until(() => !!complete);
    rejectStream!({ status });
    expect(view.get()).toMatchObject({ data: null, connected: false, state: 'denied' });
    complete!({ data: 'late', cursor: 'late' });
    await refresh;
    expect(view.get()).toMatchObject({ data: null, state: 'denied' });
  } finally { view.clear(); }
});

it('falls back to authorized polling when an uninstalled feed returns 404', async () => {
  const view = new TripFreshness<string>();
  try {
    view.select('selected', source(async () => { throw { status: 404 }; }));
    await until(() => view.get().state === 'current');
    expect(view.get()).toMatchObject({ data: 'fallback', connected: false });
  } finally { view.clear(); }
});

it('keeps a successful snapshot current while a new push handshake is unavailable', async () => {
  const view = new TripFreshness<string>();
  const adapter = source(async () => ({ data: 'authorized poll', cursor: 'opaque' }));
  try {
    view.select('selected', { ...adapter, connect: (_, handlers: { lost: () => void }) => handlers.lost() });
    await until(() => view.get().state === 'current');
    expect(view.get()).toMatchObject({ data: 'authorized poll', connected: false, state: 'current' });
  } finally { view.clear(); }
});

it.each([401, 403])('receiving denial %i fences a pending receiving refetch', async status => {
  const view = new TripFreshness<string>(undefined, 'warehouse.receiving.changed.v1');
  let lost: ((error: unknown) => void) | undefined;
  let hint: ((value: { cursor: string; events: { id: string; type: string }[] }) => void) | undefined;
  let complete: ((value: { data: string; cursor: string }) => void) | undefined;
  let signal: AbortSignal | undefined;
  let reads = 0;
  try {
    view.select('selected-order', {
      ...source(async readSignal => {
        if (++reads === 1) return { data: 'before', cursor: 'opaque' };
        signal = readSignal;
        return new Promise(resolve => { complete = resolve; });
      }),
      connect: (_, handlers) => {
        lost = handlers.lost;
        hint = handlers.hint;
        handlers.ready();
      },
    });
    await until(() => !!hint);
    hint!({ cursor: 'opaque', events: [{ id: 'receipt', type: 'warehouse.receiving.changed.v1' }] });
    await until(() => !!complete);
    lost!({ status });
    expect(signal?.aborted).toBe(true);
    expect(view.get()).toMatchObject({ data: null, connected: false, state: 'denied' });
    complete!({ data: 'late receipt', cursor: 'late' });
    await sleep(30);
    expect(view.get()).toMatchObject({ data: null, state: 'denied' });
  } finally { view.clear(); }
});

it('trip and receiving views share one physical two-read budget', async () => {
  const budget = new FreshnessReadBudget();
  const trip = new TripFreshness<string>(budget);
  const receiving = new TripFreshness<string>(budget, 'warehouse.receiving.changed.v1');
  const pending: ((value: { data: string; cursor: string }) => void)[] = [];
  let started = 0;
  const stall = source(async () => { started++; return new Promise(resolve => pending.push(resolve)); });
  try {
    trip.select('trip', stall);
    receiving.select('order A', stall);
    await until(() => started === 2);
    receiving.select('order B', source(async () => { started++; return { data: 'B', cursor: 'B' }; }));
    await until(() => receiving.get().state === 'unavailable');
    expect(started).toBe(2);
    pending[1]({ data: 'A', cursor: 'A' });
    await sleep(0);
    await receiving.refresh();
    expect(receiving.get()).toMatchObject({ key: 'order B', data: 'B', state: 'current' });
    expect(started).toBe(3);
  } finally { trip.clear(); receiving.clear(); pending.forEach(resolve => resolve({ data: '', cursor: '' })); }
});
