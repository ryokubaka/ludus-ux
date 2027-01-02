/**
 * Reads a range's ansible.log through lux-host, fetching only appended bytes
 * when an earlier read of the same log is held in memory.
 */

const MAX_BUFFER_BYTES = 3_000_000
const MAX_READ_BYTES = 4_194_304
/** Bytes re-read before the new ones, to notice a log that was rewritten. */
const OVERLAP_BYTES = 512
const MAX_BUFFERS = 16
const FULL_READ_EVERY_MS = 60_000

/** Runs one lux-host operation and returns untrimmed output. */
export type HostLogExec = (args: string[]) => Promise<string>

/** Decoded text only round-trips to the same bytes when the log is valid UTF-8. */
function exactBytes(text: string): Buffer | null {
  return text.includes("\uFFFD") ? null : Buffer.from(text, "utf8")
}

export function createHostLogReader() {
  const buffers = new Map<string, { content: Buffer; fullAt: number }>()
  let suffixMissing = false

  function remember(rangeId: string, content: Buffer | null, fullAt: number): void {
    buffers.delete(rangeId)
    if (!content || content.length === 0 || content.length > MAX_BUFFER_BYTES) return
    buffers.set(rangeId, { content, fullAt })
    if (buffers.size > MAX_BUFFERS) {
      const oldest = buffers.keys().next().value
      if (oldest !== undefined) buffers.delete(oldest)
    }
  }

  async function readAppended(exec: HostLogExec, rangeId: string, size?: number): Promise<string | null> {
    const held = buffers.get(rangeId)
    if (!held || suffixMissing || Date.now() - held.fullAt >= FULL_READ_EVERY_MS) return null
    const prev = held.content
    if (size !== undefined && (size <= prev.length || size > MAX_BUFFER_BYTES)) return null
    // Start on a line boundary so the overlap never splits a character.
    let start = Math.max(0, prev.length - OVERLAP_BYTES)
    if (start > 0) {
      const newline = prev.lastIndexOf(10, start)
      if (newline >= 0 && prev.length - newline <= 16 * OVERLAP_BYTES) start = newline + 1
      while (start < prev.length && (prev[start] & 0xc0) === 0x80) start++
    }
    if (start >= prev.length) return null
    let tail: string
    try {
      tail = await exec(["range-log", "suffix", rangeId, String(start + 1), String(MAX_READ_BYTES)])
    } catch (err) {
      if (err instanceof Error && /range-log/.test(err.message)) suffixMissing = true
      return null
    }
    const chunk = exactBytes(tail)
    const overlap = prev.subarray(start)
    if (!chunk || chunk.length < overlap.length || !chunk.subarray(0, overlap.length).equals(overlap)) return null
    const content = Buffer.concat([prev, chunk.subarray(overlap.length)])
    remember(rangeId, content, held.fullAt)
    return content.toString("utf8")
  }

  return {
    /** The whole log. Pass `size` when the caller already knows it. */
    async read(exec: HostLogExec, rangeId: string, size?: number): Promise<string> {
      const appended = await readAppended(exec, rangeId, size)
      if (appended !== null) return appended
      buffers.delete(rangeId)
      const content = await exec(["range-log", "read", rangeId])
      remember(rangeId, exactBytes(content), Date.now())
      return content
    },
    retain(rangeIds: readonly string[]): void {
      for (const id of buffers.keys()) if (!rangeIds.includes(id)) buffers.delete(id)
    },
    clear(): void {
      buffers.clear()
      suffixMissing = false
    },
  }
}
