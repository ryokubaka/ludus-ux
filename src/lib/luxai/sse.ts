/** Read a Server-Sent Event response and emit each event as it arrives. `onDone` reports the closing `[DONE]`. */

const MAX_STREAM_BYTES = 2_000_000

export async function readSse(
  response: Response,
  onData: (data: string, eventName: string) => void,
  onDone?: () => void,
): Promise<void> {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ""
  let size = 0
  let eventName = ""
  const pending: string[] = []
  const flush = () => {
    const data = pending.join("\n")
    const name = eventName
    pending.length = 0
    eventName = ""
    if (data === "[DONE]") onDone?.()
    else if (data) onData(data, name)
  }
  const processLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) flush()
    else if (trimmed.startsWith("event:")) eventName = trimmed.slice(6).trim()
    else if (trimmed.startsWith("data:")) pending.push(trimmed.slice(5).trim())
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_STREAM_BYTES) {
        await reader.cancel()
        throw new Error("The model response was larger than 2 MB.")
      }
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) processLine(line)
    }
    buffer += decoder.decode()
    if (buffer) {
      for (const line of buffer.split("\n")) processLine(line)
      buffer = ""
    }
    flush()
  } catch (err) {
    await reader.cancel().catch(() => undefined)
    throw err
  }
}

/** Read a newline-delimited JSON response and emit each non-empty line as it arrives. */
export async function readNdjson(
  response: Response,
  onLine: (line: string) => void,
): Promise<void> {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ""
  let size = 0
  const emit = (line: string) => {
    const trimmed = line.trim()
    if (trimmed) onLine(trimmed)
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_STREAM_BYTES) {
        await reader.cancel()
        throw new Error("The model response was larger than 2 MB.")
      }
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) emit(line)
    }
    buffer += decoder.decode()
    if (buffer) {
      for (const line of buffer.split("\n")) emit(line)
      buffer = ""
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined)
    throw err
  }
}
