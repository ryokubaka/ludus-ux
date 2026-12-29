import { describe, expect, it, vi } from "vitest"
import { followDeployLogStream, RECONNECT_MAX_ATTEMPTS } from "@/lib/logs/deploy-log-follow"

const body = (text: string) => new Response(text, { status: 200 })

function follow(responses: Array<Response | Error>, extra: Partial<Parameters<typeof followDeployLogStream>[0]> = {}) {
  const urls: URL[] = []
  const lines: string[] = []
  const waits: number[] = []
  const ctrl = new AbortController()
  const fetchImpl = vi.fn(async (url: string) => {
    urls.push(new URL(url))
    const next = responses.length > 1 ? responses.shift()! : responses[0]!
    if (next instanceof Error) throw next
    return next
  }) as unknown as typeof fetch
  const end = followDeployLogStream({
    rangeId: "r1",
    snapshotStart: false,
    signal: ctrl.signal,
    origin: "https://lux.local",
    fetchImpl,
    onLines: (l) => lines.push(...l),
    wait: async (ms) => { waits.push(ms) },
    ...extra,
  })
  return { end, urls, lines, waits, ctrl }
}

describe("followDeployLogStream", () => {
  it("resumes from the cursor when the server rotates the stream", async () => {
    const f = follow([
      body("data: [STATE] DEPLOYING\n\ndata: [LUDUS] one\n\nid: 7:3\n: rotate\n\n"),
      body("data: [LUDUS] two\n\ndata: [DONE] SUCCESS\n\n"),
    ])
    expect(await f.end).toEqual({ kind: "done", state: "SUCCESS" })
    expect(f.lines).toEqual(["[LUDUS] one", "[LUDUS] two"])
    expect(f.urls[1].searchParams.get("ludusOffset")).toBe("7")
    expect(f.urls[1].searchParams.get("goadOffset")).toBe("3")
    expect(f.urls[1].searchParams.get("wasDeploying")).toBe("true")
    expect(f.waits).toEqual([250])
  })

  it("reports a server error once and does not reopen the stream", async () => {
    const f = follow([body("id: 2:0\n\ndata: [ERROR] Failed to fetch range logs\n\n")])
    expect(await f.end).toEqual({ kind: "error", message: "[ERROR] Failed to fetch range logs" })
    expect(f.urls).toHaveLength(1)
    expect(f.lines).toEqual([])
  })

  it("backs off after drops and gives up", async () => {
    const f = follow([new Error("network")])
    expect(await f.end).toEqual({ kind: "lost", sawLine: false })
    expect(f.urls).toHaveLength(RECONNECT_MAX_ATTEMPTS + 1)
    expect(f.waits.slice(0, 2)).toEqual([1500, 2250])
    expect(Math.max(...f.waits)).toBe(15000)
  })

  it("starts from a cursor the caller kept", async () => {
    const onCursor = vi.fn()
    const f = follow([body("id: 9:4\n\ndata: [DONE] SUCCESS\n\n")], { cursor: { ludusOffset: 5, goadOffset: 1 }, onCursor })
    await f.end
    expect(f.urls[0].searchParams.get("ludusOffset")).toBe("5")
    expect(onCursor).toHaveBeenCalledWith({ ludusOffset: 9, goadOffset: 4 })
  })

  it("ends as aborted when stopped while waiting to reconnect", async () => {
    const ctrl = new AbortController()
    const f = follow([body(": rotate\n\n")], { signal: ctrl.signal, wait: async () => ctrl.abort() })
    expect(await f.end).toEqual({ kind: "aborted" })
    expect(f.urls).toHaveLength(1)
  })

  it("does not reconnect without a range", async () => {
    const f = follow([body("data: [LUDUS] x\n\n")], { rangeId: undefined })
    expect(await f.end).toEqual({ kind: "lost", sawLine: true })
    expect(f.urls).toHaveLength(1)
  })
})
