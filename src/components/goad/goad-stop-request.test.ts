import { afterEach, describe, expect, it, vi } from "vitest"
import { newGoadRunRequestId, recoverGoadTaskId, requestGoadTaskStop } from "@/components/goad/goad-stop-request"
import { isGoadRunRequestId } from "@/lib/goad/goad-run-requests"

afterEach(() => vi.unstubAllGlobals())

describe("requestGoadTaskStop", () => {
  it("asks the server at once, also when only the request id is known", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"))
    vi.stubGlobal("fetch", fetchMock)
    const id = newGoadRunRequestId()
    expect(isGoadRunRequestId(id)).toBe(true)
    await expect(requestGoadTaskStop({ id, asError: false, headers: {} })).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith(`/api/goad/tasks/${id}/stop`, expect.objectContaining({ method: "POST" }))
  })

  it("reports a refused or unreachable stop", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Not found" }, { status: 404 })))
    await expect(requestGoadTaskStop({ id: "t", asError: false, headers: {} })).resolves.toEqual({ ok: false, error: "Not found" })
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline") }))
    await expect(requestGoadTaskStop({ id: "t", asError: false, headers: {} })).resolves.toEqual({ ok: false, error: "offline" })
  })
})

describe("recoverGoadTaskId", () => {
  const recover = () =>
    recoverGoadTaskId({ requestId: "run-1", headers: () => ({}), cancelled: () => false, sleep: async () => {} })

  it("waits through an outage and a run that is still starting, then names the task", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ pending: true }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ id: "goad-7" })))
    await expect(recover()).resolves.toBe("goad-7")
  })

  it("gives up when the server has no task for the run", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })))
    await expect(recover()).resolves.toBeNull()
  })
})
