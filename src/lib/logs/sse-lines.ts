/**
 * Browser SSE line reader. A network chunk can end inside a line, a CRLF pair,
 * or a multi-byte character, so callers must never split a raw chunk themselves.
 *
 * Works on lines rather than whole events: every LUX stream puts one message on
 * each `data:` line, and callers also need `id:` and comment lines.
 */

function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line
}

export interface SseLineDecoder {
  /** Complete lines that ended inside this chunk. */
  push(chunk: Uint8Array): string[]
  /** Whatever is left when the stream closes without a final newline. */
  flush(): string[]
}

export function createSseLineDecoder(): SseLineDecoder {
  const decoder = new TextDecoder()
  let carry = ""
  const take = (text: string): string[] => {
    carry += text
    const parts = carry.split("\n")
    carry = parts.pop() ?? ""
    return parts.map(stripCr)
  }
  return {
    push: (chunk) => take(decoder.decode(chunk, { stream: true })),
    flush: () => {
      const lines = take(decoder.decode())
      const rest = stripCr(carry)
      carry = ""
      return rest ? [...lines, rest] : lines
    },
  }
}

/** Payload of a `data:` line, or null for any other line. */
export function sseDataPayload(line: string): string | null {
  if (!line.startsWith("data:")) return null
  return line.startsWith("data: ") ? line.slice(6) : line.slice(5)
}

/**
 * Read `body` to the end and hand each network read's lines to `onLines`.
 * Return false from `onLines` to stop early; the connection is then cancelled.
 */
export async function readSseLines(
  body: ReadableStream<Uint8Array>,
  onLines: (lines: string[]) => boolean | void,
): Promise<void> {
  const reader = body.getReader()
  const decoder = createSseLineDecoder()
  while (true) {
    const { done, value } = await reader.read()
    const lines = done ? decoder.flush() : decoder.push(value)
    if (lines.length > 0 && onLines(lines) === false) {
      if (!done) await reader.cancel().catch(() => {})
      return
    }
    if (done) return
  }
}
