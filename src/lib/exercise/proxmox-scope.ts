import "server-only"

import { getDb } from "@/lib/core/db"
import type { ExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { listProxmoxVms, proxmoxTokenAuth, proxmoxTokenId, readProxmoxPermissions } from "@/lib/proxmox/proxmox-auth"
import { proxmoxGetNodeForVmid, proxmoxLogin, type ProxmoxAuth } from "@/lib/proxmox/proxmox-http"

/**
 * With an API token, LUX touches only VMs in the Proxmox pool of an exercise range. Ludus names
 * that pool after the range ID. `onlyPool` replaces that list for discovery before a Control
 * Zone is attached.
 */

export function exerciseProxmoxAuth(creds: ExerciseProxmoxCredentials): Promise<ProxmoxAuth> {
  if (creds.apiToken) return Promise.resolve(proxmoxTokenAuth(creds.apiToken))
  return proxmoxLogin(creds.host, creds.user, creds.password)
}

function exercisePools(): Set<string> {
  const rows = getDb()
    .prepare("SELECT range_id AS id FROM exercise_slots UNION SELECT control_range_id FROM exercises WHERE control_range_id IS NOT NULL")
    .all() as Array<{ id: string }>
  return new Set(rows.map((r) => r.id.toLowerCase()))
}

/** Finds the node of a VM after confirming the VM sits in an exercise range's pool. */
export function exerciseProxmoxNodeResolver(host: string, onlyPool?: string) {
  return async (auth: ProxmoxAuth, vmid: number): Promise<string> => {
    const vm = (await listProxmoxVms(host, auth)).find((v) => v.vmid === vmid)
    if (!vm) throw new Error(`VM ${vmid} is not visible to the exercise Proxmox token. Grant the token access to its range pool.`)
    const pools = onlyPool ? new Set([onlyPool.trim().toLowerCase()]) : exercisePools()
    if (!vm.pool || !pools.has(vm.pool.toLowerCase())) {
      throw new Error(`VM ${vmid} is outside the exercise ranges, so LUX will not use the exercise Proxmox token on it.`)
    }
    return vm.node
  }
}

export function exerciseProxmoxNode(creds: ExerciseProxmoxCredentials, auth: ProxmoxAuth, vmid: string): Promise<string> {
  return creds.resolveNode ? creds.resolveNode(auth, Number(vmid)) : proxmoxGetNodeForVmid(creds.host, auth, vmid)
}

export interface ProxmoxScopeReport {
  mode: "token" | "password"
  identity: string
  ok: boolean
  problems: string[]
  warnings: string[]
  pools: string[]
}

const EXCESS = ["Permissions.Modify", "Sys.Modify", "User.Modify", "Realm.Allocate", "VM.Allocate", "Datastore.Allocate", "SDN.Allocate"]

/** What the exercise Proxmox credential may do, read from Proxmox. */
export async function inspectExerciseProxmoxScope(creds: ExerciseProxmoxCredentials): Promise<ProxmoxScopeReport> {
  if (!creds.apiToken) {
    return {
      mode: "password",
      identity: creds.user,
      ok: true,
      problems: [],
      warnings: ["LUX signs in to Proxmox with a password. A scoped API token (LUX_EXERCISE_PROXMOX_TOKEN) limits what it can reach."],
      pools: [],
    }
  }
  const report: ProxmoxScopeReport = { mode: "token", identity: proxmoxTokenId(creds.apiToken), ok: true, problems: [], warnings: [], pools: [] }
  let perms: Record<string, Record<string, number>>
  try {
    perms = (await readProxmoxPermissions(creds.host, proxmoxTokenAuth(creds.apiToken))) ?? {}
  } catch (err) {
    return { ...report, ok: false, problems: [err instanceof Error ? err.message : String(err)] }
  }
  const paths = Object.entries(perms).filter(([, p]) => p && Object.keys(p).length > 0)
  const all = new Set(paths.flatMap(([, p]) => Object.keys(p)))
  report.pools = paths.flatMap(([path]) => (path.startsWith("/pool/") ? [path.slice(6)] : []))
  if (all.size === 0) {
    report.problems.push("The token has no permissions. With privilege separation on, grant the role to both the user and the token.")
  } else {
    const need: Array<[string, string[]]> = [
      ["see VMs", ["VM.Audit"]],
      ["open consoles", ["VM.Console"]],
      ["power VMs", ["VM.PowerMgmt"]],
      ["run checks", ["VM.GuestAgent.Unrestricted", "VM.Monitor"]],
    ]
    for (const [what, any] of need) {
      if (!any.some((p) => all.has(p))) report.problems.push(`The token cannot ${what}. Add ${any[0]} to its role.`)
    }
  }
  const excess = EXCESS.filter((p) => all.has(p))
  if (excess.length > 0) report.warnings.push(`The token has more rights than exercises need: ${excess.join(", ")}.`)
  if (paths.some(([path, p]) => (path === "/" || path === "/vms") && p["VM.Console"])) {
    report.warnings.push("The token reaches every VM on the host. Granting it per range pool is narrower. LUX still uses it only on exercise ranges.")
  }
  report.ok = report.problems.length === 0
  return report
}
