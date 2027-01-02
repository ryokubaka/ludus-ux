/**
 * Runtime settings store.
 *
 * Layering (lowest → highest priority):
 *   1. Compiled defaults (constants for missing values)
 *   2. Environment variables (read lazily at runtime, never at build time)
 *   3. User overrides saved via the Settings UI (persisted to SQLite)
 *
 * At rest, `rootApiKey` and `proxmoxSshPassword` are AES-256-GCM encrypted (APP_SECRET).
 *
 * Overrides survive container restarts because they are stored in the
 * volume-mounted SQLite database at $DATA_DIR/ludus-ux.db.
 */

import type BetterSqlite3 from "better-sqlite3"
import { getDb } from "@/lib/core/db"
import { notifyInvalidation } from "@/lib/core/process-invalidation"
import { normalizeLudusApiKeyInput } from "@/lib/users/resolve-root-api-key"
import {
  decryptSettingsValueAtRest,
  encryptSettingsValueAtRest,
  isSettingsValueAtRestEncrypted,
} from "@/lib/settings/settings-value-at-rest"
import { goadPathFromEnv, ludusInstallPathFromEnv, ludushoundPathFromEnv } from "@/lib/settings/install-path-env"

export const ADMIN_TUNNEL_PORT = 18081

/** Keys whose ciphertext does not match the current APP_SECRET. Logged once. */
const undecryptableSettings = new Set<string>()

export interface RuntimeSettings {
  ludusUrl: string
  ludusAdminUrl: string
  sshHost: string
  sshPort: number
  goadPath: string
  /** LudusHound install root on the Ludus host (cloned repo). */
  ludushoundPath: string
  /** Ludus install root on the Ludus host (ranges, user ansible collections). */
  ludusInstallPath: string
  /** Whether the GOAD integration is shown in the UI. Defaults to true. */
  goadEnabled: boolean
  /** Whether the LudusHound integration is shown in the UI. Defaults to true. */
  ludushoundEnabled: boolean
  /** Whether the Cyber Exercises module is shown in the UI. Defaults to false. */
  exerciseEnabled: boolean
  /**
   * Pass Ludus `--verbose-ansible` / API `verbose` on range deploy.
   * Default true. Stock Ludus ≤2.2.3 may ignore this and treat `force` as verbose.
   */
  ludusAnsibleVerbose: boolean
  /**
   * Apply SSH pipelining + a higher Ansible fork count to Ludus and GOAD runs.
   * Env only (ANSIBLE_PIPELINING / ANSIBLE_FORKS); no Ludus or GOAD playbook is
   * edited. Default true. Turn off if a guest's sudoers still requires a TTY.
   */
  ludusAnsibleSpeedups: boolean
  /**
   * Before a deploy, rewrite the range router's AdGuard template so DNS
   * forwards to the Ludus host (192.0.2.254) instead of public resolvers.
   */
  useLudusHostDns: boolean
  /**
   * Write ignore_chocolatey_checksums into Ludus group_vars so every range
   * deploy, including the CLI, skips Chocolatey package checksums.
   */
  ignoreChocolateyChecksums: boolean
  /** ROOT API key — used for admin operations (user create/delete). */
  rootApiKey: string
  /** Ludus admin user API key for global source blueprint install/share (auto-set on first admin source install). */
  blueprintOperatorApiKey: string
  /** Ludus userID of the admin who installed global source blueprints. */
  blueprintOperatorUserId: string
  /** Host SSH user (PROXMOX_SSH_USER) for pvesh and other host writes. Defaults to "root". */
  proxmoxSshUser: string
  /** Password for PROXMOX_SSH_USER. Used for pvesh and other host writes. */
  proxmoxSshPassword: string
  /**
   * Optional path to the PROXMOX_SSH_USER private key inside the container (e.g. /app/ssh/id_rsa).
   * When set, tried before PROXMOX_SSH_KEY_PATH env — survives Next/env oddities and is saved in SQLite.
   */
  proxmoxSshKeyPath: string
}

export type EffectiveSettings = RuntimeSettings & {
  /**
   * Account from the legacy `GOAD_SSH_USER` / `GOAD_SSH_PASSWORD` variables, for
   * GOAD, LudusHound, and Hot Clone host commands. Absent when Settings holds
   * an SSH account: a saved value wins over `.env`.
   */
  legacySsh?: { user: string; password: string }
}

// NOTE: Do NOT read process.env here at module-level; Next.js standalone builds
// may inline those values at build time (before the container env is set).
// `getSettings()` merges lazily-read env via `defaults()` on each call.
//
// Decoded SQLite overrides are reused only while the database is unchanged.
// Next can run multiple workers; a save on one worker must be visible to others
// (an unchecked module cache caused stale ludusUrl / admin URL until restart).

/** Keys whose SQLite `value` column stores `enc:v1:` ciphertext (decrypted only server-side). */
const SETTINGS_SECRET_KEYS: Array<keyof RuntimeSettings> = [
  "proxmoxSshPassword",
  "rootApiKey",
  "blueprintOperatorApiKey",
]

function appSecretForSettingsAtRest(): string {
  return process.env.APP_SECRET || "change-me-in-production-32-chars!!"
}

function defaults(): RuntimeSettings {
  return {
    ludusUrl: process.env.LUDUS_URL || "https://198.51.100.1:8080",
    ludusAdminUrl: process.env.LUDUS_ADMIN_URL || "",
    sshHost: process.env.LUDUS_SSH_HOST || process.env.GOAD_SSH_HOST || "",
    sshPort: parseInt(process.env.LUDUS_SSH_PORT || process.env.GOAD_SSH_PORT || "22", 10),
    goadPath: goadPathFromEnv(),
    ludushoundPath: ludushoundPathFromEnv(),
    ludusInstallPath: ludusInstallPathFromEnv(),
    goadEnabled: process.env.ENABLE_GOAD !== "false",
    ludushoundEnabled: process.env.ENABLE_LUDUSHOUND !== "false",
    exerciseEnabled: process.env.ENABLE_EXERCISE === "true",
    ludusAnsibleVerbose: process.env.LUDUS_ANSIBLE_VERBOSE !== "false",
    ludusAnsibleSpeedups: process.env.LUX_ANSIBLE_SPEEDUPS !== "false",
    useLudusHostDns: process.env.LUX_USE_LUDUS_HOST_DNS === "true",
    ignoreChocolateyChecksums: process.env.LUX_IGNORE_CHOCOLATEY_CHECKSUMS === "true",
    rootApiKey: normalizeLudusApiKeyInput(process.env.LUDUS_ROOT_API_KEY),
    blueprintOperatorApiKey: normalizeLudusApiKeyInput(
      process.env.LUX_LUDUS_BLUEPRINT_OPERATOR_API_KEY,
    ),
    blueprintOperatorUserId: "",
    proxmoxSshUser: process.env.PROXMOX_SSH_USER || "root",
    proxmoxSshPassword: process.env.PROXMOX_SSH_PASSWORD || "",
    proxmoxSshKeyPath: "",
  }
}

// ── DB persistence helpers ────────────────────────────────────────────────────

const SETTINGS_KEYS: Array<keyof RuntimeSettings> = [
  "ludusUrl",
  "ludusAdminUrl",
  "sshHost",
  "sshPort",
  "goadPath",
  "ludushoundPath",
  "ludusInstallPath",
  "goadEnabled",
  "ludushoundEnabled",
  "exerciseEnabled",
  "ludusAnsibleVerbose",
  "ludusAnsibleSpeedups",
  "useLudusHostDns",
  "ignoreChocolateyChecksums",
  "rootApiKey",
  "blueprintOperatorApiKey",
  "blueprintOperatorUserId",
  "proxmoxSshUser",
  "proxmoxSshPassword",
  "proxmoxSshKeyPath",
]

function encodeSettingForDb(key: string, value: unknown): string {
  const text = String(value)
  return SETTINGS_SECRET_KEYS.includes(key as keyof RuntimeSettings)
    ? encryptSettingsValueAtRest(text, appSecretForSettingsAtRest())
    : text
}

/** `value` is null for a secret this APP_SECRET cannot decrypt. The stored row stays as it is. */
function decodeSettingFromDb(key: string, value: string): { value: string | null; needsRewrite: boolean } {
  if (!SETTINGS_SECRET_KEYS.includes(key as keyof RuntimeSettings)) {
    return { value, needsRewrite: false }
  }
  if (!value || !isSettingsValueAtRestEncrypted(value)) {
    return { value, needsRewrite: !!value }
  }
  try {
    return {
      value: decryptSettingsValueAtRest(value, appSecretForSettingsAtRest()),
      needsRewrite: false,
    }
  } catch (err) {
    if (!undecryptableSettings.has(key)) {
      undecryptableSettings.add(key)
      console.error(
        `[settings-store] Could not decrypt ${key}. APP_SECRET does not match this database. The stored value is kept but not used. Restore the old APP_SECRET, or enter the value again in Settings.`,
      )
    }
    return { value: null, needsRewrite: false }
  }
}

type SettingsRow = { key: string; value: string }

interface OverridesCache {
  db: BetterSqlite3.Database
  version: BetterSqlite3.Statement<[], { v: string }>
  select: BetterSqlite3.Statement<[], SettingsRow>
  seen?: string
  secret?: string
  rows?: SettingsRow[]
  overrides?: Partial<RuntimeSettings>
}

let overridesCache: OverridesCache | null = null

function cacheFor(db: BetterSqlite3.Database): OverridesCache {
  if (overridesCache?.db !== db) {
    overridesCache = {
      db,
      // data_version moves on writes from other connections, total_changes on this one's.
      version: db.prepare("SELECT data_version || ':' || total_changes() AS v FROM pragma_data_version"),
      select: db.prepare("SELECT key, value FROM settings"),
    }
  }
  return overridesCache
}

function sameRows(a: SettingsRow[], b: SettingsRow[]): boolean {
  return a.length === b.length && a.every((row, i) => row.key === b[i].key && row.value === b[i].value)
}

function loadOverridesFromDb(): Partial<RuntimeSettings> {
  try {
    const db = getDb()
    const cache = cacheFor(db)
    const secret = appSecretForSettingsAtRest()
    // Read the version before the rows, so a write in between forces another read.
    const seen = cache.version.get()?.v
    const reusable = cache.overrides && cache.rows && cache.secret === secret && !db.inTransaction
    if (reusable && cache.seen === seen) return { ...cache.overrides }

    const rows = cache.select.all()
    if (reusable && sameRows(cache.rows!, rows)) {
      cache.seen = seen
      return { ...cache.overrides }
    }
    const result = decodeOverrides(db, rows)
    if (!db.inTransaction) Object.assign(cache, { seen, secret, rows, overrides: result })
    return { ...result }
  } catch {
    // DB not ready yet or settings table missing — return empty (env vars will be used)
    overridesCache = null
    return {}
  }
}

function decodeOverrides(db: BetterSqlite3.Database, rows: SettingsRow[]): Partial<RuntimeSettings> {
  const result: Partial<RuntimeSettings> = {}
  for (const { key, value } of rows) {
    if (!SETTINGS_KEYS.includes(key as keyof RuntimeSettings)) continue
    const k = key as keyof RuntimeSettings
    const decoded = decodeSettingFromDb(key, value)
    if (decoded.value === null) {
      if (k === "proxmoxSshPassword") result.proxmoxSshPassword = ""
      continue
    }
    // Coerce stored strings back to the right type
    if (k === "goadEnabled" || k === "ludushoundEnabled" || k === "exerciseEnabled" || k === "ludusAnsibleVerbose" || k === "ludusAnsibleSpeedups" || k === "useLudusHostDns" || k === "ignoreChocolateyChecksums") {
      (result as Record<string, unknown>)[k] = decoded.value === "true"
    } else if (k === "sshPort") {
      const n = parseInt(decoded.value, 10)
      if (!isNaN(n)) (result as Record<string, unknown>)[k] = n
    } else {
      (result as Record<string, unknown>)[k] = decoded.value
    }
    if (decoded.needsRewrite) {
      db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ?").run(
        encryptSettingsValueAtRest(decoded.value, appSecretForSettingsAtRest()),
        Date.now(),
        key
      )
    }
  }
  return result
}

function saveOverridesToDb(patch: Partial<RuntimeSettings>): void {
  try {
    const db = getDb()
    const upsert = db.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
    const now = Date.now()
    const saveAll = db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue
        upsert.run(k, encodeSettingForDb(k, v), now)
      }
    })
    saveAll()
  } catch (err) {
    console.error("[settings-store] DB save failed:", err)
  }
}

// Everything that opens host SSH reads a blank account as root.
const sshAccountName = (name: string) => name.trim() || "root"

/** The password in the environment belongs to the account in the environment, and to no other. */
function sshPasswordFor(env: RuntimeSettings, user: string, saved: string | undefined): string {
  if (saved?.trim()) return saved
  return sshAccountName(user) === sshAccountName(env.proxmoxSshUser) ? env.proxmoxSshPassword : ""
}

function legacySshAccount(
  effective: RuntimeSettings,
  saved: Partial<RuntimeSettings>,
): { user: string; password: string } | undefined {
  if ([saved.proxmoxSshUser, saved.proxmoxSshPassword, saved.proxmoxSshKeyPath].some((v) => v?.trim())) return undefined
  const user = (process.env.GOAD_SSH_USER ?? "").trim()
  const password = (process.env.GOAD_SSH_PASSWORD ?? "").trim()
  if (!user && !password) return undefined
  const account = user || effective.proxmoxSshUser
  return { user: account, password: password || sshPasswordFor(effective, account, undefined) }
}

// ── Public API ────────────────────────────────────────────────────────────────

/** The SSH password LUX would use if `user` were saved as the SSH account without a new password. */
export function sshPasswordForUser(user: string): string {
  return sshPasswordFor(defaults(), user, loadOverridesFromDb().proxmoxSshPassword)
}

export function getSettings(): EffectiveSettings {
  const overrides = loadOverridesFromDb()
  // SQLite "" for optional URLs must not override env / boot tunnel — Settings POST
  // sends the full form; blank fields serialize as "" and would wipe LUDUS_* defaults.
  if ((overrides.ludusUrl ?? "").trim() === "") {
    delete overrides.ludusUrl
  }
  if ((overrides.ludusAdminUrl ?? "").trim() === "") {
    delete overrides.ludusAdminUrl
  }
  if ((overrides.rootApiKey ?? "").trim() === "") {
    delete overrides.rootApiKey
  }
  if ((overrides.blueprintOperatorApiKey ?? "").trim() === "") {
    delete overrides.blueprintOperatorApiKey
  }
  const env = defaults()
  const effective: EffectiveSettings = { ...env, ...overrides }
  effective.proxmoxSshPassword = sshPasswordFor(env, effective.proxmoxSshUser, overrides.proxmoxSshPassword)
  effective.legacySsh = legacySshAccount(effective, overrides)
  effective.rootApiKey = normalizeLudusApiKeyInput(overrides.rootApiKey) || env.rootApiKey
  effective.ludusUrl = effective.ludusUrl.trim()
  effective.ludusAdminUrl = effective.ludusAdminUrl.trim()
  const detected = process.env.LUX_AUTO_ADMIN_HOST
  if (!effective.ludusAdminUrl && detected !== undefined) {
    const host = effective.sshHost.replace(/\r/g, "").trim()
    if (host && (detected === "*" || detected === host)) effective.ludusAdminUrl = `https://${host}:8081`
    else if (detected !== "*") effective.ludusAdminUrl = `https://127.0.0.1:${ADMIN_TUNNEL_PORT}`
  }
  return effective
}

function sshIdentity(s: EffectiveSettings): string {
  return JSON.stringify([s.sshHost, s.sshPort, s.proxmoxSshUser, s.proxmoxSshPassword, s.proxmoxSshKeyPath, s.legacySsh])
}

export function updateSettings(patch: Partial<RuntimeSettings>): EffectiveSettings {
  const before = getSettings()
  saveOverridesToDb(patch)
  overridesCache = null
  const after = getSettings()
  if (sshIdentity(before) !== sshIdentity(after)) notifyInvalidation("ssh-credentials")
  if (before.ludusUrl !== after.ludusUrl || before.ludusAdminUrl !== after.ludusAdminUrl) {
    notifyInvalidation("ludus-write", "*")
  }
  return after
}

const LUX_HOST_UPDATE_KEY_SETTING = "luxHostUpdateKey"

/** HMAC key for lux-host self-update. Empty when Settings has not installed the helper. */
export function getLuxHostUpdateKey(): string {
  try {
    const db = getDb()
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(LUX_HOST_UPDATE_KEY_SETTING) as { value: string } | undefined
    const stored = row?.value ?? ""
    if (!stored || !isSettingsValueAtRestEncrypted(stored)) return ""
    const key = decryptSettingsValueAtRest(stored, appSecretForSettingsAtRest()).trim()
    return /^[0-9a-f]{64}$/.test(key) ? key : ""
  } catch {
    return ""
  }
}

export function setLuxHostUpdateKey(key: string): void {
  const trimmed = key.trim()
  if (!/^[0-9a-f]{64}$/.test(trimmed)) {
    throw new Error("lux-host update key is invalid")
  }
  const db = getDb()
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(
    LUX_HOST_UPDATE_KEY_SETTING,
    encryptSettingsValueAtRest(trimmed, appSecretForSettingsAtRest()),
    Date.now(),
  )
}
