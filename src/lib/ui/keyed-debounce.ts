/** Debounce with one timer per key, so work for one key never cancels another's. */
export function createKeyedDebounce(ms: number): (key: string, run: () => void) => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  return (key, run) => {
    clearTimeout(timers.get(key))
    timers.set(key, setTimeout(() => {
      timers.delete(key)
      run()
    }, ms))
  }
}
