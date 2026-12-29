import { afterEach, describe, expect, it, vi } from "vitest"
import { waitForGoadTaskExit } from "@/lib/goad/goad-task-exit-poll"

function stubResponses(...responses: Array<{ status: number; body?: unknown } | Error>) {
  const fetchMock = vi.fn(async () => {
    const next = responses.length > 1 ? responses.shift()! : responses[0]!
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status })
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const base = { taskId: "t/1", intervalMs: () => 0, sleep: async () => {} }

describe("waitForGoadTaskExit", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("polls through running and transient failures to the exit code", async () => {
    const fetchMock = stubResponses(
      { status: 200, body: { status: "running" } },
      new Error("offline"),
      { status: 502 },
      { status: 200, body: { status: "error", exitCode: 2 } },
    )
    expect(await waitForGoadTaskExit(base)).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock.mock.calls[0]).toEqual(["/api/goad/tasks/t%2F1", expect.anything()])
  })

  it("derives a code from the status when none was stored", async () => {
    stubResponses({ status: 200, body: { status: "completed" } })
    expect(await waitForGoadTaskExit(base)).toBe(0)
    stubResponses({ status: 200, body: { status: "aborted" } })
    expect(await waitForGoadTaskExit(base)).toBe(1)
  })

  it.each([401, 403, 404])("stops at once on HTTP %i", async (status) => {
    const fetchMock = stubResponses({ status })
    expect(await waitForGoadTaskExit(base)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("stops when cancelled and when the server never recovers", async () => {
    let cancelled = false
    const running = stubResponses({ status: 200, body: { status: "running" } })
    expect(
      await waitForGoadTaskExit({
        ...base,
        cancelled: () => cancelled,
        sleep: async () => { cancelled = true },
      }),
    ).toBeNull()
    expect(running).toHaveBeenCalledTimes(1)

    const down = stubResponses({ status: 500 })
    expect(await waitForGoadTaskExit(base)).toBeNull()
    expect(down).toHaveBeenCalledTimes(100)
  })
})
