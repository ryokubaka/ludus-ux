import "server-only"

import { getSettings } from "@/lib/settings/settings-store"

export interface ExerciseProxmoxCredentials {
  host: string
  user: string
  password: string
}

/**
 * Resolve the server-side Ludus API key used by LUX to broker exercise ranges
 * (list VMs, power VMs, create/deploy/snapshot/reset slots).
 * Cell users never receive this key and never need Ludus rights on exercise ranges.
 */
export function resolveExerciseLudusApiKey(fallbackAdminKey?: string): string {
  const envKey = (process.env.LUX_EXERCISE_API_KEY || "").trim()
  if (envKey) return envKey
  const settings = getSettings()
  // Ludus accepts a `ROOT.` key only for user actions, so it cannot broker ranges.
  const candidates = [settings.blueprintOperatorApiKey, settings.rootApiKey, fallbackAdminKey ?? ""]
  return candidates.map((key) => key.trim()).find((key) => key && !key.startsWith("ROOT.")) ?? ""
}

/**
 * Resolve the server-side Proxmox HTTP API PAM credentials used by LUX to:
 * 1. Broker exercise VM consoles (blue/red interactive, white strictly view-only).
 * 2. Execute out-of-band QEMU guest-agent grading checks on blue VMs.
 * 3. Relay Caldera REST calls over guest-agent when configured.
 */
export function resolveExerciseProxmoxCredentials(): ExerciseProxmoxCredentials {
  const settings = getSettings()
  const host = (process.env.LUX_EXERCISE_PROXMOX_HOST || settings.sshHost || "").trim()
  const user = (process.env.LUX_EXERCISE_PROXMOX_USER || settings.proxmoxSshUser || "root").trim()
  const password = (process.env.LUX_EXERCISE_PROXMOX_PASSWORD || settings.proxmoxSshPassword || "").trim()
  if (!host) {
    throw new Error("Proxmox host is not configured (set LUDUS_SSH_HOST / sshHost in Settings).")
  }
  if (!password) {
    throw new Error(
      "Exercise consoles and grading need a Proxmox password. An SSH key is not enough. Set LUX_EXERCISE_PROXMOX_USER and LUX_EXERCISE_PROXMOX_PASSWORD in .env and restart LUX.",
    )
  }
  return { host, user, password }
}
