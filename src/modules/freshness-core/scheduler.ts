export type PilotSnapshot<T> = { data: T; cursor: string; validUntil?: number };
/** One read queue per client context, shared by every refresh trigger. No write API. */
export class PilotScheduler<T> {
  private generation = 0;
  private dirty = false;
  private running: Promise<void> | null = null;
  private abort = new AbortController();
  cursor: string | null = null;
  data: T | null = null;
  private baseState: 'syncing' | 'current' | 'stale' | 'unavailable' | 'denied' = 'syncing';
  private validUntil = 0;
  get state() { return this.baseState === 'current' && Date.now() >= this.validUntil ? 'stale' : this.baseState; }
  private set state(value: typeof this.baseState) { this.baseState = value; this.changed(); }
  reads = 0;
  maxConcurrentReads = 0;
  private seen = new Set<string>();
  private retry: ReturnType<typeof setTimeout> | null = null;
  private safety: ReturnType<typeof setInterval> | null = null;
  private failures = 0;
  private stopped = false;
  private dataValidUntil = Infinity;
  constructor(private read: (signal: AbortSignal) => Promise<PilotSnapshot<T>>, private changed = () => {}, private eventType = 'linehaul.trip.changed.v1') {}
  startSafetyNet(reconcile: (cursor: string, signal: AbortSignal) => Promise<{ resync: boolean; cursor?: string; events?: { id: string; type?: string }[] }>, intervalMs = 60000) {
    if (this.safety) clearInterval(this.safety);
    let checking = false;
    this.safety = setInterval(async () => {
      if (this.stopped || checking || !this.cursor) return;
      checking = true;
      const generation = this.generation;
      try {
        const result = await reconcile(this.cursor, this.abort.signal);
        if (generation !== this.generation || this.stopped) return;
        if (result.resync) await this.resync();
        else if (result.events?.length) await this.hint({ cursor: result.cursor!, events: result.events });
        else if (Date.now() >= this.dataValidUntil) await this.refresh();
        else this.validUntil = Math.min(this.dataValidUntil, Date.now() + 90000);
      } catch (error) {
        if (generation !== this.generation) return;
        if (this.isDenied(error)) this.deny();
        else { this.disconnected(); await this.refresh(); }
      }
      finally { checking = false; }
    }, intervalMs);
    (this.safety as unknown as { unref?: () => void }).unref?.();
  }
  stop() {
    this.stopped = true; this.generation++; this.abort.abort();
    this.dirty = false;
    if (this.retry) clearTimeout(this.retry);
    if (this.safety) clearInterval(this.safety);
    this.cursor = null; this.data = null; this.state = 'unavailable';
  }
  disconnected() { if (this.state === 'current') this.state = 'stale'; }
  resync() {
    if (this.stopped || this.state === 'denied') return Promise.resolve();
    this.changeContext(this.read);
    return this.refresh();
  }
  changeContext(read: (signal: AbortSignal) => Promise<PilotSnapshot<T>>) {
    this.resetContext(read);
    this.state = 'syncing';
  }
  private resetContext(read: (signal: AbortSignal) => Promise<PilotSnapshot<T>>) {
    this.generation++;
    if (this.retry) clearTimeout(this.retry);
    this.abort.abort();
    this.abort = new AbortController();
    this.read = read;
    this.cursor = null;
    this.data = null;
    this.seen.clear();
    this.dirty = true;
  }
  private isDenied(error: unknown) {
    const status = (error as { status?: number } | null)?.status;
    return status === 401 || status === 403;
  }
  deny() {
    this.resetContext(this.read);
    this.dirty = false;
    this.state = 'denied';
  }
  hint(value: { cursor: string; events: { id: string; type?: string }[] }) {
    if (this.stopped || this.state === 'denied') return Promise.resolve();
    if (value.events.length > 100 || value.events.some(event => event.type !== this.eventType)) return this.resync();
    const newEvents = value.events.filter(e => !this.seen.has(e.id));
    if (!newEvents.length && !this.dirty) return this.running || Promise.resolve();
    // Recording dirty state precedes processing the hint cursor. The displayed
    // snapshot still advances only after a successful authoritative read.
    if (newEvents.length) {
      this.dirty = true;
      this.state = 'stale';
      for (const event of newEvents) this.seen.add(event.id);
      if (this.seen.size > 256) { this.seen.clear(); this.cursor = null; }
    }
    return this.refresh();
  }
  refresh(): Promise<void> {
    if (this.stopped || this.state === 'denied') return Promise.resolve();
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    this.dirty = true;
    if (this.running) return this.running;
    this.running = this.drain().finally(() => { this.running = null; });
    return this.running;
  }
  private async drain() {
    // Coalesce ready/focus/manual/fallback/hint calls in the same short window.
    await new Promise(resolve => setTimeout(resolve, 25));
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      const generation = this.generation, signal = this.abort.signal, read = this.read;
      this.reads++;
      this.maxConcurrentReads = Math.max(this.maxConcurrentReads, 1);
      try {
        const result = await read(signal);
        if (generation !== this.generation || signal.aborted) continue;
        this.data = result.data;
        this.cursor = result.cursor;
        this.dataValidUntil = result.validUntil ?? Infinity;
        this.validUntil = Math.min(this.dataValidUntil, Date.now() + 90000);
        this.failures = 0;
        this.state = this.dirty ? 'stale' : 'current';
      } catch (error) {
        if (generation !== this.generation) continue;
        if (this.isDenied(error)) {
          this.deny();
          break;
        }
        this.state = this.data ? 'stale' : 'unavailable';
        // Keep retry pending, but do not spin automatically on failed reads.
        this.dirty = true;
        if (this.retry) clearTimeout(this.retry);
        const delay = Math.max(250, Math.random() * Math.min(30000, 1000 * 2 ** this.failures++));
        this.retry = setTimeout(() => { this.retry = null; void this.refresh(); }, delay);
        (this.retry as unknown as { unref?: () => void }).unref?.();
        break;
      }
    }
  }
}
