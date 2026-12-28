import { fetchDeployElapsedAnchorMs } from "@/lib/range/range-deploy-elapsed-anchor"

/**
 * Restart a range's deploy log once its history anchor is known. The stream is
 * shared by every page, so a page that moved on must not start it: that would
 * abort the stream of the range now on screen.
 */
export async function restartRangeLogStream(input: {
  rangeId: string
  isCurrent: () => boolean
  loadAnchor: (rangeId: string) => Promise<number | null | undefined>
  start: (rangeId: string, options: { snapshotStart: boolean; deployElapsedAnchorMs?: number }) => void
}): Promise<boolean> {
  const anchor = await input.loadAnchor(input.rangeId)
  if (!input.isCurrent()) return false
  input.start(input.rangeId, {
    snapshotStart: false,
    ...(anchor != null ? { deployElapsedAnchorMs: anchor } : {}),
  })
  return true
}

type Ref<T> = { current: T }

/** The GOAD instance page's shared log state and the calls it makes. */
export interface RangeLogControls {
  /** Bumps when the page leaves its range. */
  gen: Ref<number>
  /** Held while a Refresh is settling. */
  lock: Ref<boolean>
  /** Destroy keeps the Ludus deploy log closed. */
  suppressed: Ref<boolean>
  fetchHistory: (rangeId: string) => Promise<{ data?: unknown; error?: string }>
  start: (rangeId: string, options: { snapshotStart: boolean; deployElapsedAnchorMs?: number }) => void
  stop: () => void
  needsStart: (rangeId: string) => boolean
  refreshState: (rangeId: string) => unknown
  setBusy: (busy: boolean) => void
  schedule: (fn: () => void, ms: number) => void
}

/** Reconnect without being asked, once the anchor is known. */
export function autoStartRangeLog(c: RangeLogControls, rangeId: string, isWanted: () => boolean): Promise<boolean> {
  const gen = c.gen.current
  return restartRangeLogStream({
    rangeId,
    isCurrent: () => c.gen.current === gen && !c.suppressed.current && isWanted(),
    loadAnchor: (id) => fetchDeployElapsedAnchorMs(c.fetchHistory, id),
    start: c.start,
  })
}

/** The Refresh button: close the stream, then reopen it once the anchor is known. */
export async function refreshRangeLog(c: RangeLogControls, rangeId: string | undefined): Promise<void> {
  const rid = rangeId?.trim()
  if (!rid || c.lock.current) return
  c.lock.current = true
  c.setBusy(true)
  c.stop()
  const gen = c.gen.current
  const started = await restartRangeLogStream({
    rangeId: rid,
    isCurrent: () => c.gen.current === gen && c.needsStart(rid),
    loadAnchor: (id) => fetchDeployElapsedAnchorMs(c.fetchHistory, id),
    start: c.start,
  })
  if (c.gen.current !== gen) return
  if (started) void c.refreshState(rid)
  c.schedule(() => {
    if (c.gen.current !== gen) return
    c.lock.current = false
    c.setBusy(false)
  }, 750)
}
