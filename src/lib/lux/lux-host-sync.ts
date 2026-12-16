import { sshExec, sshExecAccount } from "@/lib/goad/goad-ssh"
import {
  buildLuxHostBinaryInstallShell,
  luxHostBinaryInstallStdin,
  bundledLuxHostSha256,
  loadLuxHostScriptText,
  luxHostSelfUpdateStdin,
  selectLuxHostInstallMode,
} from "@/lib/lux/lux-host-install"
import { getLuxHostUpdateKey } from "@/lib/settings/settings-store"

export type LuxHostSyncResult = {
  ok: boolean
  updated: boolean
  detail: string
}

let syncedHash: string | null = null
let nextAttemptAt = 0
let inflightSync: Promise<LuxHostSyncResult> | null = null

/** Clear cached sync state and failure backoff after Settings installs or syncs lux-host. */
export function resetLuxHostSyncState(): void {
  syncedHash = null
  nextAttemptAt = 0
}

function parseProbe(text: string): { uid: number | null; sudoAll: boolean; sudoHelper: boolean } {
  const uid = /^uid=(\d+)$/m.exec(text)
  return {
    uid: uid ? Number(uid[1]) : null,
    sudoAll: /^sudo_all=yes$/m.test(text),
    sudoHelper: /^sudo_helper=yes$/m.test(text),
  }
}

async function readInstalledRevision(): Promise<{ revision: string | null; version: number | null }> {
  let revision: string | null = null
  let version: number | null = null
  try {
    const rev = await sshExec(["revision"])
    if (rev.code === 0 && /^[0-9a-f]{64}$/.test(rev.stdout.trim())) revision = rev.stdout.trim()
  } catch {
    revision = null
  }
  try {
    const ver = await sshExec(["version"])
    if (ver.code === 0) {
      const n = Number.parseInt(ver.stdout.trim(), 10)
      if (Number.isFinite(n)) version = n
    }
  } catch {
    version = null
  }
  return { revision, version }
}

/**
 * Install the bundled lux-host when the copy on the Ludus host is older.
 * Root and passwordless full sudo can write the file directly. A helper that
 * already checks an HMAC on `self-update` (version 4+) replaces itself, so
 * later LUX releases do not need another manual install.
 */
export async function ensureLuxHostCurrent(opts?: { force?: boolean }): Promise<LuxHostSyncResult> {
  if (process.env.NEXT_PHASE === "phase-production-build" || process.env.npm_lifecycle_event === "build") {
    return { ok: false, updated: false, detail: "skipped during build" }
  }
  const want = bundledLuxHostSha256()
  if (!opts?.force && syncedHash === want) return { ok: true, updated: false, detail: "current" }
  if (!opts?.force && Date.now() < nextAttemptAt) {
    return { ok: false, updated: false, detail: "waiting to retry" }
  }
  // Concurrent deploy patches call this at once. Share one sync instead of
  // installing the helper several times.
  if (inflightSync) {
    const result = await inflightSync
    if (!opts?.force) return result
  }
  if (opts?.force) nextAttemptAt = 0
  inflightSync = (async () => {
    try {
      const result = await syncLuxHost(want)
      if (result.ok) syncedHash = want
      else nextAttemptAt = Date.now() + 10 * 60 * 1000
      if (result.updated) console.info(`[lux-host] ${result.detail}`)
      else if (!result.ok) console.warn(`[lux-host] ${result.detail}`)
      return result
    } catch (err) {
      nextAttemptAt = Date.now() + 10 * 60 * 1000
      const detail = err instanceof Error ? err.message : "lux-host sync failed"
      console.warn(`[lux-host] ${detail}`)
      return { ok: false, updated: false, detail }
    } finally {
      inflightSync = null
    }
  })()
  return inflightSync
}

async function syncLuxHost(want: string): Promise<LuxHostSyncResult> {
  const installed = await readInstalledRevision()
  if (installed.revision === want) return { ok: true, updated: false, detail: "current" }

  const probe = await sshExecAccount(
    "printf 'uid=%s\\n' \"$(id -u)\"; if sudo -n true >/dev/null 2>&1; then echo sudo_all=yes; else echo sudo_all=no; fi; if sudo -n /usr/local/sbin/lux-host true >/dev/null 2>&1; then echo sudo_helper=yes; else echo sudo_helper=no; fi",
  )
  if (probe.code !== 0 && !probe.stdout.includes("uid=")) {
    return { ok: false, updated: false, detail: probe.stderr.trim() || "could not probe the Ludus host SSH account" }
  }
  const { uid, sudoAll, sudoHelper } = parseProbe(probe.stdout)
  const mode = selectLuxHostInstallMode({
    uid,
    sudoAll,
    sudoHelper,
    helperSupportsSelfUpdate: (installed.version ?? 0) >= 4,
    helperIsLegacy: false,
    hasUserPassword: false,
  })

  const script = loadLuxHostScriptText()
  const helperB64 = Buffer.from(script).toString("base64")
  if (mode === "root" || mode === "sudo-n") {
    const shell = buildLuxHostBinaryInstallShell(mode)
    const written = await sshExecAccount(shell, { stdin: luxHostBinaryInstallStdin(helperB64) })
    if (written.code !== 0) {
      return { ok: false, updated: false, detail: written.stderr.trim() || "lux-host install failed" }
    }
  } else if (mode === "self-update") {
    const updateKey = getLuxHostUpdateKey()
    if (!updateKey) {
      return {
        ok: false,
        updated: false,
        detail:
          "Install lux-host once from Settings → Host Tools (or Settings → Auth) using the Ludus host root password. Later updates use self-update and do not ask for that password again.",
      }
    }
    const updated = await sshExec(["self-update"], undefined, { stdin: luxHostSelfUpdateStdin(script, updateKey) })
    if (updated.code !== 0) {
      const stderr = updated.stderr.trim()
      const needsInstall = /update key|hmac/i.test(stderr) || !stderr
      return {
        ok: false,
        updated: false,
        detail: needsInstall
          ? "Install lux-host once from Settings → Host Tools (or Settings → Auth) using the Ludus host root password. Later updates use self-update and do not ask for that password again."
          : stderr || "lux-host self-update failed",
      }
    }
  } else {
    return {
      ok: false,
      updated: false,
      detail:
        "lux-host on the Ludus host is older than this LUX build, and the SSH account cannot write /usr/local/sbin/lux-host. Reinstall it once from Settings → Host Tools (or Settings → Auth). After this version is on the host, later updates install themselves.",
    }
  }

  const after = await readInstalledRevision()
  if (after.revision !== want) {
    return { ok: false, updated: false, detail: "lux-host was written but its checksum does not match this LUX build" }
  }
  return { ok: true, updated: true, detail: "updated lux-host on the Ludus host" }
}
