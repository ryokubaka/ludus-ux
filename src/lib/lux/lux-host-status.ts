/**
 * Live `lux-host` status probe, sync, and saved-settings install for
 * Settings → Host Tools.
 */
import "server-only"
import { randomBytes } from "node:crypto"
import { sshExecAccount } from "@/lib/goad/goad-ssh"
import { invalidatePluginStatus } from "@/lib/hotclone/plugin-service"
import {
  LUX_HOST_VERIFY_CMD,
  buildLuxHostBinaryAndKeyInstallShell,
  buildLuxHostInstallShell,
  bundledLuxHostSha256,
  bundledLuxHostVersion,
  explainLuxHostInstallFailure,
  loadLuxHostInstallPayload,
  loadLuxHostScriptText,
  luxHostBinaryAndKeyInstallStdin,
  luxHostInstallStdin,
  luxHostSudoUsernameError,
  redactSecret,
} from "@/lib/lux/lux-host-install"
import { ensureLuxHostCurrent, resetLuxHostSyncState } from "@/lib/lux/lux-host-sync"
import type { LuxHostActionResponse, LuxHostStatus } from "@/lib/lux/lux-host-types"
import { getLuxHostUpdateKey, getSettings, setLuxHostUpdateKey } from "@/lib/settings/settings-store"
import { sshExec as proxmoxSshExec } from "@/lib/ssh/proxmox-ssh"
import { LUX_HOST_SUDO_BIN, effectivePrivilegedSshUser } from "@/lib/ssh/root-ssh-preflight"

export interface LuxHostProbe {
  uid: number | null
  remoteUser: string | null
  binaryPresent: boolean
  sudoAll: boolean
  sudoHelper: boolean
  updateKeyOnHost: boolean
  hostVersion: number | null
  hostRevision: string | null
}

/** Single-SSH-call probe for Settings → Host Tools. Works for root and non-root accounts. */
export function buildLuxHostStatusProbeCommand(): string {
  return [
    "printf 'uid=%s\\n' \"$(id -u)\"",
    "printf 'user=%s\\n' \"$(id -un)\"",
    `if [ -x ${LUX_HOST_SUDO_BIN} ] && [ ! -L ${LUX_HOST_SUDO_BIN} ]; then echo binary=yes; else echo binary=no; fi`,
    "if sudo -n true >/dev/null 2>&1; then echo sudo_all=yes; else echo sudo_all=no; fi",
    `if sudo -n ${LUX_HOST_SUDO_BIN} true >/dev/null 2>&1; then echo sudo_helper=yes; else echo sudo_helper=no; fi`,
    "if [ -f /etc/lux-host.update-key ] && [ ! -L /etc/lux-host.update-key ]; then echo update_key_host=yes; else echo update_key_host=no; fi",
    `if [ "$(id -u)" -eq 0 ] && [ -x ${LUX_HOST_SUDO_BIN} ] && [ ! -L ${LUX_HOST_SUDO_BIN} ]; then`,
    `  v=$(${LUX_HOST_SUDO_BIN} version 2>/dev/null || true)`,
    `  r=$(${LUX_HOST_SUDO_BIN} revision 2>/dev/null || sha256sum ${LUX_HOST_SUDO_BIN} 2>/dev/null | awk '{print $1}')`,
    "  printf 'host_version=%s\\nhost_revision=%s\\n' \"$v\" \"$r\"",
    `elif sudo -n ${LUX_HOST_SUDO_BIN} true >/dev/null 2>&1; then`,
    `  v=$(sudo -n ${LUX_HOST_SUDO_BIN} version 2>/dev/null || true)`,
    `  r=$(sudo -n ${LUX_HOST_SUDO_BIN} revision 2>/dev/null || sha256sum ${LUX_HOST_SUDO_BIN} 2>/dev/null | awk '{print $1}')`,
    "  printf 'host_version=%s\\nhost_revision=%s\\n' \"$v\" \"$r\"",
    `elif [ -r ${LUX_HOST_SUDO_BIN} ] && [ ! -L ${LUX_HOST_SUDO_BIN} ]; then`,
    `  r=$(sha256sum ${LUX_HOST_SUDO_BIN} 2>/dev/null | awk '{print $1}')`,
    "  printf 'host_revision=%s\\n' \"$r\"",
    "fi",
  ].join("\n")
}

export function parseLuxHostStatusProbe(output: string): LuxHostProbe {
  const uidMatch = /^uid=(\d+)$/m.exec(output)
  const userMatch = /^user=(.+)$/m.exec(output)
  const verMatch = /^host_version=(\d+)$/m.exec(output)
  const revMatch = /^host_revision=([0-9a-f]{64})$/m.exec(output)
  return {
    uid: uidMatch ? Number.parseInt(uidMatch[1], 10) : null,
    remoteUser: userMatch?.[1]?.trim() || null,
    binaryPresent: /^binary=yes$/m.test(output),
    sudoAll: /^sudo_all=yes$/m.test(output),
    sudoHelper: /^sudo_helper=yes$/m.test(output),
    updateKeyOnHost: /^update_key_host=yes$/m.test(output),
    hostVersion: verMatch ? Number.parseInt(verMatch[1], 10) : null,
    hostRevision: revMatch ? revMatch[1] : null,
  }
}

export function deriveLuxHostStatus(input: {
  sshConfigured: boolean
  sshOk: boolean
  sshError?: string | null
  sshHost: string
  sshPort: number
  sshUser: string
  probe: LuxHostProbe | null
  bundledVersion: number | null
  bundledRevision: string
  updateKeyStored: boolean
  checkedAt?: number
}): LuxHostStatus {
  const checkedAt = input.checkedAt ?? Date.now()
  const isRoot = input.probe?.uid != null ? input.probe.uid === 0 : input.sshUser === "root"

  if (!input.sshConfigured) {
    return {
      sshConfigured: false,
      sshOk: false,
      sshHost: input.sshHost,
      sshPort: input.sshPort,
      sshUser: input.sshUser,
      isRoot,
      binaryPresent: false,
      sudoAll: false,
      sudoHelper: false,
      installed: false,
      hostVersion: null,
      bundledVersion: input.bundledVersion,
      hostRevision: null,
      bundledRevision: input.bundledRevision,
      current: false,
      updateKeyOnHost: false,
      updateKeyStored: input.updateKeyStored,
      updateKeyReady: false,
      canSync: false,
      problem: "SSH host is not configured. Configure host SSH in Settings → Auth.",
      checkedAt,
    }
  }

  if (!input.sshOk || !input.probe) {
    return {
      sshConfigured: true,
      sshOk: false,
      sshHost: input.sshHost,
      sshPort: input.sshPort,
      sshUser: input.sshUser,
      isRoot,
      binaryPresent: false,
      sudoAll: false,
      sudoHelper: false,
      installed: false,
      hostVersion: null,
      bundledVersion: input.bundledVersion,
      hostRevision: null,
      bundledRevision: input.bundledRevision,
      current: false,
      updateKeyOnHost: false,
      updateKeyStored: input.updateKeyStored,
      updateKeyReady: false,
      canSync: false,
      problem: input.sshError?.trim() || "Could not connect to the Ludus host over SSH.",
      checkedAt,
    }
  }

  const { probe } = input
  const installed = isRoot ? probe.binaryPresent : probe.binaryPresent && probe.sudoHelper
  const current = installed && probe.hostRevision === input.bundledRevision
  const updateKeyReady = probe.updateKeyOnHost && input.updateKeyStored
  const canSync =
    isRoot ||
    probe.sudoAll ||
    (probe.sudoHelper && (probe.hostVersion ?? 0) >= 4 && updateKeyReady)

  let problem: string | null = null
  if (!probe.binaryPresent) {
    problem = isRoot
      ? "lux-host is not installed on the Ludus host. Run Install to install it."
      : `lux-host is not installed on the Ludus host. Run Install to write ${LUX_HOST_SUDO_BIN} and the sudoers rule for ${input.sshUser}.`
  } else if (!isRoot && !probe.sudoHelper) {
    problem = `${input.sshUser} cannot run sudo -n ${LUX_HOST_SUDO_BIN}. Run Install here or in Settings → Auth.`
  } else if (!current) {
    problem = canSync
      ? "lux-host on the Ludus host does not match this LUX build. Run Sync to update it."
      : "lux-host on the Ludus host does not match this LUX build and cannot self-update automatically. Run Reinstall to update it."
  }

  return {
    sshConfigured: true,
    sshOk: true,
    sshHost: input.sshHost,
    sshPort: input.sshPort,
    sshUser: input.sshUser,
    isRoot,
    binaryPresent: probe.binaryPresent,
    sudoAll: probe.sudoAll,
    sudoHelper: probe.sudoHelper,
    installed,
    hostVersion: probe.hostVersion,
    bundledVersion: input.bundledVersion,
    hostRevision: probe.hostRevision,
    bundledRevision: input.bundledRevision,
    current,
    updateKeyOnHost: probe.updateKeyOnHost,
    updateKeyStored: input.updateKeyStored,
    updateKeyReady,
    canSync,
    problem,
    checkedAt,
  }
}

export async function getLuxHostStatus(): Promise<LuxHostStatus> {
  const settings = getSettings()
  const sshHost = settings.sshHost.trim()
  const sshPort = settings.sshPort || 22
  const sshUser = effectivePrivilegedSshUser(settings.proxmoxSshUser)
  const bundledRevision = bundledLuxHostSha256()
  const bundledVersion = bundledLuxHostVersion()
  const updateKeyStored = Boolean(getLuxHostUpdateKey())

  if (!sshHost) {
    return deriveLuxHostStatus({
      sshConfigured: false,
      sshOk: false,
      sshHost,
      sshPort,
      sshUser,
      probe: null,
      bundledVersion,
      bundledRevision,
      updateKeyStored,
    })
  }

  try {
    const out = await sshExecAccount(buildLuxHostStatusProbeCommand())
    if (out.code !== 0 && !out.stdout.includes("uid=")) {
      return deriveLuxHostStatus({
        sshConfigured: true,
        sshOk: false,
        sshError: out.stderr.trim() || `Host SSH probe exited with status ${out.code}.`,
        sshHost,
        sshPort,
        sshUser,
        probe: null,
        bundledVersion,
        bundledRevision,
        updateKeyStored,
      })
    }
    const probe = parseLuxHostStatusProbe(out.stdout)
    return deriveLuxHostStatus({
      sshConfigured: true,
      sshOk: true,
      sshHost,
      sshPort,
      sshUser,
      probe,
      bundledVersion,
      bundledRevision,
      updateKeyStored,
    })
  } catch (err) {
    return deriveLuxHostStatus({
      sshConfigured: true,
      sshOk: false,
      sshError: err instanceof Error ? err.message : "Could not connect to the Ludus host over SSH.",
      sshHost,
      sshPort,
      sshUser,
      probe: null,
      bundledVersion,
      bundledRevision,
      updateKeyStored,
    })
  }
}

/**
 * Sync or install `lux-host` (and `/etc/lux-host.update-key` when privileged)
 * using the saved host SSH account, without prompting for a root password.
 */
export async function syncLuxHostFromSavedSettings(): Promise<LuxHostActionResponse> {
  const before = await getLuxHostStatus()
  if (!before.sshOk) {
    return {
      ok: false,
      status: before,
      error: before.problem || "Could not connect to the Ludus host over SSH.",
    }
  }

  const updateKey = getLuxHostUpdateKey() || randomBytes(32).toString("hex")
  const script = loadLuxHostScriptText()
  const helperB64 = Buffer.from(script).toString("base64")

  try {
    if (before.isRoot) {
      const res = await sshExecAccount(buildLuxHostBinaryAndKeyInstallShell("root"), {
        stdin: luxHostBinaryAndKeyInstallStdin(helperB64, updateKey),
      })
      if (res.code !== 0) {
        const detail = redactSecret(res.stderr.trim() || "lux-host install failed.", updateKey)
        return { ok: false, status: await getLuxHostStatus(), error: detail }
      }
      setLuxHostUpdateKey(updateKey)
      resetLuxHostSyncState()
      invalidatePluginStatus()
      const after = await getLuxHostStatus()
      return {
        ok: after.current && after.updateKeyReady,
        status: after,
        message: "lux-host and its update key are installed and current on the Ludus host.",
        ...(after.current && after.updateKeyReady ? {} : { error: after.problem || "lux-host verification did not complete." }),
      }
    }

    if (before.sudoAll) {
      if (before.sudoHelper) {
        const res = await sshExecAccount(buildLuxHostBinaryAndKeyInstallShell("sudo-n"), {
          stdin: luxHostBinaryAndKeyInstallStdin(helperB64, updateKey),
        })
        if (res.code !== 0) {
          const detail = redactSecret(res.stderr.trim() || "lux-host install failed.", updateKey)
          return { ok: false, status: await getLuxHostStatus(), error: detail }
        }
      } else {
        const userError = luxHostSudoUsernameError(before.sshUser)
        if (userError) return { ok: false, status: before, error: userError }
        const payload = loadLuxHostInstallPayload(before.sshUser)
        const res = await sshExecAccount(buildLuxHostInstallShell("sudo-n"), {
          stdin: luxHostInstallStdin(payload.helperB64, payload.sudoersB64, updateKey),
        })
        if (res.code !== 0) {
          const detail = redactSecret(res.stderr.trim() || "lux-host install failed.", updateKey)
          return { ok: false, status: await getLuxHostStatus(), error: detail }
        }
      }
      setLuxHostUpdateKey(updateKey)
      resetLuxHostSyncState()
      invalidatePluginStatus()
      const after = await getLuxHostStatus()
      return {
        ok: after.current && after.updateKeyReady,
        status: after,
        message: "lux-host and its update key are installed and current on the Ludus host.",
        ...(after.current && after.updateKeyReady ? {} : { error: after.problem || "lux-host verification did not complete." }),
      }
    }

    if (before.sudoHelper && (before.hostVersion ?? 0) >= 4 && before.updateKeyReady) {
      const sync = await ensureLuxHostCurrent({ force: true })
      if (!sync.ok) {
        return { ok: false, status: await getLuxHostStatus(), error: sync.detail }
      }
      invalidatePluginStatus()
      const after = await getLuxHostStatus()
      return {
        ok: after.current,
        status: after,
        message: sync.updated ? "lux-host updated on the Ludus host." : "lux-host is already current.",
        ...(after.current ? {} : { error: after.problem || "lux-host checksum still differs from this build." }),
      }
    }

    return {
      ok: false,
      status: before,
      error:
        "Automatic sync requires root SSH, passwordless sudo, or an existing lux-host update key. Use Install / Reinstall with the root password or paste the root shell command.",
    }
  } catch (err) {
    const raw = err instanceof Error ? err.message : "lux-host sync failed."
    return {
      ok: false,
      status: await getLuxHostStatus(),
      error: redactSecret(raw, updateKey),
    }
  }
}

/**
 * Install or reinstall `lux-host` (binary + update key, plus sudoers rule for
 * non-root accounts) using saved Settings SSH host/port/user.
 */
export async function installLuxHostFromSavedSettings(rootPasswordInput?: string): Promise<LuxHostActionResponse> {
  const settings = getSettings()
  const host = settings.sshHost.trim()
  const port = settings.sshPort || 22
  const user = effectivePrivilegedSshUser(settings.proxmoxSshUser)
  const rootPassword = (rootPasswordInput || "").trim()

  if (!host) {
    return {
      ok: false,
      status: await getLuxHostStatus(),
      error: "SSH host is empty. Configure host SSH in Settings → Auth.",
    }
  }

  // Root accounts do not need a sudoers rule. Prefer saved root SSH credentials;
  // fall back to a supplied root password only if explicitly provided.
  if (user === "root" && !rootPassword) {
    return syncLuxHostFromSavedSettings()
  }

  if (user !== "root") {
    const userError = luxHostSudoUsernameError(user)
    if (userError) {
      return { ok: false, status: await getLuxHostStatus(), error: userError }
    }
    if (!rootPassword) {
      return {
        ok: false,
        status: await getLuxHostStatus(),
        error: "The Ludus host root password is required to install lux-host.",
      }
    }
  }

  const savedPassword = (settings.proxmoxSshPassword || "").trim()
  for (const secret of [savedPassword, rootPassword]) {
    if (secret.includes("\n") || secret.includes("\r")) {
      return {
        ok: false,
        status: await getLuxHostStatus(),
        error: "Passwords cannot contain a newline.",
      }
    }
  }

  const updateKey = getLuxHostUpdateKey() || randomBytes(32).toString("hex")
  const runAsRoot = (command: string, stdin?: string) =>
    proxmoxSshExec(host, port, "root", rootPassword, command, { elevate: false, stdin })

  try {
    if (user === "root") {
      const helperB64 = Buffer.from(loadLuxHostScriptText()).toString("base64")
      await runAsRoot(
        buildLuxHostBinaryAndKeyInstallShell("root"),
        luxHostBinaryAndKeyInstallStdin(helperB64, updateKey),
      )
      setLuxHostUpdateKey(updateKey)
      resetLuxHostSyncState()
      invalidatePluginStatus()
    } else {
      const payload = loadLuxHostInstallPayload(user)
      await runAsRoot(
        buildLuxHostInstallShell("root"),
        luxHostInstallStdin(payload.helperB64, payload.sudoersB64, updateKey),
      )
      // Root install wrote /etc/lux-host.update-key on the host. Persist it now
      // so a subsequent non-root verify failure does not discard a valid key.
      setLuxHostUpdateKey(updateKey)
      resetLuxHostSyncState()
      invalidatePluginStatus()
      const verify = (
        await proxmoxSshExec(host, port, user, savedPassword, LUX_HOST_VERIFY_CMD, { elevate: false })
      ).trim()
      if (verify !== "0") {
        return {
          ok: false,
          status: await getLuxHostStatus(),
          error: "The helper was written, but sudo -n /usr/local/sbin/lux-host did not return uid 0.",
        }
      }
    }

    const after = await getLuxHostStatus()
    return {
      ok: true,
      status: after,
      message:
        user === "root"
          ? "lux-host and its update key are installed on the Ludus host."
          : `${user} can run sudo -n /usr/local/sbin/lux-host. Other sudo commands still need a password.`,
    }
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Install failed"
    const explained =
      (user !== "root" ? explainLuxHostInstallFailure(raw, user) : null) ??
      (rootPassword && /authentication methods failed|all configured authentication/i.test(raw)
        ? "Could not SSH as root with that password. Paste the root shell command from this dialog into a root shell on the Ludus host."
        : null)
    const message =
      explained ?? redactSecret(redactSecret(redactSecret(raw, savedPassword), rootPassword), updateKey)
    return {
      ok: false,
      status: await getLuxHostStatus(),
      error: message,
    }
  }
}
