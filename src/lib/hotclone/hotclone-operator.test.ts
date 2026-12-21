import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  readKey: vi.fn<() => Promise<{ apiKey: string | null; message?: string }>>(),
  writeKey: vi.fn(async () => ({ ok: true })),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(),
  ludusGet: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-user-from-profile", () => ({
  ludusCallerFromGetUser: vi.fn((data: unknown) => {
    const row = (data ?? {}) as { userID?: string }
    return row.userID ? { userId: row.userID } : null
  }),
}))

vi.mock("@/lib/users/user-bashrc-apikey", () => ({
  readUserApiKeyFromBashrc: m.readKey,
  writeUserApiKeyToBashrc: m.writeKey,
}))

import { ludusGet, ludusRequest } from "@/lib/ludus/ludus-client"
import { ensureHotcloneOperator, HOTCLONE_USERNAME } from "@/lib/hotclone/hotclone-operator"

const cache = globalThis as typeof globalThis & {
  __luxHotcloneOperator?: unknown
  __luxHotcloneOperatorInflight?: unknown
}

const HOTCLONE_ROW = { userID: HOTCLONE_USERNAME, proxmoxUsername: HOTCLONE_USERNAME }

function userFor(key: string): { userID: string } | null {
  return key.startsWith("hotclone.") ? { userID: HOTCLONE_USERNAME } : null
}

function mockLudus(opts: { rolledKey?: string; validKeys?: string[] } = {}) {
  const valid = new Set(opts.validKeys ?? ["hotclone.fresh"])
  vi.mocked(ludusRequest).mockImplementation(async (path, init) => {
    if (path === "/user/all") {
      return { data: { result: [HOTCLONE_ROW] }, error: null, status: 200 } as never
    }
    if (path === "/user") {
      const key = (init as { apiKey?: string } | undefined)?.apiKey ?? ""
      return {
        data: valid.has(key) ? userFor(key) : { userID: "someone-else" },
        error: null,
        status: 200,
      } as never
    }
    return { data: null, error: null, status: 200 } as never
  })
  vi.mocked(ludusGet).mockResolvedValue({
    data: { apiKey: opts.rolledKey ?? "hotclone.fresh" },
    error: null,
    status: 200,
  } as never)
}

beforeEach(() => {
  delete cache.__luxHotcloneOperator
  delete cache.__luxHotcloneOperatorInflight
  m.readKey.mockReset()
  m.writeKey.mockReset()
  m.writeKey.mockResolvedValue({ ok: true })
  vi.mocked(ludusRequest).mockReset()
  vi.mocked(ludusGet).mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("ensureHotcloneOperator", () => {
  it("reuses a cached key that Ludus still accepts", async () => {
    mockLudus({ validKeys: ["hotclone.cached"] })
    cache.__luxHotcloneOperator = {
      operator: { userId: HOTCLONE_USERNAME, linuxUser: HOTCLONE_USERNAME, apiKey: "hotclone.cached" },
      at: Date.now(),
    }

    const operator = await ensureHotcloneOperator("admin-key")

    expect(operator.apiKey).toBe("hotclone.cached")
    expect(m.readKey).not.toHaveBeenCalled()
    expect(m.writeKey).not.toHaveBeenCalled()
    expect(ludusGet).not.toHaveBeenCalled()
  })

  it("replaces a stale ~/.bashrc key and writes the new one back", async () => {
    mockLudus({ rolledKey: "hotclone.fresh", validKeys: ["hotclone.fresh"] })
    m.readKey.mockResolvedValue({ apiKey: "hotclone.stale" })

    const operator = await ensureHotcloneOperator("admin-key")

    expect(operator).toEqual({
      userId: HOTCLONE_USERNAME,
      linuxUser: HOTCLONE_USERNAME,
      apiKey: "hotclone.fresh",
    })
    expect(ludusGet).toHaveBeenCalledWith(
      `/user/apikey?userID=${HOTCLONE_USERNAME}`,
      expect.objectContaining({ apiKey: "admin-key" }),
    )
    expect(m.writeKey).toHaveBeenCalledWith(HOTCLONE_USERNAME, "hotclone.fresh")
  })

  it("rolls a key when ~/.bashrc has none", async () => {
    vi.useFakeTimers()
    mockLudus({ rolledKey: "hotclone.fresh", validKeys: ["hotclone.fresh"] })
    m.readKey.mockResolvedValue({ apiKey: null })

    const pending = ensureHotcloneOperator("admin-key")
    await vi.advanceTimersByTimeAsync(20_000)
    const operator = await pending

    expect(operator.apiKey).toBe("hotclone.fresh")
    expect(m.writeKey).toHaveBeenCalledWith(HOTCLONE_USERNAME, "hotclone.fresh")
  })

  it("rejects a rolled key that Ludus says belongs to another user", async () => {
    vi.useFakeTimers()
    mockLudus({ rolledKey: "not-hotclone", validKeys: ["hotclone.fresh"] })
    m.readKey.mockResolvedValue({ apiKey: null })

    const pending = ensureHotcloneOperator("admin-key")
    const assertion = expect(pending).rejects.toThrow(/does not belong to the hotclone user/)
    await vi.advanceTimersByTimeAsync(20_000)
    await assertion
    expect(m.writeKey).not.toHaveBeenCalled()
  })

  it("shares one in-flight run so the key is rotated only once", async () => {
    vi.useFakeTimers()
    mockLudus({ rolledKey: "hotclone.fresh", validKeys: ["hotclone.fresh"] })
    m.readKey.mockResolvedValue({ apiKey: null })

    const first = ensureHotcloneOperator("admin-key")
    const second = ensureHotcloneOperator("admin-key")
    expect(first).toBe(second)

    await vi.advanceTimersByTimeAsync(20_000)
    await Promise.all([first, second])

    expect(ludusGet).toHaveBeenCalledTimes(1)
    expect(m.writeKey).toHaveBeenCalledTimes(1)
  })

  it("rejects an invalid or root Linux username returned by Ludus", async () => {
    for (const proxmoxUsername of ["root", "#0", "-g root", "hotclone; id"]) {
      delete cache.__luxHotcloneOperator
      delete cache.__luxHotcloneOperatorInflight
      vi.mocked(ludusRequest).mockResolvedValue({
        data: { result: [{ userID: HOTCLONE_USERNAME, proxmoxUsername }] },
        error: null,
        status: 200,
      } as never)

      await expect(ensureHotcloneOperator("admin-key")).rejects.toThrow(/invalid Linux username/i)
    }
    expect(m.readKey).not.toHaveBeenCalled()
    expect(m.writeKey).not.toHaveBeenCalled()
  })
})
