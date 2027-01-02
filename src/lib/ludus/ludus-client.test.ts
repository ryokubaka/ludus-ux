import { beforeEach, describe, expect, it, vi } from "vitest"

const mockLudusFetch = vi.fn()

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: () => ({
    ludusUrl: "https://127.0.0.1:8080",
    ludusAdminUrl: "https://127.0.0.1:8081",
  }),
}))

vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: (...args: unknown[]) => mockLudusFetch(...args),
}))

import { ludusRequest } from "@/lib/ludus/ludus-client"

describe("ludusRequest FormData support", () => {
  beforeEach(() => {
    mockLudusFetch.mockReset()
  })

  it("passes FormData bodies directly without forcing Content-Type: application/json", async () => {
    mockLudusFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify({ result: "ok" }),
    })

    const form = new FormData()
    form.append("file", new Blob(["ludus: []\n"], { type: "application/x-yaml" }), "range-config.yml")
    form.append("force", "true")

    const res = await ludusRequest("/range/config?rangeID=MAN1", {
      method: "PUT",
      apiKey: "test-key",
      body: form,
    })

    expect(res.status).toBe(200)
    expect(res.error).toBeUndefined()
    expect(mockLudusFetch).toHaveBeenCalledTimes(1)
    const [, init] = mockLudusFetch.mock.calls[0] as [string, RequestInit]
    expect(init.body).toBe(form)
    const headers = init.headers as Record<string, string>
    expect(headers["Content-Type"]).toBeUndefined()
    expect(headers["X-API-KEY"]).toBe("test-key")
  })
})
