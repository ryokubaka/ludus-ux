import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/goad/goad-ssh", () => ({
  sshExecAccount: vi.fn(),
}))
vi.mock("@/lib/ssh/proxmox-ssh", () => ({
  sshExec: vi.fn(),
}))
vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: vi.fn(),
  getLuxHostUpdateKey: vi.fn(),
  setLuxHostUpdateKey: vi.fn(),
}))
vi.mock("@/lib/lux/lux-host-sync", () => ({
  ensureLuxHostCurrent: vi.fn(),
  resetLuxHostSyncState: vi.fn(),
}))
vi.mock("@/lib/hotclone/plugin-service", () => ({
  invalidatePluginStatus: vi.fn(),
}))

import { sshExecAccount } from "@/lib/goad/goad-ssh"
import { invalidatePluginStatus } from "@/lib/hotclone/plugin-service"
import { bundledLuxHostSha256, bundledLuxHostVersion } from "@/lib/lux/lux-host-install"
import {
  buildLuxHostStatusProbeCommand,
  deriveLuxHostStatus,
  getLuxHostStatus,
  installLuxHostFromSavedSettings,
  parseLuxHostStatusProbe,
  syncLuxHostFromSavedSettings,
} from "@/lib/lux/lux-host-status"
import { ensureLuxHostCurrent, resetLuxHostSyncState } from "@/lib/lux/lux-host-sync"
import { getLuxHostUpdateKey, getSettings, setLuxHostUpdateKey } from "@/lib/settings/settings-store"
import { sshExec as proxmoxSshExec } from "@/lib/ssh/proxmox-ssh"

const accountSsh = vi.mocked(sshExecAccount)
const pveSsh = vi.mocked(proxmoxSshExec)
const settingsMock = vi.mocked(getSettings)
const getKeyMock = vi.mocked(getLuxHostUpdateKey)
const setKeyMock = vi.mocked(setLuxHostUpdateKey)
const ensureSyncMock = vi.mocked(ensureLuxHostCurrent)
const resetSyncMock = vi.mocked(resetLuxHostSyncState)
const invalidatePluginMock = vi.mocked(invalidatePluginStatus)

const BUNDLED_SHA = bundledLuxHostSha256()
const BUNDLED_VER = bundledLuxHostVersion()
const OTHER_SHA = "11".repeat(32)
const KEY = "ab".repeat(32)

function baseSettings(overrides: Partial<ReturnType<typeof getSettings>> = {}) {
  return {
    sshHost: "10.0.0.8",
    sshPort: 22,
    proxmoxSshUser: "root",
    proxmoxSshPassword: "",
    ...overrides,
  } as ReturnType<typeof getSettings>
}

beforeEach(() => {
  vi.clearAllMocks()
  settingsMock.mockReturnValue(baseSettings())
  getKeyMock.mockReturnValue("")
})

describe("parseLuxHostStatusProbe", () => {
  it("parses root probe output with version, revision, and update key", () => {
    const out = [
      "uid=0",
      "user=root",
      "binary=yes",
      "sudo_all=yes",
      "sudo_helper=yes",
      "update_key_host=yes",
      "host_version=10",
      `host_revision=${BUNDLED_SHA}`,
    ].join("\n")
    expect(parseLuxHostStatusProbe(out)).toEqual({
      uid: 0,
      remoteUser: "root",
      binaryPresent: true,
      sudoAll: true,
      sudoHelper: true,
      updateKeyOnHost: true,
      hostVersion: 10,
      hostRevision: BUNDLED_SHA,
    })
  })

  it("ignores malformed version and revision lines", () => {
    const out = "uid=1000\nuser=alice\nbinary=yes\nsudo_all=no\nsudo_helper=no\nupdate_key_host=no\nhost_version=oops\nhost_revision=short\n"
    const parsed = parseLuxHostStatusProbe(out)
    expect(parsed.uid).toBe(1000)
    expect(parsed.binaryPresent).toBe(true)
    expect(parsed.sudoHelper).toBe(false)
    expect(parsed.updateKeyOnHost).toBe(false)
    expect(parsed.hostVersion).toBeNull()
    expect(parsed.hostRevision).toBeNull()
  })

  it("builds a symlink-safe single-call probe without secrets", () => {
    const cmd = buildLuxHostStatusProbeCommand()
    expect(cmd).toContain("/usr/local/sbin/lux-host")
    expect(cmd).toContain("/etc/lux-host.update-key")
    expect(cmd).toContain("! -L /etc/lux-host.update-key")
  })
})

describe("deriveLuxHostStatus", () => {
  it("reports unconfigured SSH cleanly", () => {
    const status = deriveLuxHostStatus({
      sshConfigured: false,
      sshOk: false,
      sshHost: "",
      sshPort: 22,
      sshUser: "root",
      probe: null,
      bundledVersion: BUNDLED_VER,
      bundledRevision: BUNDLED_SHA,
      updateKeyStored: false,
    })
    expect(status.sshConfigured).toBe(false)
    expect(status.canSync).toBe(false)
    expect(status.problem).toMatch(/Settings → Auth/)
  })

  it("allows root SSH accounts to sync even when binary and update key are missing", () => {
    const status = deriveLuxHostStatus({
      sshConfigured: true,
      sshOk: true,
      sshHost: "10.0.0.8",
      sshPort: 22,
      sshUser: "root",
      probe: {
        uid: 0,
        remoteUser: "root",
        binaryPresent: false,
        sudoAll: true,
        sudoHelper: false,
        updateKeyOnHost: false,
        hostVersion: null,
        hostRevision: null,
      },
      bundledVersion: BUNDLED_VER,
      bundledRevision: BUNDLED_SHA,
      updateKeyStored: false,
    })
    expect(status.isRoot).toBe(true)
    expect(status.installed).toBe(false)
    expect(status.canSync).toBe(true)
    expect(status.updateKeyReady).toBe(false)
    expect(status.problem).toMatch(/Run Install/)
  })

  it("flags non-root user with binary on disk but missing sudoers rule", () => {
    const status = deriveLuxHostStatus({
      sshConfigured: true,
      sshOk: true,
      sshHost: "10.0.0.8",
      sshPort: 22,
      sshUser: "alice",
      probe: {
        uid: 1000,
        remoteUser: "alice",
        binaryPresent: true,
        sudoAll: false,
        sudoHelper: false,
        updateKeyOnHost: true,
        hostVersion: null,
        hostRevision: BUNDLED_SHA,
      },
      bundledVersion: BUNDLED_VER,
      bundledRevision: BUNDLED_SHA,
      updateKeyStored: true,
    })
    expect(status.installed).toBe(false)
    expect(status.canSync).toBe(false)
    expect(status.problem).toMatch(/cannot run sudo -n/)
  })

  it("enables self-update sync for outdated non-root v4+ helper with update key, and disables it without key", () => {
    const probe = {
      uid: 1000,
      remoteUser: "alice",
      binaryPresent: true,
      sudoAll: false,
      sudoHelper: true,
      updateKeyOnHost: true,
      hostVersion: 9,
      hostRevision: OTHER_SHA,
    }
    const withKey = deriveLuxHostStatus({
      sshConfigured: true,
      sshOk: true,
      sshHost: "10.0.0.8",
      sshPort: 22,
      sshUser: "alice",
      probe,
      bundledVersion: BUNDLED_VER,
      bundledRevision: BUNDLED_SHA,
      updateKeyStored: true,
    })
    expect(withKey.installed).toBe(true)
    expect(withKey.current).toBe(false)
    expect(withKey.canSync).toBe(true)

    const withoutKey = deriveLuxHostStatus({
      sshConfigured: true,
      sshOk: true,
      sshHost: "10.0.0.8",
      sshPort: 22,
      sshUser: "alice",
      probe: { ...probe, updateKeyOnHost: false },
      bundledVersion: BUNDLED_VER,
      bundledRevision: BUNDLED_SHA,
      updateKeyStored: false,
    })
    expect(withoutKey.canSync).toBe(false)
    expect(withoutKey.problem).toMatch(/Reinstall/)
  })
})

describe("syncLuxHostFromSavedSettings & installLuxHostFromSavedSettings", () => {
  it("installs binary and provisions update key for root SSH accounts without sudoers or root password", async () => {
    settingsMock.mockReturnValue(baseSettings({ proxmoxSshUser: "root" }))
    accountSsh
      .mockResolvedValueOnce({
        code: 0,
        stderr: "",
        stdout: "uid=0\nuser=root\nbinary=no\nsudo_all=yes\nsudo_helper=no\nupdate_key_host=no\n",
      })
      .mockResolvedValueOnce({ code: 0, stderr: "", stdout: "" })
      .mockResolvedValueOnce({
        code: 0,
        stderr: "",
        stdout: `uid=0\nuser=root\nbinary=yes\nsudo_all=yes\nsudo_helper=yes\nupdate_key_host=yes\nhost_version=${BUNDLED_VER}\nhost_revision=${BUNDLED_SHA}\n`,
      })
    // After setLuxHostUpdateKey runs, getLuxHostUpdateKey returns the stored key for the re-probe.
    setKeyMock.mockImplementation((savedKey) => {
      getKeyMock.mockReturnValue(savedKey)
    })

    const res = await syncLuxHostFromSavedSettings()
    expect(res.ok).toBe(true)
    expect(res.status.current).toBe(true)
    expect(res.status.updateKeyReady).toBe(true)
    expect(setKeyMock).toHaveBeenCalledTimes(1)
    expect(setKeyMock.mock.calls[0][0]).toMatch(/^[0-9a-f]{64}$/)
    expect(resetSyncMock).toHaveBeenCalledTimes(1)
    expect(invalidatePluginMock).toHaveBeenCalledTimes(1)
    expect(pveSsh).not.toHaveBeenCalled()
  })

  it("uses self-update for non-root account with existing update key", async () => {
    settingsMock.mockReturnValue(baseSettings({ proxmoxSshUser: "alice" }))
    getKeyMock.mockReturnValue(KEY)
    accountSsh
      .mockResolvedValueOnce({
        code: 0,
        stderr: "",
        stdout: `uid=1000\nuser=alice\nbinary=yes\nsudo_all=no\nsudo_helper=yes\nupdate_key_host=yes\nhost_version=9\nhost_revision=${OTHER_SHA}\n`,
      })
      .mockResolvedValueOnce({
        code: 0,
        stderr: "",
        stdout: `uid=1000\nuser=alice\nbinary=yes\nsudo_all=no\nsudo_helper=yes\nupdate_key_host=yes\nhost_version=${BUNDLED_VER}\nhost_revision=${BUNDLED_SHA}\n`,
      })
    ensureSyncMock.mockResolvedValueOnce({ ok: true, updated: true, detail: "updated" })

    const res = await syncLuxHostFromSavedSettings()
    expect(res.ok).toBe(true)
    expect(ensureSyncMock).toHaveBeenCalledWith({ force: true })
    expect(invalidatePluginMock).toHaveBeenCalledTimes(1)
  })

  it("refuses sync for non-root without sudoAll or update key", async () => {
    settingsMock.mockReturnValue(baseSettings({ proxmoxSshUser: "alice" }))
    accountSsh.mockResolvedValueOnce({
      code: 0,
      stderr: "",
      stdout: "uid=1000\nuser=alice\nbinary=yes\nsudo_all=no\nsudo_helper=yes\nupdate_key_host=no\nhost_version=9\n",
    })

    const res = await syncLuxHostFromSavedSettings()
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/Automatic sync requires/)
  })

  it("installs helper, sudoers, and update key for non-root with rootPassword and redacts secrets on error", async () => {
    settingsMock.mockReturnValue(baseSettings({ proxmoxSshUser: "alice", proxmoxSshPassword: "user-pass" }))
    getKeyMock.mockReturnValue(KEY)
    pveSsh
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("0")
    accountSsh.mockResolvedValueOnce({
      code: 0,
      stderr: "",
      stdout: `uid=1000\nuser=alice\nbinary=yes\nsudo_all=no\nsudo_helper=yes\nupdate_key_host=yes\nhost_version=${BUNDLED_VER}\nhost_revision=${BUNDLED_SHA}\n`,
    })

    const res = await installLuxHostFromSavedSettings("root-secret")
    expect(res.ok).toBe(true)
    expect(setKeyMock).toHaveBeenCalledWith(KEY)
    expect(resetSyncMock).toHaveBeenCalledTimes(1)
    expect(invalidatePluginMock).toHaveBeenCalledTimes(1)

    pveSsh.mockRejectedValueOnce(new Error("boom root-secret user-pass"))
    accountSsh.mockResolvedValueOnce({
      code: 0,
      stderr: "",
      stdout: "uid=1000\nuser=alice\nbinary=no\nsudo_all=no\nsudo_helper=no\nupdate_key_host=no\n",
    })
    const fail = await installLuxHostFromSavedSettings("root-secret")
    expect(fail.ok).toBe(false)
    expect(fail.error).not.toContain("root-secret")
    expect(fail.error).not.toContain("user-pass")
  })

  it("persists a newly generated update key immediately after root install even if non-root verify fails", async () => {
    settingsMock.mockReturnValue(baseSettings({ proxmoxSshUser: "alice", proxmoxSshPassword: "user-pass" }))
    getKeyMock.mockReturnValue("")
    pveSsh
      .mockResolvedValueOnce("") // root install succeeds and writes /etc/lux-host.update-key
      .mockResolvedValueOnce("1000") // non-root verify fails
    accountSsh.mockResolvedValueOnce({
      code: 0,
      stderr: "",
      stdout: `uid=1000\nuser=alice\nbinary=yes\nsudo_all=no\nsudo_helper=no\nupdate_key_host=yes\n`,
    })

    const res = await installLuxHostFromSavedSettings("root-secret")
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/did not return uid 0/)
    expect(setKeyMock).toHaveBeenCalledTimes(1)
    expect(setKeyMock.mock.calls[0][0]).toMatch(/^[0-9a-f]{64}$/)
    expect(resetSyncMock).toHaveBeenCalledTimes(1)
    expect(invalidatePluginMock).toHaveBeenCalledTimes(1)

    vi.clearAllMocks()
    settingsMock.mockReturnValue(baseSettings({ proxmoxSshUser: "alice", proxmoxSshPassword: "user-pass" }))
    getKeyMock.mockReturnValue("")
    pveSsh
      .mockResolvedValueOnce("") // root install succeeds
      .mockRejectedValueOnce(new Error("verify SSH timed out")) // non-root verify throws
    accountSsh.mockResolvedValueOnce({
      code: 0,
      stderr: "",
      stdout: `uid=1000\nuser=alice\nbinary=yes\nsudo_all=no\nsudo_helper=no\nupdate_key_host=yes\n`,
    })

    const thrown = await installLuxHostFromSavedSettings("root-secret")
    expect(thrown.ok).toBe(false)
    expect(thrown.error).toContain("verify SSH timed out")
    expect(setKeyMock).toHaveBeenCalledTimes(1)
    expect(setKeyMock.mock.calls[0][0]).toMatch(/^[0-9a-f]{64}$/)
  })

  it("returns sshOk=false status when SSH connection fails instead of throwing", async () => {
    accountSsh.mockRejectedValueOnce(new Error("ECONNREFUSED"))
    const status = await getLuxHostStatus()
    expect(status.sshConfigured).toBe(true)
    expect(status.sshOk).toBe(false)
    expect(status.problem).toContain("ECONNREFUSED")
  })
})
