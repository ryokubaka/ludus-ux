import { beforeEach, describe, expect, it, vi } from "vitest"
import Database from "better-sqlite3"
import { NextRequest } from "next/server"

const revalidateLudusResource = vi.fn()
const revalidateLudusScopeResource = vi.fn()
const hotcloneRangeGuard = vi.fn()

vi.mock("@/lib/session/require-session", () => ({
  requireSession: vi.fn(async () => ({
    ok: true,
    session: { username: "alice", apiKey: "alice-key", isAdmin: false },
  })),
}))

vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({
  revalidateLudusResource: (...args: unknown[]) => revalidateLudusResource(...args),
  revalidateLudusScopeResource: (...args: unknown[]) => revalidateLudusScopeResource(...args),
}))

vi.mock("@/lib/hotclone/guard", () => ({
  hotcloneRangeGuard: (...args: unknown[]) => hotcloneRangeGuard(...args),
}))

vi.mock("@/lib/logs/app-log", () => ({
  logAppEvent: vi.fn(),
}))

const revertStoredChange = vi.fn()
const applyStoredChange = vi.fn()

vi.mock("@/lib/luxai/actions", async () => {
  const actual = await vi.importActual<typeof import("@/lib/luxai/actions")>("@/lib/luxai/actions")
  return {
    ...actual,
    createLiveHost: vi.fn(() => ({})),
    luxaiActor: vi.fn(async () => ({ username: "alice", apiKey: "alice-key" })),
    revertStoredChange: (...args: unknown[]) => revertStoredChange(...args),
    applyStoredChange: (...args: unknown[]) => applyStoredChange(...args),
  }
})

import { POST } from "@/app/api/luxai/changes/[id]/route"
import { bindLuxaiDbForTests, createSession, getChangeForUser, insertChange } from "@/lib/luxai/store"

describe("POST /api/luxai/changes/[id]", () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(":memory:")
    bindLuxaiDbForTests(db)
    revalidateLudusResource.mockReset()
    revalidateLudusScopeResource.mockReset()
    hotcloneRangeGuard.mockReset()
    revertStoredChange.mockReset()
    applyStoredChange.mockReset()
  })

  function seedAppliedChange() {
    const session = createSession("alice", "revert test")
    const change = insertChange({
      sessionId: session.id,
      username: "alice",
      rangeId: "lab",
      kind: "range_config",
      summary: "Update lab",
      preview: "preview",
      beforeText: "ludus:\n  - vm_name: old\n",
      afterText: "ludus:\n  - vm_name: new\n",
      revertable: true,
    })
    db.prepare("UPDATE luxai_changes SET status = 'applied' WHERE id = ?").run(change.id)
    return change
  }

  it("claims revert atomically to prevent concurrent double-revert and revalidates cache", async () => {
    const change = seedAppliedChange()
    let releaseRevert!: () => void
    const gate = new Promise<void>((resolve) => { releaseRevert = resolve })
    revertStoredChange.mockImplementation(async () => {
      await gate
      return "Previous range config restored."
    })

    const req1 = new NextRequest(`http://localhost/api/luxai/changes/${change.id}`, {
      method: "POST",
      body: JSON.stringify({ action: "revert" }),
    })
    const req2 = new NextRequest(`http://localhost/api/luxai/changes/${change.id}`, {
      method: "POST",
      body: JSON.stringify({ action: "revert" }),
    })

    const first = POST(req1, { params: Promise.resolve({ id: change.id }) })
    // Let first request claim the row and block inside revertStoredChange.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = await POST(req2, { params: Promise.resolve({ id: change.id }) })
    expect(second.status).toBe(409)

    releaseRevert()
    const firstRes = await first
    expect(firstRes.status).toBe(200)
    expect(revertStoredChange).toHaveBeenCalledTimes(1)
    expect(getChangeForUser("alice", change.id)?.status).toBe("reverted")
    expect(revalidateLudusResource).toHaveBeenCalledWith("ranges")
    expect(revalidateLudusScopeResource).toHaveBeenCalledWith("alice|self", "ranges")
  })

  it("restores applied status when revertStoredChange fails", async () => {
    const change = seedAppliedChange()
    revertStoredChange.mockRejectedValueOnce(new Error("Ludus offline"))
    const res = await POST(
      new NextRequest(`http://localhost/api/luxai/changes/${change.id}`, {
        method: "POST",
        body: JSON.stringify({ action: "revert" }),
      }),
      { params: Promise.resolve({ id: change.id }) },
    )
    expect(res.status).toBe(502)
    expect(getChangeForUser("alice", change.id)?.status).toBe("applied")
    expect(revalidateLudusResource).not.toHaveBeenCalled()
  })

  it("enforces hotcloneRangeGuard in createLiveHost and skips createRange when create is false", async () => {
    const actual = await vi.importActual<typeof import("@/lib/luxai/actions")>("@/lib/luxai/actions")
    hotcloneRangeGuard.mockReturnValue({
      allowed: false,
      status: 409,
      code: "source_protected",
      error: "SRC1 is a Hot Clone source and cannot change while it is ready.",
    })
    const liveHost = actual.createLiveHost(
      { username: "alice", apiKey: "k", isAdmin: false } as Parameters<typeof actual.createLiveHost>[0],
      new NextRequest("http://localhost/api/luxai/chat"),
    )
    await expect(liveHost.power("k", "SRC1", "off", [])).rejects.toThrow(/Hot Clone source/)
    await expect(liveHost.runGuest("k", "SRC1", "DC01", "ansible.builtin.shell", "id")).rejects.toThrow(/Hot Clone source/)
    await expect(liveHost.createRange("k", "SRC1", "Source", "m")).rejects.toThrow(/Hot Clone source/)
    await expect(liveHost.startGoadDeploy("k", "SRC1", "-t install")).rejects.toThrow(/Hot Clone source/)

    // applyStoredChange with range_create + create: false must not call host.createRange.
    const createRange = vi.fn()
    const writeConfig = vi.fn()
    const deploy = vi.fn()
    const mockHost = {
      listRanges: vi.fn(),
      readRange: vi.fn(),
      readConfig: vi.fn(async () => "ludus:\n  - vm_name: before\n"),
      writeConfig,
      power: vi.fn(),
      deploy,
      readInventory: vi.fn(),
      runGuest: vi.fn(),
      describeGoad: vi.fn(),
      listGoadCatalog: vi.fn(),
      createRange,
      deleteRange: vi.fn(),
      fetchDoc: vi.fn(),
      startGoadDeploy: vi.fn(),
    }
    const detail = await actual.applyStoredChange(
      "range_create",
      "existing-range",
      "ludus:\n  - vm_name: before\n",
      JSON.stringify({ rangeId: "existing-range", name: "existing-range", create: false, yaml: "ludus:\n  - vm_name: a\n", deploy: true }),
      mockHost,
      "k",
    )
    expect(createRange).not.toHaveBeenCalled()
    expect(writeConfig).toHaveBeenCalledWith("k", "existing-range", "ludus:\n  - vm_name: a")
    expect(deploy).toHaveBeenCalledTimes(1)
    expect(detail).not.toMatch(/created/i)
  })
  it("keeps what Apply learned about a range it created, for the retry", async () => {
    const change = insertChange({
      sessionId: createSession("alice", "c").id, username: "alice", rangeId: "new", kind: "range_create",
      summary: "s", preview: "p", beforeText: "", afterText: "{}", revertable: false,
    })
    const { ChangeStartedError } = await import("@/lib/luxai/actions")
    applyStoredChange.mockImplementationOnce(async (...args: unknown[]) => {
      ;(args[6] as (text: string) => void)('{"created":{"baseline":"x"}}')
      throw new ChangeStartedError("upload failed", true)
    })
    const res = await POST(
      new NextRequest(`http://localhost/api/luxai/changes/${change.id}`, { method: "POST", body: JSON.stringify({ action: "apply" }) }),
      { params: Promise.resolve({ id: change.id }) },
    )
    expect(res.status).toBe(502)
    expect(getChangeForUser("alice", change.id)).toMatchObject({ status: "pending", afterText: '{"created":{"baseline":"x"}}' })
  })
})
