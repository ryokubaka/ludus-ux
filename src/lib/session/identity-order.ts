/**
 * Decides which impersonation report wins. Reports come from this tab, from
 * other tabs, and from cookie reads that may answer long after they were sent.
 */
export interface IdentityOrder {
  /** A switch made in this tab. */
  local(ts: number): void
  /** A switch announced by another tab. False when a newer one is already known. */
  accept(ts: number | undefined): boolean
  /** Start a cookie read. The returned check is false once anything newer happened. */
  beginRead(): () => boolean
}

export function createIdentityOrder(): IdentityOrder {
  let generation = 0
  let lastTs = 0
  return {
    local(ts) {
      generation++
      lastTs = Math.max(lastTs, ts)
    },
    accept(ts) {
      if (ts !== undefined && ts < lastTs) return false
      generation++
      if (ts !== undefined) lastTs = ts
      return true
    },
    beginRead() {
      const mine = ++generation
      return () => generation === mine
    },
  }
}
