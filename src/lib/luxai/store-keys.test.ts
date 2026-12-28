import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { getLuxaiSettings, loadLuxaiProfiles, saveLuxaiSettings, type LuxaiSettingsPatch } from "@/lib/luxai/store"
import { encryptSettingsValueAtRest } from "@/lib/settings/settings-value-at-rest"

const OLD = "old-secret-old-secret-old-secret-1"
const NEW = "new-secret-new-secret-new-secret-2"
let dir = ""

const save = (patch: LuxaiSettingsPatch) => saveLuxaiSettings(getLuxaiSettings(), patch)
const keys = () => Object.fromEntries(Object.entries(loadLuxaiProfiles()).map(([id, p]) => [id, p.apiKey]))

beforeEach(() => {
  resetDbForTests()
  dir = mkdtempSync(path.join(tmpdir(), "luxai-keys-"))
  vi.stubEnv("DATA_DIR", dir)
  vi.stubEnv("APP_SECRET", OLD)
})

afterEach(() => {
  resetDbForTests()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it("keeps provider keys it cannot read, unless that key is replaced or cleared", () => {
  save({ provider: "openai", egress: "cloud", baseUrl: "https://a.example", model: "a", apiKey: "openai-key" })
  save({ provider: "cursor", model: "c", apiKey: "cursor-key" })
  save({ provider: "anthropic", egress: "cloud", baseUrl: "https://b.example", model: "b", apiKey: "anthropic-key" })

  vi.stubEnv("APP_SECRET", NEW)
  expect(keys()).toEqual({ openai: "", anthropic: "", cursor: "" })
  save({ enabled: false })
  vi.stubEnv("APP_SECRET", OLD)
  expect(keys()).toEqual({ openai: "openai-key", anthropic: "anthropic-key", cursor: "cursor-key" })
  expect(getLuxaiSettings().apiKey).toBe("anthropic-key")

  vi.stubEnv("APP_SECRET", NEW)
  save({ provider: "cursor", clearKey: true })
  // A key must never follow its provider to another address.
  save({ provider: "openai", baseUrl: "https://other.example" })
  save({ provider: "anthropic", apiKey: "new-key" })
  expect(keys().anthropic).toBe("new-key")
  vi.stubEnv("APP_SECRET", OLD)
  expect(keys()).toMatchObject({ openai: "", cursor: "" })
})

it("keeps an unreadable key saved before each provider had its own", () => {
  save({ model: "x" })
  const db = getDb()
  db.prepare("DELETE FROM luxai_settings WHERE key LIKE 'profile.%' OR key LIKE 'apiKey.%'").run()
  db.prepare("UPDATE luxai_settings SET value = ? WHERE key = 'apiKey'").run(encryptSettingsValueAtRest("legacy-key", OLD))
  vi.stubEnv("APP_SECRET", NEW)
  save({ enabled: false })
  vi.stubEnv("APP_SECRET", OLD)
  expect(keys().openai).toBe("legacy-key")
})
