import { NextRequest, NextResponse } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { POST as login } from "@/app/api/auth/exercise/login/route"
import { POST as logout } from "@/app/api/auth/exercise/logout/route"
import { GET as vncInfo } from "@/app/api/console/vnc-info/route"
import { GET as listAccounts, POST as createAccounts } from "@/app/api/exercise/[id]/accounts/route"
import { GET as getExercise } from "@/app/api/exercise/[id]/route"
import { GET as listExercises } from "@/app/api/exercise/route"
import { getDb } from "@/lib/core/db"
import { resetRateLimit } from "@/lib/core/rate-limit"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { PARTICIPANT_COOKIE, participantMayCallApi } from "@/lib/exercise/platform/access-policy"
import {
  createExerciseAccounts,
  deleteExerciseAccount,
  listExerciseAccounts,
  loginExerciseAccount,
  readParticipantSession,
  resetExerciseAccountPassword,
  setExerciseAccountDisabled,
  sweepExpiredParticipantSessions,
} from "@/lib/exercise/platform/accounts"
import type { CredentialView } from "@/lib/exercise/platform/types"
import { createExerciseRecord, createExerciseSlot, setExerciseMember, upsertExerciseVm } from "@/lib/exercise/store"
import { registerActiveVncConsole } from "@/lib/proxmox/vnc-token-store"
import { requireSession } from "@/lib/session/require-session"
import { establishSession, resolveSession } from "@/lib/session/session"
import { proxy } from "@/proxy"

vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async (rawPath: string, opts: { apiKey: string }) => {
    const url = new URL(rawPath, "http://ludus.test")
    if (url.pathname === "/user") {
      const admin = opts.apiKey.startsWith("ADM")
      return { status: 200, data: [{ userID: admin ? "ADM" : "CTL", name: "x", proxmoxUsername: admin ? "admin" : "ctl", isAdmin: admin }] }
    }
    return { status: 503, error: "down" }
  },
}))
vi.mock("@/lib/settings/settings-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/settings/settings-store")>()
  return { ...real, getSettings: () => ({ ...real.getSettings(), exerciseEnabled: true }) }
})

let exId: string
let slotId: string
let cred: CredentialView

const req = (path: string, cookie = "", method = "GET", body?: unknown) =>
  new NextRequest(`http://localhost${path}`, { method, headers: { cookie }, body: body === undefined ? undefined : JSON.stringify(body) })
const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
const cookieOf = (res: NextResponse) => res.cookies.getAll().filter((c) => c.value).map((c) => `${c.name}=${c.value}`).join("; ")

async function signIn(c = cred): Promise<string> {
  const res = await login(req("/api/auth/exercise/login", "", "POST", { username: c.username, password: c.password }))
  expect(res.status).toBe(200)
  return cookieOf(res)
}
async function lux(username: string, apiKey: string, isAdmin: boolean) {
  const res = NextResponse.json({})
  await establishSession(res, { username, apiKey, isAdmin, sshPassword: "pw" })
  return cookieOf(res)
}
const accountId = () => listExerciseAccounts(exId)[0]!.id
const token = (cookie: string) => cookie.split("=")[1]!

beforeEach(async () => {
  getDb().exec("DELETE FROM exercises; DELETE FROM exercise_identities;")
  resetRateLimit()
  exId = createExerciseRecord({ name: "Ex", createdBy: "admin" }).id
  slotId = createExerciseSlot({ exerciseId: exId, name: "A", rangeId: "EX1" }).id
  ;[cred] = (await createExerciseAccounts(exId, [{ displayName: "Alex Kim", cell: "blue", slotId }], { createdBy: "admin" })) as [CredentialView]
})

describe("exercise accounts", () => {
  it("stores only hashes", async () => {
    expect(cred.username).toBe("ex.alex.kim")
    const cookie = await signIn()
    const dump = JSON.stringify([getDb().prepare("SELECT * FROM exercise_accounts").all(), getDb().prepare("SELECT * FROM exercise_account_sessions").all()])
    expect(dump).not.toContain(cred.password)
    expect(dump).not.toContain(token(cookie))
    expect(JSON.stringify(listExerciseAccounts(exId))).not.toContain("scrypt")
  })

  it("confines the session to its own exercise", async () => {
    const cookie = await signIn()
    expect(await resolveSession(req("/api/exercise", cookie))).toBeNull()
    const list = await (await listExercises(req("/api/exercise", cookie))).json()
    expect(list.isAdmin).toBe(false)
    expect(list.exercises.map((e: { id: string }) => e.id)).toEqual([exId])
    const view = await (await getExercise(req(`/api/exercise/${exId}`, cookie), ctx(exId))).json()
    expect(view).toMatchObject({ cell: "blue", username: cred.username, memberSlotId: slotId })

    const other = createExerciseRecord({ name: "Other", createdBy: "admin" }).id
    expect((await getExercise(req(`/api/exercise/${other}`, cookie), ctx(other))).status).toBe(404)
    for (const path of ["/api/proxy/range", "/api/settings", "/api/exercise/options", "/api/exercise/scenarios", `/api/exercise/${exId}/accounts`, `/api/exercise/${exId}/jobs`, "/api/console/spice"]) {
      expect((await requireSession(req(path, cookie))).ok).toBe(false)
      expect((await proxy(req(path, cookie))).status).toBe(403)
    }
    expect((await requireSession(req("/api/exercise", cookie, "POST"))).ok).toBe(false)
    expect((await proxy(req("/ranges", cookie))).headers.get("location")).toMatch(/\/exercise$/)
    expect((await proxy(req("/exercise", cookie))).headers.get("location")).toBeNull()
    expect((await vncInfo(req("/api/console/vnc-info?vmId=4242", cookie))).status).toBe(403)
    const slot2 = createExerciseSlot({ exerciseId: exId, name: "B", rangeId: "EX2" }).id
    upsertExerciseVm({ exerciseId: exId, slotId: slot2, proxmoxId: 202, name: "EX2-ws01", cell: "blue" })
    expect((await vncInfo(req("/api/console/vnc-info?vmId=202", cookie))).status).toBe(403)
    expect(participantMayCallApi(`/api/exercise/${exId}/../../settings`)).toBe(false)
  })

  it("leaves normal LUX sessions alone", async () => {
    const admin = await lux("admin", "ADM.key", true)
    expect((await requireSession(req("/api/settings", admin))).ok).toBe(true)
    expect((await (await listExercises(req("/api/exercise", admin))).json()).isAdmin).toBe(true)
    const both = `${admin}; ${await signIn()}`
    const gate = await requireSession(req("/api/exercise", both))
    expect(gate.ok && gate.session.username).toBe("admin")
    expect((await proxy(req("/ranges"))).headers.get("location")).toMatch(/\/login/)
    const clash = await resolveExerciseActor({ sessionId: "s", username: cred.username, isAdmin: false, apiKey: "", loginAt: "" }, req("/api/exercise"))
    expect(clash.username).not.toBe(cred.username)
  })

  it("lets control manage accounts but not grant control", async () => {
    setExerciseMember(exId, "ctl", "control")
    const ctl = await lux("ctl", "CTL.key", false)
    const url = `/api/exercise/${exId}/accounts`
    const ok = await createAccounts(req(url, ctl, "POST", { accounts: [{ displayName: "Alex Kim", cell: "white" }] }), ctx(exId))
    expect((await ok.json()).credentials[0].username).toBe("ex.alex.kim2")
    expect((await createAccounts(req(url, ctl, "POST", { accounts: [{ displayName: "X", cell: "control" }] }), ctx(exId))).status).toBe(400)
    expect(() => setExerciseMember(exId, cred.username, "control")).toThrow(/LUX account/)
    const other = createExerciseRecord({ name: "Other", createdBy: "admin" }).id
    expect(() => setExerciseMember(other, cred.username, "red")).toThrow(/reserved/)
    expect((await listAccounts(req(url, await signIn()), ctx(exId))).status).toBe(401)
  })

  it("locks one account after failures without affecting others", async () => {
    const [second] = await createExerciseAccounts(exId, [{ displayName: "Sam", cell: "red", slotId: null }], { createdBy: "admin" })
    for (let i = 0; i < 4; i++) expect(await loginExerciseAccount(cred.username, "wrong")).toMatchObject({ status: 401 })
    expect(await loginExerciseAccount(cred.username, "wrong")).toMatchObject({ status: 429 })
    expect(await loginExerciseAccount(cred.username, cred.password)).toMatchObject({ status: 429 })
    expect(listExerciseAccounts(exId).find((a) => a.username === cred.username)?.status).toBe("locked")
    expect((await loginExerciseAccount(second!.username, second!.password)).ok).toBe(true)
  })

  it("limits API writes per account", async () => {
    const cookie = await signIn()
    for (let i = 0; i < 60; i++) expect((await requireSession(req(`/api/exercise/${exId}/injects`, cookie, "POST"))).ok).toBe(true)
    const over = await requireSession(req(`/api/exercise/${exId}/injects`, cookie, "POST"))
    expect(!over.ok && over.response.status).toBe(429)
    expect((await requireSession(req(`/api/exercise/${exId}`, cookie))).ok).toBe(true)
  })

  it("expires accounts and sessions and closes consoles", async () => {
    await expect(createExerciseAccounts(exId, [{ displayName: "Z", cell: "red", slotId: null }], { createdBy: "a", expiresAt: Date.now() + 40 * 864e5 })).rejects.toThrow(/30 days/)
    const cookie = await signIn()
    const session = readParticipantSession(token(cookie))!
    expect(session.expiresAt - session.createdAt).toBe(12 * 3_600_000)
    const close = vi.fn()
    registerActiveVncConsole({ username: cred.username, exerciseId: exId, exerciseUser: cred.username, participantSession: session.sessionId, close })
    getDb().prepare("UPDATE exercise_accounts SET expires_at = ?").run(Date.now() - 1)
    expect(readParticipantSession(token(cookie))).toBeNull()
    expect(sweepExpiredParticipantSessions()).toBe(1)
    expect(close).toHaveBeenCalled()
    expect((await loginExerciseAccount(cred.username, cred.password)).ok).toBe(false)
  })

  it("ends sessions on logout, reset, disable, and delete", async () => {
    let cookie = await signIn()
    await logout(req("/api/auth/exercise/logout", cookie, "POST"))
    expect(readParticipantSession(token(cookie))).toBeNull()
    cookie = await signIn()
    const fresh = await resetExerciseAccountPassword(exId, accountId())
    expect(readParticipantSession(token(cookie))).toBeNull()
    expect((await loginExerciseAccount(cred.username, cred.password)).ok).toBe(false)
    cookie = await signIn(fresh)
    setExerciseAccountDisabled(exId, accountId(), true)
    expect(readParticipantSession(token(cookie))).toBeNull()
    setExerciseAccountDisabled(exId, accountId(), false)
    cookie = await signIn(fresh)
    deleteExerciseAccount(exId, accountId())
    expect(readParticipantSession(token(cookie))).toBeNull()
    expect(cookie.startsWith(PARTICIPANT_COOKIE)).toBe(true)
  })
})
