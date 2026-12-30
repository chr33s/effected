/**
 * An LRU Map capped at `max`. Locale-keyed memos use one because locales come
 * from client input, so an unbounded memo would let a client grow server memory.
 */
export class BoundedCache<K, V> {
  readonly #entries = new Map<K, V>()
  readonly #max: number

  constructor(max: number) {
    this.#max = max
  }

  get size(): number {
    return this.#entries.size
  }

  has(key: K): boolean {
    return this.#entries.has(key)
  }

  get(key: K): V | undefined {
    const value = this.#entries.get(key)
    if (value !== undefined) {
      // Re-insert as most recently used.
      this.#entries.delete(key)
      this.#entries.set(key, value)
    }
    return value
  }

  set(key: K, value: V): V {
    if (this.#max <= 0) {
      return value
    }
    this.#entries.delete(key)
    if (this.#entries.size >= this.#max) {
      const oldest = this.#entries.keys().next()
      if (oldest.done !== true) {
        this.#entries.delete(oldest.value)
      }
    }
    this.#entries.set(key, value)
    return value
  }

  clear(): void {
    this.#entries.clear()
  }

  /** The cached value for `key`, made and cached with `make` if there is none. */
  getOrSet(key: K, make: () => V): V {
    const cached = this.get(key)
    return cached === undefined ? this.set(key, make()) : cached
  }
}
