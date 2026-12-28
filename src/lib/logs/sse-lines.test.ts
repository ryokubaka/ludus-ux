import { describe, expect, it } from "vitest"
import { createSseLineDecoder, readSseLines, sseDataPayload } from "@/lib/logs/sse-lines"

const enc = new TextEncoder()

function bodyOf(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream({
    pull(controller) {
      const next = chunks[i++]
      if (next) controller.enqueue(next)
      else controller.close()
    },
    cancel: onCancel,
  })
}

async function payloads(chunks: Uint8Array[]): Promise<string[]> {
  const out: string[] = []
  await readSseLines(bodyOf(chunks), (lines) => {
    for (const line of lines) {
      const data = sseDataPayload(line)
      if (data !== null) out.push(data)
    }
  })
  return out
}

describe("sse-lines", () => {
  it("joins frames split at every byte position", async () => {
    const bytes = enc.encode("data: [LUDUS] ok: [DC01]\n\ndata: [DONE] SUCCESS\n\n")
    for (let cut = 1; cut < bytes.length; cut++) {
      expect(await payloads([bytes.slice(0, cut), bytes.slice(cut)])).toEqual([
        "[LUDUS] ok: [DC01]",
        "[DONE] SUCCESS",
      ])
    }
  })

  it("strips CRLF, including a pair split across chunks", async () => {
    expect(await payloads([enc.encode("data: a\r"), enc.encode("\n\r\ndata: b\r\n\r\n")])).toEqual(["a", "b"])
  })

  it("delivers a trailing frame that never got its newline", async () => {
    expect(await payloads([enc.encode("data: a\n\nda"), enc.encode("ta: [DONE] ERROR")])).toEqual(["a", "[DONE] ERROR"])
  })

  it("decodes multi-byte characters split across chunks", async () => {
    const bytes = enc.encode("data: naïve → 🖥\n\n")
    expect(await payloads([...bytes].map((b) => Uint8Array.of(b)))).toEqual(["naïve → 🖥"])
  })

  it("keeps id and comment lines for callers that need them", () => {
    const decoder = createSseLineDecoder()
    expect(decoder.push(enc.encode("id: 4:2\n: rotate\n\nda"))).toEqual(["id: 4:2", ": rotate", ""])
    expect(decoder.flush()).toEqual(["da"])
    expect(decoder.flush()).toEqual([])
    expect(sseDataPayload("id: 4:2")).toBeNull()
    expect(sseDataPayload("data:x")).toBe("x")
  })

  it("cancels the connection when the caller stops early", async () => {
    let cancelled = false
    const seen: string[][] = []
    await readSseLines(
      bodyOf([enc.encode("data: a\n"), enc.encode("data: b\n"), enc.encode("data: c\n")], () => {
        cancelled = true
      }),
      (lines) => {
        seen.push(lines)
        return false
      },
    )
    expect(seen).toEqual([["data: a"]])
    expect(cancelled).toBe(true)
  })
})
