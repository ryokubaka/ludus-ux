import { beforeEach, describe, expect, it, vi } from "vitest"
import { clearLudusRangeFetchCache, fetchLudusRangeSafely } from "@/lib/ludus/ludus-range-fetch"
import type { RangeObject } from "@/lib/core/types"

describe("fetchLudusRangeSafely", () => {
  beforeEach(() => {
    clearLudusRangeFetchCache()
  })

  it("coalesces concurrent GET /range requests into a single Ludus call and collapses duplicate VMs", async () => {
    let calls = 0
    const mockReq = vi.fn(async () => {
      calls++
      await new Promise((r) => setTimeout(r, 20))
      const range: RangeObject = {
        rangeID: "EMUL1",
        name: "EMUL1",
        rangeNumber: 10,
        rangeState: "SUCCESS",
        numberOfVMs: 4,
        VMs: [
          { ID: 0, proxmoxID: 129, rangeNumber: 10, name: "EMUL1-router", ip: "10.10.50.254", poweredOn: true },
          { ID: 0, proxmoxID: 129, rangeNumber: 10, name: "EMUL1-router", ip: "10.10.50.254", poweredOn: true },
          { ID: 0, proxmoxID: 130, rangeNumber: 10, name: "EMUL1-dc01", ip: "10.10.10.10", poweredOn: true },
          { ID: 0, proxmoxID: 131, rangeNumber: 10, name: "EMUL1-inet", ip: "10.10.50.10", poweredOn: true },
          { ID: 0, proxmoxID: 131, rangeNumber: 10, name: "EMUL1-inet", ip: "10.10.50.10", poweredOn: true },
          { ID: 0, proxmoxID: 132, rangeNumber: 10, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true },
        ],
      }
      return { data: range, status: 200 }
    })

    const [a, b, c] = await Promise.all([
      fetchLudusRangeSafely("/range?rangeID=EMUL1", { apiKey: "k1", requestFn: mockReq as never, retryDelayMs: 0 }),
      fetchLudusRangeSafely("/range?rangeID=EMUL1", { apiKey: "k1", requestFn: mockReq as never, retryDelayMs: 0 }),
      fetchLudusRangeSafely("/range?rangeID=EMUL1", { apiKey: "k1", requestFn: mockReq as never, retryDelayMs: 0 }),
    ])

    expect(calls).toBe(1)
    for (const res of [a, b, c]) {
      const data = res.data as RangeObject
      expect(data.VMs).toHaveLength(4)
      expect(data.VMs?.map((v) => v.proxmoxID).sort()).toEqual([129, 130, 131, 132])
    }
  })

  it("retries sequentially when VMs are dropped relative to numberOfVMs and union-merges missing VLAN VMs", async () => {
    const responses: RangeObject[] = [
      {
        rangeID: "EMUL1",
        name: "EMUL1",
        rangeNumber: 10,
        rangeState: "SUCCESS",
        numberOfVMs: 4,
        VMs: [
          { ID: 0, proxmoxID: 130, rangeNumber: 10, name: "EMUL1-dc01", ip: "10.10.10.10", poweredOn: true },
          { ID: 0, proxmoxID: 132, rangeNumber: 10, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true },
        ],
      },
      {
        rangeID: "EMUL1",
        name: "EMUL1",
        rangeNumber: 10,
        rangeState: "SUCCESS",
        numberOfVMs: 4,
        VMs: [
          { ID: 0, proxmoxID: 129, rangeNumber: 10, name: "EMUL1-router", ip: "10.10.50.254", poweredOn: true },
          { ID: 0, proxmoxID: 131, rangeNumber: 10, name: "EMUL1-inet", ip: "10.10.50.10", poweredOn: true },
        ],
      },
    ]
    let idx = 0
    const mockReq = vi.fn(async () => ({
      data: responses[Math.min(idx++, responses.length - 1)],
      status: 200,
    }))

    const res = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
    })

    expect(mockReq).toHaveBeenCalledTimes(2)
    const data = res.data as RangeObject
    expect(data.VMs).toHaveLength(4)
    expect(data.VMs?.map((v) => v.name).sort()).toEqual([
      "EMUL1-dc01",
      "EMUL1-inet",
      "EMUL1-router",
      "EMUL1-ws01",
    ])
  })

  it("preserves VMs from a recent complete snapshot when a subsequent poll stays short", async () => {
    let call = 0
    const mockReq = vi.fn(async () => {
      call++
      if (call === 1) {
        return {
          status: 200,
          data: {
            rangeID: "EMUL1",
            rangeState: "SUCCESS",
            numberOfVMs: 4,
            VMs: [
              { ID: 0, proxmoxID: 129, name: "EMUL1-router", ip: "10.10.50.254", poweredOn: true },
              { ID: 0, proxmoxID: 130, name: "EMUL1-dc01", ip: "10.10.10.10", poweredOn: true },
              { ID: 0, proxmoxID: 131, name: "EMUL1-inet", ip: "10.10.50.10", poweredOn: true },
              { ID: 0, proxmoxID: 132, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true },
            ],
          },
        }
      }
      return {
        status: 200,
        data: {
          rangeID: "EMUL1",
          rangeState: "SUCCESS",
          numberOfVMs: 4,
          VMs: [{ ID: 0, proxmoxID: 132, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true }],
        },
      }
    })

    const first = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
    })
    expect((first.data as RangeObject).VMs).toHaveLength(4)

    const second = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
      bypassFreshCache: true,
    })
    expect((second.data as RangeObject).VMs).toHaveLength(4)
  })

  it("drops in-flight reads after cache invalidation so subsequent calls fetch fresh state", async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let calls = 0
    const mockReq = vi.fn(async () => {
      calls++
      if (calls === 1) {
        await firstGate
        return {
          status: 200,
          data: {
            rangeID: "EMUL1",
            name: "EMUL1",
            rangeNumber: 10,
            rangeState: "SUCCESS",
            testingEnabled: false,
            numberOfVMs: 1,
            VMs: [{ ID: 0, proxmoxID: 132, rangeNumber: 10, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true }],
          },
        }
      }
      return {
        status: 200,
        data: {
          rangeID: "EMUL1",
          name: "EMUL1",
          rangeNumber: 10,
          rangeState: "SUCCESS",
          testingEnabled: true,
          numberOfVMs: 1,
          VMs: [{ ID: 0, proxmoxID: 132, rangeNumber: 10, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true }],
        },
      }
    })

    const firstPromise = fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
    })
    // Invalidate while the first request is still pending
    clearLudusRangeFetchCache()

    const fresh = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
    })
    expect((fresh.data as RangeObject).testingEnabled).toBe(true)
    expect(calls).toBe(2)

    // Completing the stale request must not overwrite the fresh cache entry
    releaseFirst()
    await firstPromise
    const afterStale = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
    })
    expect((afterStale.data as RangeObject).testingEnabled).toBe(true)
    expect(calls).toBe(2)
  })

  it("expires historical fallback VMs after 30s even under repeated partial snapshots", async () => {
    let now = 1_000_000
    let call = 0
    const mockReq = vi.fn(async () => {
      call++
      if (call === 1) {
        return {
          status: 200,
          data: {
            rangeID: "EMUL1",
            name: "EMUL1",
            rangeNumber: 10,
            rangeState: "SUCCESS",
            numberOfVMs: 2,
            VMs: [
              { ID: 0, proxmoxID: 130, rangeNumber: 10, name: "EMUL1-dc01", ip: "10.10.10.10", poweredOn: true },
              { ID: 0, proxmoxID: 132, rangeNumber: 10, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true },
            ],
          },
        }
      }
      return {
        status: 200,
        data: {
          rangeID: "EMUL1",
          name: "EMUL1",
          rangeNumber: 10,
          rangeState: "SUCCESS",
          numberOfVMs: 2,
          VMs: [{ ID: 0, proxmoxID: 132, rangeNumber: 10, name: "EMUL1-ws01", ip: "10.10.10.11", poweredOn: true }],
        },
      }
    })

    const initial = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
      nowFn: () => now,
    })
    expect((initial.data as RangeObject).VMs).toHaveLength(2)

    // At +20s, fallback still bridges transient partial response
    now += 20_000
    const at20s = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
      nowFn: () => now,
    })
    expect((at20s.data as RangeObject).VMs).toHaveLength(2)

    // At +35s (>30s since last independently verified snapshot), fallback expires cleanly
    now += 15_000
    const at35s = await fetchLudusRangeSafely("/range?rangeID=EMUL1", {
      apiKey: "k1",
      requestFn: mockReq as never,
      retryDelayMs: 0,
      nowFn: () => now,
    })
    expect((at35s.data as RangeObject).VMs).toHaveLength(1)
  })
})
