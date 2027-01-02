import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { NextRequest } from "next/server"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { resolveExerciseActor, resolveExerciseActorFromLayoutSession } from "@/lib/exercise/actor"
import {
  EXERCISE_CLOSED_BLUE_DENY_MESSAGE,
  denyExerciseConsoleIfNeeded,
  denyExerciseRangeIfNeeded,
  exerciseGuardForLudusProxy,
  exerciseGuardForLudusProxyRequest,
  exerciseHidesPrefetch,
  exerciseVmGuard,
} from "@/lib/exercise/guard"
import { exerciseDisplayNames, rememberExerciseIdentities, resetExerciseIdentityCacheForTests } from "@/lib/exercise/identity"
import { assertRangesAttachable } from "@/lib/exercise/range-attach"
import { resetExercisePresenceForTests } from "@/lib/exercise/range-presence"
import {
  createExerciseRecord,
  createExerciseSlot,
  getExerciseVmByProxmoxId,
  listExerciseMembers,
  setExerciseMember,
  updateExerciseLifecycle,
  updateExerciseSettings,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import { clearLudusRangeFetchCache } from "@/lib/ludus/ludus-range-fetch"
import { registerActiveVncConsole } from "@/lib/proxmox/vnc-token-store"
import type { ResolvedSession } from "@/lib/session/session"
import { DELETE as removeMember, POST as assignMember } from "@/app/api/exercise/[id]/members/route"

const world = vi.hoisted(() => ({
  session: {} as Record<string, unknown>,
  defaults: {} as Record<string, string>,
  granted: [] as string[],
  groups: {} as Record<string, unknown>,
  down: false,
}))
const JANE = { userID: "JD", name: "Jane Doe", proxmoxUsername: "jane-doe", isAdmin: false }
const ADMIN = { userID: "ADM", name: "Admin", proxmoxUsername: "admin", isAdmin: true }

vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async (rawPath: string, opts: { apiKey: string }) => {
    if (world.down) return { status: 0, error: "down" }
    const url = new URL(rawPath, "http://ludus.test")
    if (url.pathname === "/user") return { status: 200, data: [opts.apiKey.startsWith("ADM") ? ADMIN : JANE] }
    if (url.pathname === "/range") {
      const rangeID = url.searchParams.get("rangeID") ?? world.defaults[opts.apiKey]
      return rangeID ? { status: 200, data: { rangeID, rangeState: "SUCCESS", VMs: [{ proxmoxID: 101, name: "EX1-ws01" }] } } : { status: 404, error: "no range" }
    }
    if (url.pathname in world.groups) return { status: 200, data: world.groups[url.pathname] }
    if (url.pathname.endsWith("/users")) return { status: 200, data: world.granted }
    return { status: 404, error: "nope" }
  },
}))
vi.mock("@/lib/admin/admin-data", () => ({
  bustAdminCache: vi.fn(),
  getAdminData: async () => ({
    users: [JANE, ADMIN],
    ownership: { OWNED: "JD", LAB: "ADM", CTRL9: "ADM" },
    ranges: ["OWNED", "LAB", "CTRL9"].map((rangeID) => ({ rangeID, name: rangeID, VMs: [] })),
  }),
}))
vi.mock("@/lib/session/require-session", () => ({
  requireSession: async () => ({ ok: true, session: world.session }),
  parseJsonBody: (req: NextRequest) => req.json(),
}))
vi.mock("@/lib/exercise/enabled", () => ({ exerciseDisabledResponse: () => null }))
vi.mock("@/lib/settings/settings-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/settings/settings-store")>()
  return { ...real, getSettings: () => ({ ...real.getSettings(), exerciseEnabled: true }) }
})

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-access-"))
process.env.DATA_DIR = dir
process.env.LUX_EXERCISE_API_KEY = "ADM.key"
afterAll(() => {
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

let n = 0
let exId: string
let slotId: string
let jane: ResolvedSession
let admin: ResolvedSession
const req = (url = "http://localhost/x", init?: { method: string; body?: string }) => new NextRequest(url, init)
const actor = { username: "jd", isAdmin: false, impersonating: false }

beforeEach(() => {
  resetDbForTests()
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path.join(dir, `ludus-ux.db${suffix}`), { force: true })
  resetExerciseIdentityCacheForTests()
  resetExercisePresenceForTests()
  clearLudusRangeFetchCache()
  world.down = false
  world.granted = []
  n++
  jane = { sessionId: `j${n}`, username: "jane-doe", isAdmin: false, apiKey: `JD.k${n}` } as ResolvedSession
  admin = { sessionId: `a${n}`, username: "admin", isAdmin: true, apiKey: `ADM.k${n}` } as ResolvedSession
  world.defaults = { [jane.apiKey]: "EX1" }
  world.session = admin as never
  exId = createExerciseRecord({ name: "Ex", createdBy: "admin" }).id
  slotId = createExerciseSlot({ exerciseId: exId, name: "A", rangeId: "EX1" }).id
  upsertExerciseVm({ exerciseId: exId, slotId, proxmoxId: 101, name: "EX1-ws01", cell: "blue" })
})

describe("identity", () => {
  it("matches a member by Ludus user ID at login and under impersonation", async () => {
    setExerciseMember(exId, "JD", "blue", slotId)
    expect((await resolveExerciseActor(jane, req())).username).toBe("jd")
    const asJane = { ...admin, impersonationApiKey: jane.apiKey, impersonationUserId: "Jane Doe", impersonationLudusUserId: "JD", impersonationSshLogin: "jane-doe" }
    expect(await resolveExerciseActor(asJane, req())).toEqual({ username: "jd", isAdmin: false, impersonating: true })
    expect((await resolveExerciseActorFromLayoutSession(asJane)).username).toBe("jd")
    expect(exerciseDisplayNames(["jd"])).toEqual({ jd: "Jane Doe" })

    resetExerciseIdentityCacheForTests()
    world.down = true
    expect((await resolveExerciseActor(jane, req())).username).toBe("jd")
  })

  it("moves memberships stored under a login name", async () => {
    getDb().prepare("INSERT INTO exercise_members (exercise_id, username, cell, slot_id) VALUES (?, 'jane-doe', 'blue', ?)").run(exId, slotId)
    rememberExerciseIdentities([JANE, ADMIN])
    expect(listExerciseMembers(exId).map((m) => m.username)).toEqual(["jd"])
    expect(setExerciseMember(exId, "jane-doe", "red").username).toBe("jd")
  })
})

describe("guards", () => {
  beforeEach(() => void setExerciseMember(exId, "JD", "blue", slotId))

  it("guards requests that fall back to the default range", async () => {
    const none = new URLSearchParams()
    expect((await exerciseGuardForLudusProxyRequest(actor, jane.apiKey, "PUT", "/testing/stop", none, {})).allowed).toBe(false)
    expect((await exerciseGuardForLudusProxyRequest(actor, jane.apiKey, "GET", "/templates", none, {})).allowed).toBe(true)
    expect((await exerciseGuardForLudusProxyRequest(actor, "nobody", "GET", "/range/config", none, {})).allowed).toBe(true)
    expect((await denyExerciseRangeIfNeeded(jane, req(), "", false))?.status).toBe(403)
    expect(await denyExerciseRangeIfNeeded(admin, req(), "", false)).toBeNull()
  })

  it("is not fooled by a decoy or differently cased range ID", async () => {
    expect(exerciseGuardForLudusProxy(actor, "PUT", "/testing/stop", new URLSearchParams("rangeID=ex1"), {}).allowed).toBe(false)
    const decoy = await exerciseGuardForLudusProxyRequest(actor, jane.apiKey, "PUT", "/testing/stop", new URLSearchParams("rangeId=MINE"), {})
    expect(decoy.allowed).toBe(false)
  })

  it("keeps exercise ranges out of server prefetch", async () => {
    expect(await exerciseHidesPrefetch(jane, "EX1")).toBe(true)
    expect(await exerciseHidesPrefetch(jane, "MINE")).toBe(false)
    expect(await exerciseHidesPrefetch(admin, "EX1")).toBe(false)
  })

  it("refuses Control Zones and ranges regular users can reach", async () => {
    await expect(assertRangesAttachable(["LAB", "NEW1"], admin.apiKey)).resolves.toBeUndefined()
    await expect(assertRangesAttachable(["OWNED"], admin.apiKey)).rejects.toThrow(/JD has direct access/)
    await expect(assertRangesAttachable(["CTRL9"], admin.apiKey)).rejects.toThrow(/Control Zone/)
    await expect(assertRangesAttachable(["LAB"], admin.apiKey, "lab")).rejects.toThrow(/Control Zone/)
    world.groups = { "/groups": [{ name: "class", numRanges: 1 }], "/groups/class/ranges": [{ rangeID: "LAB" }], "/groups/class/users": [{ userID: "ADM" }] }
    await expect(assertRangesAttachable(["LAB"], admin.apiKey)).resolves.toBeUndefined()
    world.groups["/groups/class/users"] = [{ userID: "JD" }]
    await expect(assertRangesAttachable(["LAB"], admin.apiKey)).rejects.toThrow(/JD \(through group class\)/)
    world.groups = {}
    world.granted = ["ADM", "JD"]
    await expect(assertRangesAttachable(["LAB"], admin.apiKey)).rejects.toThrow(/JD has direct access/)
  })

  it("can limit blue access to a running exercise", () => {
    const vm = getExerciseVmByProxmoxId(101)
    expect(exerciseVmGuard(actor, vm, "console").allowed).toBe(true)
    updateExerciseSettings(exId, { accessPolicy: "running_only" })
    expect(exerciseVmGuard(actor, vm, "console")).toMatchObject({ allowed: false, error: EXERCISE_CLOSED_BLUE_DENY_MESSAGE })
    updateExerciseLifecycle(exId, "start")
    expect(exerciseVmGuard(actor, vm, "console").allowed).toBe(true)
    updateExerciseLifecycle(exId, "end")
    expect(exerciseVmGuard(actor, vm, "console").allowed).toBe(false)
  })

  it("fails closed when Ludus cannot confirm the VM", async () => {
    await resolveExerciseActor(jane, req())
    world.down = true
    expect((await denyExerciseConsoleIfNeeded(jane, req(), 101, "console")).response?.status).toBe(503)
    world.down = false
    resetExercisePresenceForTests()
    clearLudusRangeFetchCache()
    expect(await denyExerciseConsoleIfNeeded(jane, req(), 101, "console")).toMatchObject({ response: null, username: "jd" })
  })

  it("closes a member's consoles on reassignment and removal", async () => {
    const open = () => {
      const close = vi.fn()
      registerActiveVncConsole({ username: "jane-doe", exerciseUser: "jd", exerciseId: exId, exerciseCell: "blue", vmid: "101", close })
      return close
    }
    const ctx = { params: Promise.resolve({ id: exId }) }
    const url = `http://localhost/api/exercise/${exId}/members`
    const first = open()
    await assignMember(req(url, { method: "POST", body: JSON.stringify({ username: "JD", cell: "white" }) }), ctx)
    expect(first).toHaveBeenCalled()
    const second = open()
    await removeMember(req(`${url}?username=jd`, { method: "DELETE" }), ctx)
    expect(second).toHaveBeenCalled()
  })
})
