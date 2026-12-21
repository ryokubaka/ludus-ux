/** Browser-safe types for Settings → Host Tools (`lux-host` status & maintenance). */

export interface LuxHostStatus {
  sshConfigured: boolean
  sshOk: boolean
  sshHost: string
  sshPort: number
  sshUser: string
  isRoot: boolean
  binaryPresent: boolean
  sudoAll: boolean
  sudoHelper: boolean
  /** True when `/usr/local/sbin/lux-host` exists and this SSH account can run it. */
  installed: boolean
  hostVersion: number | null
  bundledVersion: number | null
  hostRevision: string | null
  bundledRevision: string
  /** True when `installed` and the host binary matches this LUX build's SHA-256. */
  current: boolean
  /** True when `/etc/lux-host.update-key` exists on the Ludus host. */
  updateKeyOnHost: boolean
  /** True when LUX has a valid `luxHostUpdateKey` stored in SQLite. */
  updateKeyStored: boolean
  /** True when both host file and stored key are present. */
  updateKeyReady: boolean
  /** True when `Sync` can run without prompting for a root password. */
  canSync: boolean
  /** First actionable problem, or null when SSH, helper binary, and revision are ready. */
  problem: string | null
  checkedAt: number
}

export type LuxHostAction = "check" | "sync" | "install"

export interface LuxHostActionRequest {
  action: LuxHostAction
  /** Used once to SSH as root for non-root install/reinstall. Not stored. */
  rootPassword?: string
}

export interface LuxHostActionResponse {
  ok: boolean
  status: LuxHostStatus
  message?: string
  error?: string
}
