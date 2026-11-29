export class Cache<Value> {
  private readonly values = new Map<
    string,
    { value: Value; expiresAt: number }
  >();

  private readonly pending = new Map<string, Promise<Value>>();
  private readonly counters = { hits: 0, misses: 0, coalesced: 0, loads: 0 };

  constructor(
    private readonly ttlMs: number,
    private readonly maxSize: number
  ) {}

  async get(key: string, load: () => Promise<Value>): Promise<Value> {
    const cached = this.values.get(key);
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      this.counters.hits++;
      return cached.value;
    }

    this.counters.misses++;
    this.values.delete(key);
    const pending = this.pending.get(key);
    if (pending !== undefined) {
      // If there's no pending request for this key (bear)
      this.counters.coalesced++;
      return await pending;
    }

    this.counters.loads++;
    // If there's a promise for this key, wait for the result
    const promise = Promise.resolve().then(load);
    this.pending.set(key, promise);
    try {
      const value = await promise;
      // An invalidation can occur while this load is still running.
      if (this.pending.get(key) === promise) {
        if (this.values.size >= this.maxSize) {
          const oldest = this.values.keys().next();
          if (oldest.done !== true) this.values.delete(oldest.value);
        }
        this.values.set(key, { value, expiresAt: Date.now() + this.ttlMs });
      }
      return value;
    } finally {
      if (this.pending.get(key) === promise) this.pending.delete(key);
    }
  }

  clear(): void {
    this.values.clear();
    this.pending.clear();
  }

  metrics(): Readonly<typeof this.counters> {
    return { ...this.counters };
  }
}
