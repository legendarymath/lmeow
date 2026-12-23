// A small map in memory that forgets its oldest entry when full. The explorer keeps
// node answers here so a crowd of visitors costs the node the same as one visitor.
export class BoundedCache<V> {
  private readonly map = new Map<string, V>();
  readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }

  delete(key: string, only?: V): void {
    if (only === undefined || this.map.get(key) === only) this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}

// Runs fn over items with at most `limit` calls in flight, keeping the order.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
