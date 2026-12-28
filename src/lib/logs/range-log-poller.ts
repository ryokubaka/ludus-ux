/** One poll result. A null field means that read failed and is ignored. */
export interface RangeLogPollResult {
  /** Whole log text so far. */
  text: string | null
  state: string | null
}

/**
 * Poll one range's log and report what is new. After the returned stop function
 * runs, nothing is reported, even by a read that was already on its way.
 */
export function startRangeLogPoller(opts: {
  read: () => Promise<RangeLogPollResult>
  onLines: (lines: string[]) => void
  onState: (state: string) => void
  onDone: () => void
  intervalMs: number
  isHidden?: () => boolean
}): () => void {
  let stopped = false
  let inFlight = false
  let seen = 0

  const stop = () => {
    stopped = true
    clearInterval(timer)
  }

  const poll = async () => {
    if (stopped || inFlight || opts.isHidden?.()) return
    inFlight = true
    try {
      const { text, state } = await opts.read()
      if (stopped) return
      if (text !== null) {
        const all = text.split("\n").filter((l) => l.trim())
        // Ludus starts the file again for a new deploy.
        const fresh = all.slice(all.length < seen ? 0 : seen)
        seen = all.length
        if (fresh.length > 0) opts.onLines(fresh)
      }
      if (state) {
        opts.onState(state)
        if (state !== "DEPLOYING" && state !== "WAITING") {
          stop()
          opts.onDone()
        }
      }
    } catch {
      // Network hiccup: keep polling.
    } finally {
      inFlight = false
    }
  }

  const timer = setInterval(() => void poll(), opts.intervalMs)
  void poll()
  return stop
}
