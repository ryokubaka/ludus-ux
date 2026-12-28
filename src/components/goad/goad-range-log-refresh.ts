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
