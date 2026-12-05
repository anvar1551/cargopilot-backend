import { PilotScheduler } from '../../src/modules/freshness-core/scheduler';
import { collectChange, pilotEnabled, withFreshnessCapture } from '../../src/modules/freshness-core/capture';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
it('default-off capture preserves the original client and rejects a conflicting pilot target', () => {
  const flag = process.env.CP_FRESHNESS_PILOT;
  const target = process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL;
  try {
    delete process.env.CP_FRESHNESS_PILOT;
    const client = {};
    expect(withFreshnessCapture(client)).toBe(client);
    expect(() => collectChange({}, { kind: 'trip', operationId: 'unused' })).not.toThrow();
    process.env.CP_FRESHNESS_PILOT = '1';
    process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL = 'postgresql://127.0.0.1/forbidden-target';
    expect(() => pilotEnabled()).toThrow('Disposable freshness target required');
  } finally {
    if (flag === undefined) delete process.env.CP_FRESHNESS_PILOT; else process.env.CP_FRESHNESS_PILOT = flag;
    if (target === undefined) delete process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL; else process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL = target;
  }
});
async function until(predicate: () => boolean) {
  const end = Date.now() + 3000;
  while (Date.now() < end) { if (predicate()) return; await sleep(20); }
  throw Error('Scheduler condition deadline exceeded');
}

it('retries a lost read response without needing another push or changing a mutation identity', async () => {
  let reads = 0;
  const view = new PilotScheduler(async () => {
    if (++reads === 1) throw Error('Lost read response');
    return { data: 'authoritative', cursor: 'opaque' };
  });
  try {
    await view.refresh();
    expect(view.state).toBe('unavailable');
    await until(() => view.state === 'current');
    expect(reads).toBe(2);
    expect(view.maxConcurrentReads).toBe(1);
  } finally { view.stop(); }
});

it('one query completing cannot advance a different query with an in-flight dirty snapshot', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let firstReads = 0;
  const first = new PilotScheduler(async () => {
    if (++firstReads > 1) await gate;
    return { data: firstReads, cursor: firstReads === 1 ? 'before' : 'after' };
  });
  let secondReads = 0;
  const second = new PilotScheduler(async () => ({ data: ++secondReads, cursor: secondReads === 1 ? 'before' : 'after' }));
  try {
    await Promise.all([first.refresh(), second.refresh()]);
    const hint = { cursor: 'after', events: [{ id: 'event', type: 'linehaul.trip.changed.v1' }] };
    const pending = first.hint(hint);
    await second.hint(hint);
    expect(first.cursor).toBe('before');
    expect(first.state).toBe('stale');
    expect(second.cursor).toBe('after');
    release(); await pending;
    expect(first.cursor).toBe('after');
    await first.hint(hint);
    expect(firstReads).toBe(2);
  } finally { release(); first.stop(); second.stop(); }
});

it('time validity expires and refetches while the durable input cursor is unchanged', async () => {
  let reads = 0;
  const view = new PilotScheduler(async () => ({ data: ++reads, cursor: 'same-input', validUntil: reads === 1 ? Date.now() + 50 : Date.now() + 60000 }));
  try {
    await view.refresh();
    view.startSafetyNet(async () => ({ resync: false, events: [] }), 30);
    await until(() => reads === 2 && view.state === 'current');
    expect(view.cursor).toBe('same-input');
  } finally { view.stop(); }
});

it('denied refetch clears protected data and preserves another query context', async () => {
  let allowed = true;
  const view = new PilotScheduler(async () => {
    if (!allowed) throw Object.assign(Error('Denied'), { status: 403 });
    return { data: 'authorized', cursor: 'opaque' };
  });
  const independent = new PilotScheduler(async () => ({ data: 'independent', cursor: 'other' }));
  try {
    await Promise.all([view.refresh(), independent.refresh()]);
    allowed = false; await view.refresh();
    expect(view.state).toBe('denied'); expect(view.data).toBeNull();
    expect(independent.state).toBe('current');
    expect(independent.data).toBe('independent');
  } finally { view.stop(); independent.stop(); }
});

it.each([401, 403])('reconciliation denial %s immediately fences an uncooperative pending snapshot', async status => {
  let complete!: (value: { data: string; cursor: string }) => void;
  let observedSignal: AbortSignal | undefined;
  let reads = 0;
  const view = new PilotScheduler<string>(async signal => {
    if (++reads === 1) return { data: 'original', cursor: 'original' };
    observedSignal = signal;
    return new Promise(resolve => { complete = resolve; });
  });
  try {
    await view.refresh();
    const pending = view.refresh();
    await until(() => observedSignal !== undefined);
    view.startSafetyNet(async () => { throw Object.assign(Error('Denied'), { status }); }, 30);
    await until(() => view.state === 'denied');
    expect(observedSignal?.aborted).toBe(true);
    expect(view.data).toBeNull();
    expect(view.cursor).toBeNull();
    complete({ data: 'late result', cursor: 'late' });
    await pending;
    await view.resync();
    expect(reads).toBe(2);
    expect(view.data).toBeNull();
    expect(view.state).toBe('denied');
  } finally { view.stop(); }
});
