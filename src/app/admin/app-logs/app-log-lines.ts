import { MAX_APP_LOG_LOADED_LINES, MAX_APP_LOG_STREAM_LINES } from "@/lib/logs/log-buffer"

/**
 * Append a batch of streamed lines.
 *
 * The server replays its latest lines on every connect, so a batch that follows
 * a reconnect is deduplicated against what is shown. Older pages the person
 * loaded stay: the cap grows from the stream cap up to the loaded cap.
 */
export function appendAppLogBatch(prev: string[], batch: string[], replayed: boolean): string[] {
  let fresh = batch
  if (replayed && prev.length > 0) {
    const shown = new Set(prev)
    fresh = batch.filter((line) => !shown.has(line))
  }
  if (fresh.length === 0) return prev
  const cap = Math.min(MAX_APP_LOG_LOADED_LINES, Math.max(MAX_APP_LOG_STREAM_LINES, prev.length))
  const combined = [...prev, ...fresh]
  return combined.length <= cap ? combined : combined.slice(-cap)
}
