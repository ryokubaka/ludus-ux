import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb } from "@/lib/core/db"
import { exerciseProxmoxAuth, inspectExerciseProxmoxScope } from "@/lib/exercise/proxmox-scope"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { createExerciseRecord, createExerciseSlot } from "@/lib/exercise/store"
import { parseProxmoxApiToken, proxmoxAuthHeaders } from "@/lib/proxmox/proxmox-auth"
import { proxmoxGuestExec, proxmoxVmPowerAction } from "@/lib/proxmox/proxmox-guest-agent"

const pve = vi.hoisted(() => ({ calls: [] as Array<{ url: string; headers: Record<string, string> }>, perms: {} as Record<string, Record<string, number>> }))
vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: async (url: string, init: { headers: Record<string, string> }) => {
    pve.calls.push({ url, headers: init.headers })
    const data = url.includes("/cluster/resources")
      ? [{ vmid: 101, node: "n1", name: "EX1-ws01", pool: "EX1", type: "qemu" }, { vmid: 500, node: "n1", name: "other", pool: "LAB", type: "qemu" }]
      : url.includes("/access/permissions")
        ? pve.perms
        : url.includes("exec-status")
          ? { exited: 1, exitcode: 0, "out-data": "hi" }
          : url.includes("/agent/exec")
            ? { pid: 7 }
            : "UPID"
    return new Response(JSON.stringify({ data }), { status: 200 })
  },
}))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ sshHost: "pve", proxmoxSshUser: "root", proxmoxSshPassword: "rootpw" }) }))

const TOKEN = "lux@pve!ex=12345678-aaaa-bbbb"
const ROLE = { "VM.Audit": 1, "VM.Console": 1, "VM.PowerMgmt": 1, "VM.GuestAgent.Unrestricted": 1 }

beforeEach(() => {
  getDb().exec("DELETE FROM exercises")
  const ex = createExerciseRecord({ name: "Ex", createdBy: "a" })
  createExerciseSlot({ exerciseId: ex.id, name: "A", rangeId: "EX1" })
  pve.calls = []
  vi.stubEnv("LUX_EXERCISE_PROXMOX_TOKEN", TOKEN)
})
afterEach(() => vi.unstubAllEnvs())

describe("scoped Proxmox token", () => {
  it("parses tokens and refuses a malformed one", () => {
    expect(parseProxmoxApiToken(`PVEAPIToken=${TOKEN}`)).toBe(TOKEN)
    vi.stubEnv("LUX_EXERCISE_PROXMOX_TOKEN", "nonsense")
    expect(() => resolveExerciseProxmoxCredentials()).toThrow(/LUX_EXERCISE_PROXMOX_TOKEN/)
    vi.stubEnv("LUX_EXERCISE_PROXMOX_TOKEN", "")
    expect(resolveExerciseProxmoxCredentials()).toMatchObject({ user: "root", password: "rootpw" })
    expect(proxmoxAuthHeaders({ cookie: "c", csrf: "t" })).toEqual({ Cookie: "PVEAuthCookie=c", CSRFPreventionToken: "t" })
  })

  it("authenticates with the token and never logs in", async () => {
    const creds = resolveExerciseProxmoxCredentials()
    const auth = await exerciseProxmoxAuth(creds)
    expect(await proxmoxGuestExec(creds, 101, ["true"], { auth, pollMs: 1 })).toMatchObject({ ok: true, stdout: "hi" })
    expect((await proxmoxVmPowerAction(creds, 101, "start")).ok).toBe(true)
    expect(pve.calls.every((c) => c.headers.Authorization === `PVEAPIToken=${TOKEN}` && !c.url.includes("ticket"))).toBe(true)
  })

  it("refuses VMs outside exercise pools", async () => {
    const creds = resolveExerciseProxmoxCredentials()
    const res = await proxmoxGuestExec(creds, 500, ["true"], { node: "n1" })
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/outside the exercise ranges/)
    expect((await proxmoxVmPowerAction(creds, 500, "stop")).ok).toBe(false)
    expect(pve.calls.some((c) => c.url.includes("/qemu/500"))).toBe(false)
    expect((await proxmoxGuestExec(resolveExerciseProxmoxCredentials({ onlyPool: "LAB" }), 500, ["true"], { pollMs: 1 })).ok).toBe(true)
  })

  it("reports missing and excessive rights", async () => {
    const creds = resolveExerciseProxmoxCredentials()
    pve.perms = { "/pool/EX1": ROLE }
    expect(await inspectExerciseProxmoxScope(creds)).toMatchObject({ ok: true, warnings: [], pools: ["EX1"], identity: "lux@pve!ex" })
    pve.perms = { "/": { "VM.Audit": 1, "VM.Console": 1, "Sys.Modify": 1 } }
    const report = await inspectExerciseProxmoxScope(creds)
    expect(report.ok).toBe(false)
    expect(report.problems).toHaveLength(2)
    expect(report.warnings).toHaveLength(2)
    expect(JSON.stringify(report)).not.toContain("12345678")
  })
})
