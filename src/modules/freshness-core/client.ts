import { PilotScheduler, type PilotSnapshot } from './scheduler';

export type Hint = { cursor: string; events: { id: string; type: string }[] };
type Replay = { resync: boolean; cursor?: string; events?: Hint['events'] };
export type FreshnessView<T> = {
  key: string | null;
  data: T | null;
  state: PilotScheduler<T>['state'];
  connected: boolean;
};
export function readStatus(error: unknown) {
  const value = error as { status?: number; response?: { status?: number } } | null;
  return value?.response?.status ?? value?.status;
}
export function accessDenied(error: unknown) {
  return [401, 403, 409].includes(readStatus(error) ?? 0);
}
export function hintValue(value: unknown): Hint {
  const hint = value as Partial<Hint> | null;
  if (!hint || typeof hint.cursor !== 'string' || hint.cursor.length > 2048 ||
      !Array.isArray(hint.events) || hint.events.length > 100 ||
      hint.events.some(event => typeof event?.id !== 'string' || typeof event?.type !== 'string'))
    throw Error('Invalid freshness hint');
  return hint as Hint;
}
type Connection = {
  ready: () => void;
  lost: (error?: unknown) => void;
  hint: (value: Hint) => void;
  resync: () => void;
};
type Adapter<T> = {
  snapshot: (signal: AbortSignal) => Promise<PilotSnapshot<T>>;
  fallback: (signal: AbortSignal) => Promise<T>;
  reconcile: (cursor: string, signal: AbortSignal) => Promise<Replay>;
  connect: (cursor: string, handlers: Connection, signal: AbortSignal) => void;
};

/** Keep a bounded number of actual reads, including adapters that ignore abort.
 * A retired read cannot hold up the next selection while one slot is free. */
export class FreshnessReadBudget {
  private active = 0;
  constructor(private readonly timeoutMs = 8000) {}
  run<T>(parent: AbortSignal, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (parent.aborted || this.active >= 2) return Promise.reject(Error('Freshness read unavailable'));
    const controller = new AbortController();
    this.active++;
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer);
        parent.removeEventListener('abort', cancel);
        controller.abort();
        reject(Error('Freshness read cancelled'));
      };
      const timer = setTimeout(cancel, this.timeoutMs);
      parent.addEventListener('abort', cancel, { once: true });
      void Promise.resolve().then(() => {
        if (controller.signal.aborted) throw Error('Freshness read cancelled');
        return read(controller.signal);
      }).then(resolve, reject).finally(() => {
        this.active--;
        clearTimeout(timer);
        parent.removeEventListener('abort', cancel);
      });
    });
  }
}

/** App-owned coordinator for the one selected trip. All pilot reads share a budget. */
export class TripFreshness<T> {
  private listeners = new Set<() => void>();
  private view: FreshnessView<T> = { key: null, data: null, state: 'syncing', connected: false };
  constructor(
    private budget = new FreshnessReadBudget(),
    private eventType = 'linehaul.trip.changed.v1',
    private keepPolling = false,
  ) {}
  private release = () => {};
  private authorize = () => {};
  private reload = async () => {};
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get = () => this.view;
  refresh = () => this.reload();
  deny = () => this.authorize();
  clear = () => this.release();

  select(key: string, adapter: Adapter<T>) {
    this.clear();
    let closed = false, connected = false, failures = 0;
    let channel: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      if (closed) return;
      this.view = { key, data: scheduler.data, state: scheduler.state, connected };
      for (const listener of this.listeners) listener();
    };
    const closeChannel = () => {
      const old = channel;
      channel = undefined;
      connected = false;
      old?.abort();
    };
    const reportDenied = () => {
      closeChannel();
      if (retry) clearTimeout(retry);
      retry = undefined;
      scheduler.deny();
    };
    const connect = () => {
      if (closed || channel || retry || !scheduler.cursor || scheduler.state === 'denied') return;
      const attempt = new AbortController();
      channel = attempt;
      const current = () => !closed && channel === attempt;
      const lost = (error?: unknown) => {
        if (!current()) return;
        const wasConnected = connected;
        closeChannel();
        if (accessDenied(error)) { reportDenied(); return; }
        if (wasConnected) scheduler.disconnected();
        publish();
        const delay = Math.min(15000, 750 * 2 ** Math.min(failures++, 5));
        retry = setTimeout(() => {
          retry = undefined;
          void scheduler.refresh().then(connect);
        }, delay * (0.75 + Math.random() * 0.5));
      };
      try {
        adapter.connect(scheduler.cursor, {
          ready: () => { if (current()) { connected = true; failures = 0; publish(); } },
          lost,
          hint: event => { if (current()) void scheduler.hint(event); },
          resync: () => lost(),
        }, attempt.signal);
      } catch (error) { lost(error); }
    };
    const scheduler = new PilotScheduler<T>(async signal => {
      try { return await this.budget.run(signal, adapter.snapshot); }
      catch (error) {
        if (accessDenied(error)) throw Object.assign(Error('Trip access denied'), { status: 403 });
        if (signal.aborted) throw error;
        closeChannel();
        return { data: await this.budget.run(signal, async next => {
          try { return await adapter.fallback(next); }
          catch (failure) {
            if (accessDenied(failure)) throw Object.assign(Error('Trip access denied'), { status: 403 });
            throw failure;
          }
        }), cursor: '' };
      }
    }, () => {
      if (scheduler.state === 'denied') closeChannel();
      publish();
      queueMicrotask(connect);
    }, this.eventType);
    scheduler.startSafetyNet(async (cursor, signal) => {
      try { return await this.budget.run(signal, next => adapter.reconcile(cursor, next)); }
      catch (error) {
        if (accessDenied(error)) throw Object.assign(Error('Trip access denied'), { status: 403 });
        throw error;
      }
    });
    const poll = setInterval(() => {
      if (this.keepPolling || !connected || scheduler.state === 'stale') void scheduler.refresh();
      publish();
    }, 30000);
    this.reload = () => scheduler.refresh();
    this.authorize = reportDenied;
    const release = () => {
      if (closed) return;
      closed = true;
      if (retry) clearTimeout(retry);
      clearInterval(poll);
      closeChannel();
      scheduler.stop();
      if (this.release === release) {
        this.view = { key: null, data: null, state: 'syncing', connected: false };
        this.reload = async () => {};
        this.authorize = () => {};
        for (const listener of this.listeners) listener();
      }
    };
    this.release = release;
    publish();
    void scheduler.refresh();
    return release;
  }
}
