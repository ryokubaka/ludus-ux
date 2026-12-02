/**
 * Ludus sometimes writes a JSON object and then another line (a second
 * object, or playbook text). `JSON.parse` rejects that whole body.
 * Keep the last complete JSON value and ignore whatever follows it.
 */
export function parseLudusJsonBody(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (err) {
    if (!isTrailingJsonError(err)) throw err
    const values = parseConcatenatedJson(text)
    if (values.length === 0) throw err
    return values[values.length - 1]
  }
}

function isTrailingJsonError(err: unknown): err is SyntaxError {
  return err instanceof SyntaxError && err.message.includes("after JSON")
}

function trailingPosition(message: string): number | null {
  const match = /position (\d+)/.exec(message)
  if (!match) return null
  const position = Number(match[1])
  return Number.isInteger(position) && position > 0 ? position : null
}

function parseConcatenatedJson(text: string): unknown[] {
  const values: unknown[] = []
  let rest = text
  while (rest.length > 0) {
    const trimmed = rest.trimStart()
    if (!trimmed) break
    try {
      values.push(JSON.parse(trimmed))
      break
    } catch (err) {
      if (!isTrailingJsonError(err)) break
      const position = trailingPosition(err.message)
      if (position == null) break
      values.push(JSON.parse(trimmed.slice(0, position)))
      rest = trimmed.slice(position)
    }
  }
  return values
}
