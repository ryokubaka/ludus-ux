import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  ADMIN_SHARED_RANGE_ID,
  SHARED_SERVICE_SHARE_TEMPLATE,
  assertSharedServiceTemplateReady,
  checkSharedServiceTemplateBuilt,
  ensureSharedServiceAnsibleDeps,
  isValidLudusRangeId,
  resolveSharedServiceDeployRange,
  resolveSharedServiceTemplateName,
} from "@/lib/admin/shared-service-deploy"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { hotcloneRangeGuard } from "@/lib/hotclone/guard"
import { getAllOwnership, setOwnership } from "@/lib/range/range-ownership-store"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { getSettings } from "@/lib/settings/settings-store"
import { readLudusPlatformRequirementsYaml } from "@/lib/ludus/ludus-platform-ansible-requirements"
import {
  findMissingAnsibleRequirementsServer,
  installMissingAnsibleRequirementsServer,
} from "@/lib/ansible/ansible-requirements-server"
import { ensureAnsibleHomeLayoutAsRoot } from "@/lib/ansible/ansible-home-repair"

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(),
  ludusRangeCreateApiKey: vi.fn((sessionKey?: string, rootKey?: string) => (sessionKey || rootKey || "").trim()),
}))

vi.mock("@/lib/hotclone/guard", () => ({
  hotcloneRangeGuard: vi.fn(() => ({ allowed: true })),
}))

vi.mock("@/lib/range/range-ownership-store", () => ({
  getAllOwnership: vi.fn(() => new Map<string, string>()),
  setOwnership: vi.fn(),
}))

vi.mock("@/lib/admin/admin-data", () => ({
  bustAdminCache: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({
  revalidateLudusResource: vi.fn(),
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: vi.fn(() => ({ rootApiKey: "ROOT.key" })),
}))

vi.mock("@/lib/ludus/ludus-platform-ansible-requirements", () => ({
  readLudusPlatformRequirementsYaml: vi.fn(),
}))

vi.mock("@/lib/ansible/ansible-requirements-server", () => ({
  findMissingAnsibleRequirementsServer: vi.fn(),
  installMissingAnsibleRequirementsServer: vi.fn(),
}))

vi.mock("@/lib/ansible/ansible-home-repair", () => ({
  ensureAnsibleHomeLayoutAsRoot: vi.fn(async () => {}),
}))

describe("shared-service-deploy", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(hotcloneRangeGuard).mockReturnValue({ allowed: true })
    vi.mocked(getAllOwnership).mockReturnValue(new Map())
    vi.mocked(getSettings).mockReturnValue({ rootApiKey: "ROOT.key" } as never)
  })

  describe("isValidLudusRangeId", () => {
    it("accepts valid Proxmox pool / Ludus range IDs and rejects traversal or spaces", () => {
      expect(isValidLudusRangeId("admin-shared")).toBe(true)
      expect(isValidLudusRangeId("ADM_01")).toBe(true)
      expect(isValidLudusRangeId("team/lab1")).toBe(true)
      expect(isValidLudusRangeId("")).toBe(false)
      expect(isValidLudusRangeId("1starts-with-digit")).toBe(false)
      expect(isValidLudusRangeId("../escape")).toBe(false)
      expect(isValidLudusRangeId("bad space")).toBe(false)
    })
  })

  describe("template resolution & checks", () => {
    it("uses debian-13 for nexus on Ludus >= 2.3.2 and debian-11 on older Ludus", () => {
      expect(resolveSharedServiceTemplateName("nexus", { ludusVersion: "2.3.2" })).toBe(
        "debian-13-x64-server-template",
      )
      expect(resolveSharedServiceTemplateName("nexus", { ludusVersion: "2.3.1" })).toBe(
        "debian-11-x64-server-template",
      )
    })

    it("always requires debian-12-x64-server-template for share regardless of Ludus version", () => {
      expect(resolveSharedServiceTemplateName("share", { ludusVersion: "2.3.2" })).toBe(
        SHARED_SERVICE_SHARE_TEMPLATE,
      )
      expect(resolveSharedServiceTemplateName("share", { ludusVersion: "2.2.0" })).toBe(
        SHARED_SERVICE_SHARE_TEMPLATE,
      )
    })

    it("reports missing or unbuilt templates with service-specific guidance", () => {
      const builtMap = new Map<string, boolean>([
        ["debian-13-x64-server-template", true],
        ["debian-12-x64-server-template", false],
      ])
      expect(checkSharedServiceTemplateBuilt("nexus", builtMap, "2.3.2")).toEqual({
        ok: true,
        template: "debian-13-x64-server-template",
      })
      const shareCheck = checkSharedServiceTemplateBuilt("share", builtMap, "2.3.2")
      expect(shareCheck.ok).toBe(false)
      if (!shareCheck.ok) {
        expect(shareCheck.reason).toBe("need_build")
        expect(shareCheck.template).toBe("debian-12-x64-server-template")
        expect(shareCheck.error).toContain("Ludus File Share")
      }
    })

    it("checks live /version and /templates via assertSharedServiceTemplateReady", async () => {
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/version") return { data: { result: "2.3.4" }, status: 200 }
        if (path === "/templates") {
          return {
            data: [{ name: "debian-12-x64-server-template", built: true }],
            status: 200,
          }
        }
        return { error: "unexpected", status: 500 }
      })

      const shareRes = await assertSharedServiceTemplateReady("share", "ADM.key")
      expect(shareRes).toEqual({ ok: true, template: "debian-12-x64-server-template" })

      const nexusRes = await assertSharedServiceTemplateReady("nexus", "ADM.key")
      expect(nexusRes.ok).toBe(false)
      if (!nexusRes.ok) {
        expect(nexusRes.reason).toBe("missing")
        expect(nexusRes.template).toBe("debian-13-x64-server-template")
      }
    })
  })

  describe("ensureSharedServiceAnsibleDeps", () => {
    it("installs pinned nexus role from requirements.yml when missing and repairs ~/.ansible", async () => {
      vi.mocked(readLudusPlatformRequirementsYaml).mockResolvedValue(
        "roles:\n  - name: ansible-thoteam.nexus3-oss\n    version: v2.5.2\n",
      )
      vi.mocked(findMissingAnsibleRequirementsServer).mockResolvedValue([
        { kind: "role", name: "ansible-thoteam.nexus3-oss", version: "v2.5.2" },
      ])
      vi.mocked(installMissingAnsibleRequirementsServer).mockResolvedValue({
        ok: true,
        installed: ["ansible-thoteam.nexus3-oss"],
        failed: [],
      })

      const res = await ensureSharedServiceAnsibleDeps("nexus", "ADM.key", "ludusadmin")
      expect(res).toEqual({ ok: true, installed: ["ansible-thoteam.nexus3-oss"] })
      expect(installMissingAnsibleRequirementsServer).toHaveBeenCalledWith(
        "ADM.key",
        [{ kind: "role", name: "ansible-thoteam.nexus3-oss", version: "v2.5.2" }],
        { linuxUser: "ludusadmin" },
      )
      expect(ensureAnsibleHomeLayoutAsRoot).toHaveBeenCalledWith("ludusadmin", { verify: true })
    })

    it("fails with a clear error when required samba collection cannot be installed", async () => {
      vi.mocked(readLudusPlatformRequirementsYaml).mockRejectedValue(new Error("no ssh"))
      vi.mocked(findMissingAnsibleRequirementsServer).mockResolvedValue([
        { kind: "collection", name: "vladgh.samba" },
      ])
      vi.mocked(installMissingAnsibleRequirementsServer).mockResolvedValue({
        ok: false,
        installed: [],
        failed: [{ name: "vladgh.samba", error: "galaxy offline" }],
      })

      const res = await ensureSharedServiceAnsibleDeps("share", "ADM.key")
      expect(res.ok).toBe(false)
      expect(res.error).toContain("vladgh.samba")
      expect(res.error).toContain("galaxy offline")
    })
  })

  describe("resolveSharedServiceDeployRange", () => {
    it("auto-creates admin-shared when ludusadmin default range is missing and only non-admin ranges exist", async () => {
      vi.mocked(ludusRequest).mockImplementation(async (path: string, opts) => {
        if (path === "/range/all") {
          return {
            status: 200,
            data: [
              { rangeID: "ALICE", userID: "ALICE", rangeNumber: 2, rangeState: "SUCCESS", numberOfVMs: 3 },
            ],
          }
        }
        if (path === "/ranges/accessible") return { status: 200, data: [] }
        if (path === "/user/default-range") return { status: 200, data: { defaultRangeID: "ludusadmin" } }
        if (path === "/user") {
          return {
            status: 200,
            data: [{ userID: "ludusadmin", name: "Ludus Admin", isAdmin: true, proxmoxUsername: "ludusadmin" }],
          }
        }
        if (path === "/user/all") {
          return {
            status: 200,
            data: [
              { userID: "ludusadmin", isAdmin: true },
              { userID: "ALICE", isAdmin: false },
            ],
          }
        }
        if (path === "/ranges/ALICE/users") {
          return { status: 200, data: [{ userID: "ALICE" }] }
        }
        if (path === "/ranges/create" && opts?.method === "POST") {
          expect(opts.useAdminEndpoint).toBe(true)
          expect((opts.body as { rangeID: string; userID: string[] }).rangeID).toBe(ADMIN_SHARED_RANGE_ID)
          expect((opts.body as { userID: string[] }).userID).toEqual(["ludusadmin"])
          return { status: 200, data: { rangeID: ADMIN_SHARED_RANGE_ID } }
        }
        if (path === `/ranges/assign/ludusadmin/${ADMIN_SHARED_RANGE_ID}` && opts?.method === "POST") {
          return { status: 200, data: { result: "ok" } }
        }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const res = await resolveSharedServiceDeployRange({
        apiKey: "ADM.key",
        sessionUsername: "ludusadmin",
        service: "nexus",
      })

      expect(res).toEqual({
        ok: true,
        rangeId: ADMIN_SHARED_RANGE_ID,
        createdRange: true,
        reason: "auto_created",
        callerUserId: "ludusadmin",
        callerLinuxUser: "ludusadmin",
      })
      expect(setOwnership).toHaveBeenCalledWith(ADMIN_SHARED_RANGE_ID, "ludusadmin", "ludusadmin")
      expect(bustAdminCache).toHaveBeenCalled()
      expect(revalidateLudusResource).toHaveBeenCalledWith("ranges")
    })

    it("reuses existing idle admin-shared range without creating another", async () => {
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/range/all") {
          return {
            status: 200,
            data: [
              { rangeID: "admin-shared", userID: "ludusadmin", rangeNumber: 5, rangeState: "SUCCESS", numberOfVMs: 0 },
              { rangeID: "ADM2", userID: "admin2", rangeNumber: 2, rangeState: "SUCCESS", numberOfVMs: 4 },
            ],
          }
        }
        if (path === "/ranges/accessible") return { status: 200, data: [] }
        if (path === "/user/default-range") return { status: 200, data: { defaultRangeID: "ADM2" } }
        if (path === "/user") return { status: 200, data: [{ userID: "admin2", isAdmin: true }] }
        if (path === "/user/all") {
          return {
            status: 200,
            data: [
              { userID: "ludusadmin", isAdmin: true },
              { userID: "admin2", isAdmin: true },
            ],
          }
        }
        if (path === "/ranges/admin-shared/users") {
          return { status: 200, data: [{ userID: "ludusadmin" }] }
        }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const res = await resolveSharedServiceDeployRange({
        apiKey: "ADM2.key",
        sessionUsername: "admin2",
        service: "share",
      })

      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.rangeId).toBe("admin-shared")
        expect(res.createdRange).toBe(false)
        expect(res.reason).toBe("admin_shared")
      }
    })

    it("returns 409 when admin-shared is already deploying", async () => {
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/range/all") {
          return {
            status: 200,
            data: [{ rangeID: "admin-shared", userID: "ludusadmin", rangeState: "DEPLOYING" }],
          }
        }
        if (path === "/ranges/accessible") return { status: 200, data: [] }
        if (path === "/user/default-range") return { status: 200, data: {} }
        if (path === "/user") return { status: 200, data: [{ userID: "ludusadmin", isAdmin: true }] }
        if (path === "/user/all") return { status: 200, data: [{ userID: "ludusadmin", isAdmin: true }] }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const res = await resolveSharedServiceDeployRange({
        apiKey: "ADM.key",
        sessionUsername: "ludusadmin",
        service: "nexus",
      })

      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.status).toBe(409)
        expect(res.code).toBe("shared_deploy_in_progress")
      }
    })

    it("prefers an empty admin-only range over a deployed default range", async () => {
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/range/all") {
          return {
            status: 200,
            data: [
              { rangeID: "ADM_LIVE", userID: "admin1", rangeNumber: 1, rangeState: "SUCCESS", numberOfVMs: 6 },
              { rangeID: "ADM_EMPTY", userID: "admin1", rangeNumber: 4, rangeState: "NEVER DEPLOYED", numberOfVMs: 0 },
            ],
          }
        }
        if (path === "/ranges/accessible") {
          return {
            status: 200,
            data: [{ rangeID: "ADM_LIVE" }, { rangeID: "ADM_EMPTY" }],
          }
        }
        if (path === "/user/default-range") return { status: 200, data: { defaultRangeID: "ADM_LIVE" } }
        if (path === "/user") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        if (path === "/user/all") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        if (path === "/ranges/ADM_EMPTY/users") return { status: 200, data: [{ userID: "admin1" }] }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const res = await resolveSharedServiceDeployRange({
        apiKey: "ADM1.key",
        sessionUsername: "admin1",
        service: "nexus",
      })

      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.rangeId).toBe("ADM_EMPTY")
        expect(res.reason).toBe("owned_empty")
      }
    })

    it("skips a default range shared with a non-admin user so Nexus password is never leaked", async () => {
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/range/all") {
          return {
            status: 200,
            data: [
              { rangeID: "SHARED_LAB", userID: "admin1", rangeNumber: 1, rangeState: "NEVER DEPLOYED", numberOfVMs: 0 },
              { rangeID: "ADMIN_ONLY", userID: "admin1", rangeNumber: 2, rangeState: "SUCCESS", numberOfVMs: 2 },
            ],
          }
        }
        if (path === "/ranges/accessible") {
          return { status: 200, data: [{ rangeID: "SHARED_LAB" }, { rangeID: "ADMIN_ONLY" }] }
        }
        if (path === "/user/default-range") return { status: 200, data: { defaultRangeID: "SHARED_LAB" } }
        if (path === "/user") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        if (path === "/user/all") {
          return {
            status: 200,
            data: [
              { userID: "admin1", isAdmin: true },
              { userID: "BOB", isAdmin: false },
            ],
          }
        }
        if (path === "/ranges/SHARED_LAB/users") {
          return { status: 200, data: [{ userID: "admin1" }, { userID: "BOB" }] }
        }
        if (path === "/ranges/ADMIN_ONLY/users") {
          return { status: 200, data: [{ userID: "admin1" }] }
        }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const res = await resolveSharedServiceDeployRange({
        apiKey: "ADM1.key",
        sessionUsername: "admin1",
        service: "nexus",
      })

      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.rangeId).toBe("ADMIN_ONLY")
        expect(res.reason).toBe("owned_range")
      }
    })

    it("rejects explicit rangeId for nexus when non-admin users have access to it", async () => {
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/range/all") {
          return {
            status: 200,
            data: [{ rangeID: "BOB", userID: "BOB", rangeState: "SUCCESS" }],
          }
        }
        if (path === "/ranges/accessible") return { status: 200, data: [] }
        if (path === "/user/default-range") return { status: 200, data: {} }
        if (path === "/user") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        if (path === "/user/all") {
          return {
            status: 200,
            data: [
              { userID: "admin1", isAdmin: true },
              { userID: "BOB", isAdmin: false },
            ],
          }
        }
        if (path === "/ranges/BOB/users") return { status: 200, data: [{ userID: "BOB" }] }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const res = await resolveSharedServiceDeployRange({
        apiKey: "ADM1.key",
        sessionUsername: "admin1",
        service: "nexus",
        requestedRangeId: "BOB",
      })

      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.status).toBe(409)
        expect(res.code).toBe("range_not_admin_only")
      }
    })

    it("skips testing-mode and Hot Clone protected ranges", async () => {
      vi.mocked(hotcloneRangeGuard).mockImplementation((rangeId: string) =>
        rangeId === "HC_SRC"
          ? { allowed: false, status: 409, code: "source_protected", error: "HC_SRC is a Hot Clone source" }
          : { allowed: true },
      )
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/range/all") {
          return {
            status: 200,
            data: [
              { rangeID: "ADM_TEST", userID: "admin1", rangeState: "SUCCESS", testingEnabled: true },
              { rangeID: "HC_SRC", userID: "admin1", rangeState: "SUCCESS" },
              { rangeID: "ADM_OK", userID: "admin1", rangeState: "SUCCESS" },
            ],
          }
        }
        if (path === "/ranges/accessible") {
          return { status: 200, data: [{ rangeID: "ADM_TEST" }, { rangeID: "HC_SRC" }, { rangeID: "ADM_OK" }] }
        }
        if (path === "/user/default-range") return { status: 200, data: { defaultRangeID: "ADM_TEST" } }
        if (path === "/user") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        if (path === "/user/all") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        if (path === "/ranges/ADM_OK/users") return { status: 200, data: [{ userID: "admin1" }] }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const res = await resolveSharedServiceDeployRange({
        apiKey: "ADM1.key",
        sessionUsername: "admin1",
        service: "share",
      })

      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.rangeId).toBe("ADM_OK")
      }
    })

    it("fails closed when explicit rangeId is provided and GET /range/all errors (cannot bypass hotcloneRangeGuard or isRangeAdminOnly)", async () => {
      vi.mocked(hotcloneRangeGuard).mockReturnValue({
        allowed: false,
        status: 409,
        code: "source_protected",
        error: "HC_SRC is protected",
      })
      vi.mocked(ludusRequest).mockImplementation(async (path: string) => {
        if (path === "/range/all") {
          return { status: 503, error: "Ludus API unavailable" }
        }
        if (path === "/ranges/accessible") return { status: 200, data: [] }
        if (path === "/user/default-range") return { status: 200, data: {} }
        if (path === "/user") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        if (path === "/user/all") return { status: 200, data: [{ userID: "admin1", isAdmin: true }] }
        return { error: `unexpected ${path}`, status: 500 }
      })

      const nexusRes = await resolveSharedServiceDeployRange({
        apiKey: "ADM1.key",
        sessionUsername: "admin1",
        service: "nexus",
        requestedRangeId: "BOB",
      })
      expect(nexusRes.ok).toBe(false)
      if (!nexusRes.ok) {
        expect(nexusRes.status).toBe(503)
        expect(nexusRes.code).toBe("range_lookup_failed")
        expect(nexusRes.error).toContain("BOB")
      }

      const shareRes = await resolveSharedServiceDeployRange({
        apiKey: "ADM1.key",
        sessionUsername: "admin1",
        service: "share",
        requestedRangeId: "HC_SRC",
      })
      expect(shareRes.ok).toBe(false)
      if (!shareRes.ok) {
        expect(shareRes.status).toBe(503)
        expect(shareRes.code).toBe("range_lookup_failed")
        expect(shareRes.error).toContain("HC_SRC")
      }
    })
  })
})
