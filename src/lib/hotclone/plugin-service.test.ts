import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: {
    status: vi.fn(),
    installPinned: vi.fn(async () => "installed=yes\nversion=0.1.0"),
    installSigned: vi.fn(async () => "installed=yes\nversion=0.2.0"),
    repair: vi.fn(async () => "installed=yes"),
    uninstall: vi.fn(async () => "installed=no"),
  },
}))
vi.mock("@/lib/hotclone/store", () => ({ listActiveJobs: vi.fn(() => []), listSources: vi.fn(() => []) }))
vi.mock("@/lib/logs/app-log", () => ({ writeAppLog: vi.fn() }))

import { HotcloneError } from "@/lib/hotclone/errors"
import { hostOps } from "@/lib/hotclone/host-ops"
import { PLUGIN_PROBLEMS } from "@/lib/hotclone/host-parse"
import {
  chooseInstall,
  getPluginStatus,
  invalidatePluginStatus,
  parsePluginActionRequest,
  runPluginAction,
} from "@/lib/hotclone/plugin-service"
import { listActiveJobs, listSources } from "@/lib/hotclone/store"
import type { HotcloneJobInternal, HotclonePluginStatus, HotcloneSource } from "@/lib/hotclone/types"
import { writeAppLog } from "@/lib/logs/app-log"

const status = vi.mocked(hostOps.status)
const PIN = "d95a99500741e2bdf47cffe7cfcecfccfe1472b3"

function ready(): HotclonePluginStatus {
  return {
    installed: true,
    version: "0.1.0",
    parts: { cli: true, helper: true, module: true, registered: true, moduleLoads: true, api: true },
    needsRepair: false,
    busy: false,
    source: { repo: "https://github.com/ryokubaka/pve-hotclone", tag: "v0.1.0", commit: PIN },
    host: {
      ok: true,
      node: "ludus",
      proxmoxVersion: "pve-manager/9.2.3",
      qemuVersion: "QEMU emulator version 11.0.0",
      instantAvailable: true,
      storage: [{ name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true }],
      warnings: [],
    },
    ready: true,
    problem: null,
    luxHostVersion: 13,
    checkedAt: 1,
  }
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (err) {
    if (err instanceof HotcloneError) return err.code
    throw err
  }
  throw new Error("expected a HotcloneError")
}

beforeEach(() => {
  vi.clearAllMocks()
  invalidatePluginStatus()
  status.mockResolvedValue(ready())
  vi.mocked(listActiveJobs).mockReturnValue([])
  vi.mocked(listSources).mockReturnValue([])
})

describe("plugin status problem", () => {
  async function problemFor(mutate: (s: HotclonePluginStatus) => void) {
    const s = ready()
    mutate(s)
    // The host may report a stale verdict. The service re-derives it.
    s.problem = null
    s.ready = true
    status.mockResolvedValueOnce(s)
    const out = await getPluginStatus({ refresh: true })
    expect(out.ready).toBe(out.problem === null)
    return out.problem
  }

  it("follows the order in spec §5.1", async () => {
    const broken = (s: HotclonePluginStatus) => {
      s.installed = false
      s.needsRepair = true
      s.host!.ok = false
      s.host!.warnings = ["Proxmox 8.4 is not 9.x; v0.1.0 targets 9.x"]
      s.host!.instantAvailable = false
      s.host!.storage = []
    }
    expect(await problemFor((s) => { broken(s); s.luxHostVersion = 9 })).toBe(PLUGIN_PROBLEMS.helperOutdated)
    expect(await problemFor((s) => { broken(s) })).toBe(PLUGIN_PROBLEMS.notInstalled)
    expect(await problemFor((s) => { broken(s); s.installed = true })).toBe(PLUGIN_PROBLEMS.needsRepair)
    expect(await problemFor((s) => { broken(s); s.installed = true; s.needsRepair = false })).toBe(
      "Proxmox 8.4 is not 9.x; v0.1.0 targets 9.x",
    )
    expect(await problemFor((s) => {
      broken(s)
      s.installed = true
      s.needsRepair = false
      s.host!.ok = true
    })).toBe(PLUGIN_PROBLEMS.noInstant)
    expect(await problemFor((s) => {
      broken(s)
      s.installed = true
      s.needsRepair = false
      s.host!.ok = true
      s.host!.instantAvailable = true
    })).toBe(PLUGIN_PROBLEMS.noStorage)
    expect(await problemFor(() => undefined)).toBeNull()
  })

  it("uses a generic sentence when the host check fails without a warning", async () => {
    expect(await problemFor((s) => { s.host!.ok = false; s.host!.warnings = [] })).toBe(PLUGIN_PROBLEMS.hostCheck)
    expect(await problemFor((s) => { s.host = null })).toBe(PLUGIN_PROBLEMS.hostCheck)
  })

  it("reports an old lux-host as a status, not an error", async () => {
    status.mockRejectedValueOnce(new HotcloneError("helper_outdated", "old"))
    const out = await getPluginStatus({ refresh: true })
    expect(out.ready).toBe(false)
    expect(out.installed).toBe(false)
    expect(out.luxHostVersion).toBeNull()
    expect(out.problem).toBe(PLUGIN_PROBLEMS.helperOutdated)
  })

  it("caches the status and refreshes on request", async () => {
    await getPluginStatus()
    await getPluginStatus()
    expect(status).toHaveBeenCalledTimes(1)
    await getPluginStatus({ refresh: true })
    expect(status).toHaveBeenCalledTimes(2)
  })

  it("passes other host errors through", async () => {
    status.mockRejectedValueOnce(new HotcloneError("host_op_failed", "ssh down"))
    expect(await codeOf(getPluginStatus({ refresh: true }))).toBe("host_op_failed")
  })
})

describe("install source choice", () => {
  it("uses the pin table for no source and for the default repo at a pinned commit", () => {
    expect(chooseInstall()).toEqual({ kind: "pinned", tag: "v0.2.0" })
    expect(chooseInstall({ repo: "https://github.com/ryokubaka/pve-hotclone", tag: "v0.1.0", commit: PIN })).toEqual({ kind: "pinned", tag: "v0.1.0" })
    expect(chooseInstall({ repo: "https://github.com/ryokubaka/pve-hotclone.git", tag: "v0.1.0", commit: PIN.toUpperCase() })).toEqual({
      kind: "pinned",
      tag: "v0.1.0",
    })
  })

  it("signs everything else after checking its shape", () => {
    expect(chooseInstall({ repo: "https://github.com/ryokubaka/pve-hotclone", tag: "v0.1.0", commit: "b".repeat(40) })).toEqual({
      kind: "signed",
      source: { repo: "https://github.com/ryokubaka/pve-hotclone", tag: "v0.1.0", commit: "b".repeat(40) },
    })
    expect(chooseInstall({ repo: "https://gitlab.example.com/me/pve-hotclone", tag: "v0.2.0", commit: "c".repeat(40) }).kind).toBe("signed")
    expect(() => chooseInstall({ repo: "http://example.com/x", tag: "v0.2.0", commit: "c".repeat(40) })).toThrow(/https/)
    expect(() => chooseInstall({ repo: "https://example.com/../x", tag: "v0.2.0", commit: "c".repeat(40) })).toThrow(/https/)
    expect(() => chooseInstall({ repo: "https://example.com/x", tag: "main", commit: "c".repeat(40) })).toThrow(/tag/)
    expect(() => chooseInstall({ repo: "https://example.com/x", tag: "v0.2.0", commit: "abc" })).toThrow(/commit/)
  })

  it("runPluginAction calls the matching host operation", async () => {
    await runPluginAction({ action: "install" }, "admin")
    expect(hostOps.installPinned).toHaveBeenCalledWith("v0.2.0")
    expect(hostOps.installSigned).not.toHaveBeenCalled()
    const custom = { repo: "https://example.com/me/pve-hotclone", tag: "v0.2.0", commit: "c".repeat(40) }
    const res = await runPluginAction({ action: "install", source: custom }, "admin")
    expect(hostOps.installSigned).toHaveBeenCalledWith(custom)
    expect(res.log).toBe("installed=yes\nversion=0.2.0")
    expect(res.ok).toBe(true)
  })
})

describe("runPluginAction", () => {
  it("check refreshes the status and returns an empty log", async () => {
    await getPluginStatus()
    const res = await runPluginAction({ action: "check" }, "admin")
    expect(res).toMatchObject({ ok: true, log: "" })
    expect(status).toHaveBeenCalledTimes(2)
    expect(writeAppLog).toHaveBeenCalledWith(expect.objectContaining({ event: "hotclone_plugin_check", username: "admin", outcome: "success" }))
  })

  it("refuses install, repair, and uninstall while a job is active", async () => {
    vi.mocked(listActiveJobs).mockReturnValue([{ id: "j1" } as HotcloneJobInternal])
    for (const action of ["install", "update", "repair", "uninstall"] as const) {
      expect(await codeOf(runPluginAction({ action }, "admin"))).toBe("plugin_busy")
    }
    expect(hostOps.installPinned).not.toHaveBeenCalled()
    expect(hostOps.repair).not.toHaveBeenCalled()
    expect(hostOps.uninstall).not.toHaveBeenCalled()
  })

  it("refuses uninstall while a source exists", async () => {
    vi.mocked(listSources).mockReturnValue([{ id: "s1" } as HotcloneSource])
    const err = (await runPluginAction({ action: "uninstall" }, "admin").catch((e: unknown) => e)) as HotcloneError
    expect(err.code).toBe("source_protected")
    expect(err.httpStatus).toBe(409)
    expect(err.message).toBe("Delete every Hot Clone source first.")
    expect(hostOps.uninstall).not.toHaveBeenCalled()
    // Repair is still allowed.
    await runPluginAction({ action: "repair" }, "admin")
    expect(hostOps.repair).toHaveBeenCalled()
  })

  it("returns the op output and a fresh status after the action", async () => {
    await getPluginStatus()
    const after = { ...ready(), installed: false, version: null }
    status.mockResolvedValueOnce(after)
    const res = await runPluginAction({ action: "uninstall" }, "admin")
    expect(res.log).toBe("installed=no")
    expect(res.status.installed).toBe(false)
    expect(res.status.problem).toBe(PLUGIN_PROBLEMS.notInstalled)
    expect(writeAppLog).toHaveBeenCalledWith(expect.objectContaining({ event: "hotclone_plugin_uninstall", outcome: "success" }))
  })

  it("logs a failed action and passes the error through", async () => {
    vi.mocked(hostOps.repair).mockRejectedValueOnce(new HotcloneError("plugin_busy", "busy"))
    expect(await codeOf(runPluginAction({ action: "repair" }, "admin"))).toBe("plugin_busy")
    expect(writeAppLog).toHaveBeenCalledWith(expect.objectContaining({ event: "hotclone_plugin_repair", outcome: "blocked" }))
  })
})

describe("update", () => {
  it("installs the pinned release over an official 0.1.0 install", async () => {
    const res = await runPluginAction({ action: "update" }, "admin")
    expect(hostOps.installPinned).toHaveBeenCalledWith("v0.2.0")
    expect(hostOps.installSigned).not.toHaveBeenCalled()
    expect(res.ok).toBe(true)
    expect(writeAppLog).toHaveBeenCalledWith(expect.objectContaining({ event: "hotclone_plugin_update", outcome: "success", detail: "pinned v0.2.0" }))
  })

  it("updates an official same-version install when its pinned commit changed", async () => {
    status.mockResolvedValue({
      ...ready(),
      version: "0.2.0",
      source: { repo: "https://github.com/ryokubaka/pve-hotclone", tag: "v0.2.0", commit: "e9a9ffd9a795dddde85af482c2489364e9d4d724" },
    })
    const res = await runPluginAction({ action: "update" }, "admin")
    expect(hostOps.installPinned).toHaveBeenCalledWith("v0.2.0")
    expect(res.ok).toBe(true)
  })

  it("refuses a custom source and an install that is already the pin", async () => {
    status.mockResolvedValue({
      ...ready(),
      source: { repo: "https://example.com/me/pve-hotclone", tag: "v0.1.0", commit: PIN },
    })
    expect(await codeOf(runPluginAction({ action: "update" }, "admin"))).toBe("bad_request")
    status.mockResolvedValue({
      ...ready(),
      version: "0.2.0",
      source: { repo: "https://github.com/ryokubaka/pve-hotclone", tag: "v0.2.0", commit: "8ea01f44e1133e1fa50b674296500efd5243c199" },
    })
    expect(await codeOf(runPluginAction({ action: "update" }, "admin"))).toBe("bad_request")
    expect(hostOps.installPinned).not.toHaveBeenCalled()
  })

  it("refuses update when pve-hotclone is not installed", async () => {
    status.mockResolvedValue({ ...ready(), installed: false, version: null })
    expect(await codeOf(runPluginAction({ action: "update" }, "admin"))).toBe("bad_request")
    expect(hostOps.installPinned).not.toHaveBeenCalled()
  })
})

describe("parsePluginActionRequest", () => {
  it("accepts update and a source only for install", () => {
    expect(parsePluginActionRequest({ action: "check" })).toEqual({ action: "check" })
    const source = { repo: "https://example.com/x", tag: "v0.2.0", commit: "c".repeat(40) }
    expect(parsePluginActionRequest({ action: "install", source })).toEqual({ action: "install", source })
    expect(parsePluginActionRequest({ action: "update" })).toEqual({ action: "update" })
    expect(() => parsePluginActionRequest({ action: "repair", source })).toThrow(/Only install/)
    expect(() => parsePluginActionRequest({ action: "update", source })).toThrow(/Only install/)
    expect(() => parsePluginActionRequest({ action: "reboot" })).toThrow(/action/)
    expect(() => parsePluginActionRequest(null)).toThrow(/JSON object/)
    expect(() => parsePluginActionRequest({ action: "install", source: { repo: "x" } })).toThrow(/repo, tag, and commit/)
  })
})
