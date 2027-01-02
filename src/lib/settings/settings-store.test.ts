import Database from "better-sqlite3"
import { onInvalidation } from "@/lib/core/process-invalidation"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { buildConnectConfig } from "@/lib/goad/goad-ssh-transport"
import { savedRootApiKeyOverridesEnv } from "@/lib/users/resolve-root-api-key"
import { getSettings, sshPasswordForUser, updateSettings } from "@/lib/settings/settings-store"

vi.mock("@/lib/ssh/root-ssh-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh/root-ssh-auth")>()),
  readPrivateKey: () => null,
}))

const OLD = "old-secret-old-secret-old-secret-1"
const NEW = "new-secret-new-secret-new-secret-2"
let dir = ""

const stored = (key: string) =>
  (getDb().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value

beforeEach(() => {
  resetDbForTests()
  dir = mkdtempSync(path.join(os.tmpdir(), "lux-settings-"))
  vi.stubEnv("DATA_DIR", dir)
  vi.stubEnv("APP_SECRET", OLD)
  vi.stubEnv("LUDUS_ROOT_API_KEY", "")
  vi.stubEnv("LUX_LUDUS_BLUEPRINT_OPERATOR_API_KEY", "")
  vi.stubEnv("GOAD_SSH_USER", "")
  vi.stubEnv("GOAD_SSH_PASSWORD", "")
  vi.stubEnv("PROXMOX_SSH_USER", "root")
  vi.stubEnv("PROXMOX_SSH_PASSWORD", "env-password")
})

afterEach(() => {
  resetDbForTests()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe("saved secrets", () => {
  it("survive a run with another APP_SECRET", () => {
    const secrets = { proxmoxSshPassword: "saved-password", rootApiKey: "ROOT.key", blueprintOperatorApiKey: "admin.key" }
    updateSettings({ proxmoxSshUser: "ludusadmin", ...secrets })
    const before = stored("proxmoxSshPassword")

    vi.stubEnv("APP_SECRET", NEW)
    // The .env password is root's, so it is not tried on ludusadmin.
    expect(getSettings()).toMatchObject({ proxmoxSshUser: "ludusadmin", proxmoxSshPassword: "", rootApiKey: "", blueprintOperatorApiKey: "" })
    updateSettings({ goadPath: "/opt/other" })
    expect(stored("proxmoxSshPassword")).toBe(before)

    vi.stubEnv("APP_SECRET", OLD)
    expect(getSettings()).toMatchObject(secrets)
  })

  it("can be entered again under the new APP_SECRET", () => {
    updateSettings({ proxmoxSshUser: "ludusadmin", proxmoxSshPassword: "saved-password" })
    vi.stubEnv("APP_SECRET", NEW)
    updateSettings({ proxmoxSshPassword: "again" })
    expect(getSettings().proxmoxSshPassword).toBe("again")
  })

  it("does not let a blank saved password hide the .env one for the same account", () => {
    updateSettings({ proxmoxSshUser: "root", proxmoxSshPassword: "" })
    expect(getSettings().proxmoxSshPassword).toBe("env-password")
    updateSettings({ proxmoxSshUser: "ludusadmin" })
    expect(getSettings().proxmoxSshPassword).toBe("")
  })

  it("never tries the .env password on another account", () => {
    updateSettings({ proxmoxSshUser: "ludusadmin" })
    expect(getSettings()).toMatchObject({ proxmoxSshUser: "ludusadmin", proxmoxSshPassword: "" })
    expect(sshPasswordForUser("root")).toBe("env-password")
    expect(sshPasswordForUser("bob")).toBe("")
    // A blank account means root to everything that opens SSH.
    vi.stubEnv("PROXMOX_SSH_USER", "ludusadmin")
    for (const blank of ["", "  "]) {
      updateSettings({ proxmoxSshUser: blank })
      expect(getSettings().proxmoxSshPassword).toBe("")
      expect(sshPasswordForUser(blank)).toBe("")
    }
    updateSettings({ proxmoxSshPassword: "typed" })
    expect(getSettings().proxmoxSshPassword).toBe("typed")
  })

  it("encrypts an older plaintext value in place", () => {
    getDb().prepare("INSERT INTO settings (key, value, updated_at) VALUES ('proxmoxSshPassword', 'plain', 1)").run()
    expect(getSettings().proxmoxSshPassword).toBe("plain")
    expect(stored("proxmoxSshPassword")).toMatch(/^enc:v2:/)
  })
})

describe("a value saved in Settings wins over .env", () => {
  it("for the ROOT API key, and .env fills in when none is saved", () => {
    vi.stubEnv("LUDUS_ROOT_API_KEY", '"ROOT.env"\r')
    expect(getSettings().rootApiKey).toBe("ROOT.env")
    expect(savedRootApiKeyOverridesEnv(getSettings().rootApiKey)).toBe(false)

    updateSettings({ rootApiKey: "ROOT.saved" })
    expect(getSettings().rootApiKey).toBe("ROOT.saved")
    expect(savedRootApiKeyOverridesEnv(getSettings().rootApiKey)).toBe(true)

    updateSettings({ rootApiKey: "ROOT.env" })
    expect(savedRootApiKeyOverridesEnv(getSettings().rootApiKey)).toBe(false)
    updateSettings({ rootApiKey: "  " })
    expect(getSettings().rootApiKey).toBe("ROOT.env")
  })

  it("for the ROOT API key that this APP_SECRET cannot read, .env is used", () => {
    vi.stubEnv("LUDUS_ROOT_API_KEY", "ROOT.env")
    updateSettings({ rootApiKey: "ROOT.saved" })
    vi.stubEnv("APP_SECRET", NEW)
    expect(getSettings().rootApiKey).toBe("ROOT.env")
  })

  it("for the account GOAD and Hot Clone commands sign in with", () => {
    vi.stubEnv("GOAD_SSH_USER", "legacy")
    vi.stubEnv("GOAD_SSH_PASSWORD", "legacy-password")
    expect(buildConnectConfig()).toMatchObject({ username: "legacy", password: "legacy-password" })
    // Other host commands never used the legacy account.
    expect(getSettings()).toMatchObject({ proxmoxSshUser: "root", proxmoxSshPassword: "env-password" })

    updateSettings({ goadPath: "/opt/other" })
    expect(buildConnectConfig().username).toBe("legacy")

    updateSettings({ proxmoxSshUser: "ludusadmin", proxmoxSshPassword: "saved-password" })
    expect(buildConnectConfig()).toMatchObject({ username: "ludusadmin", password: "saved-password" })
  })

  it("never pairs a saved password with the legacy account, or its password with a saved account", () => {
    vi.stubEnv("GOAD_SSH_USER", "legacy")
    vi.stubEnv("GOAD_SSH_PASSWORD", "legacy-password")
    updateSettings({ proxmoxSshPassword: "saved-password" })
    expect(buildConnectConfig()).toMatchObject({ username: "root", password: "saved-password" })
    updateSettings({ proxmoxSshUser: "ludusadmin", proxmoxSshPassword: "" })
    expect(buildConnectConfig().username).toBe("ludusadmin")
    expect(buildConnectConfig().password).toBeUndefined()
  })

  it("never sends the PROXMOX_SSH_PASSWORD for a different GOAD_SSH_USER", () => {
    vi.stubEnv("GOAD_SSH_USER", "ludusadmin")
    expect(buildConnectConfig().username).toBe("ludusadmin")
    expect(buildConnectConfig().password).toBeUndefined()

    vi.stubEnv("GOAD_SSH_USER", "root")
    expect(buildConnectConfig()).toMatchObject({ username: "root", password: "env-password" })
  })
})

describe("test runs", () => {
  it("never open the data directory of this checkout", () => {
    vi.unstubAllEnvs()
    expect(path.resolve(process.env.DATA_DIR!).startsWith(path.join(process.cwd(), "data"))).toBe(false)
    expect(process.env.DATA_DIR).toContain("lux-test-data-")
  })
})

describe("settings cache", () => {
  it("reads the table once while nothing changes", () => {
    updateSettings({ goadPath: "/opt/a" })
    const spy = vi.spyOn(getDb(), "prepare")
    for (let i = 0; i < 100; i++) expect(getSettings().goadPath).toBe("/opt/a")
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("sees writes from this connection and from another process", () => {
    updateSettings({ goadPath: "/opt/a" })
    getDb().prepare("UPDATE settings SET value = '/opt/b' WHERE key = 'goadPath'").run()
    expect(getSettings().goadPath).toBe("/opt/b")
    const other = new Database(path.join(dir, "ludus-ux.db"))
    other.prepare("UPDATE settings SET value = '/opt/c' WHERE key = 'goadPath'").run()
    other.close()
    expect(getSettings().goadPath).toBe("/opt/c")
  })

  it("returns an independent copy", () => {
    updateSettings({ goadPath: "/opt/a" })
    getSettings().goadPath = "/mutated"
    expect(getSettings().goadPath).toBe("/opt/a")
  })

  it("announces SSH and Ludus endpoint changes", () => {
    const seen: string[] = []
    onInvalidation("ssh-credentials", "test", () => seen.push("ssh"))
    onInvalidation("ludus-write", "test", () => seen.push("ludus"))
    updateSettings({ goadPath: "/opt/a" })
    updateSettings({ proxmoxSshPassword: "rotated" })
    updateSettings({ ludusUrl: "https://other:8080" })
    expect(seen).toEqual(["ssh", "ludus"])
  })
})
