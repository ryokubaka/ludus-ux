/** Share one slow read among callers for a short time. Failures are not kept. */
export function sharedRead<T>(ttlMs: number) {
  const cache = new Map<string, { at: number; value: Promise<T> }>()
  return {
    get(key: string, load: () => Promise<T>, fresh = false): Promise<T> {
      const hit = cache.get(key)
      if (!fresh && hit && Date.now() - hit.at < ttlMs) return hit.value
      if (cache.size > 200) cache.clear()
      const value = load()
      cache.set(key, { at: Date.now(), value })
      value.catch(() => {
        if (cache.get(key)?.value === value) cache.delete(key)
      })
      return value
    },
    drop(key: string): void {
      cache.delete(key)
    },
  }
}
