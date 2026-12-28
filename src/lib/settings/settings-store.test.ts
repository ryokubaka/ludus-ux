import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { getSettings, sshPasswordForUser, updateSettings } from "@/lib/settings/settings-store"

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

describe("test runs", () => {
  it("never open the data directory of this checkout", () => {
    vi.unstubAllEnvs()
    expect(path.resolve(process.env.DATA_DIR!).startsWith(path.join(process.cwd(), "data"))).toBe(false)
    expect(process.env.DATA_DIR).toContain("lux-test-data-")
  })
})
