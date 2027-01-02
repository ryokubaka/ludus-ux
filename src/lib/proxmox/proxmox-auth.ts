import { ludusFetch } from "@/lib/ludus/ludus-fetch"

/** Proxmox API authentication: a login ticket or an API token. Safe to bundle into the WebSocket server. */

export interface ProxmoxAuth {
  /** PVEAuthCookie value (must be sent as Cookie header on subsequent calls) */
  cookie: string
  /** CSRFPreventionToken header value */
  csrf: string
  /** `user@realm!tokenid=secret`. Replaces the cookie and CSRF token. */
  apiToken?: string
}

const TOKEN_RE = /^[^\s@!=:/]+@[A-Za-z0-9._-]+![A-Za-z][A-Za-z0-9._-]*=[A-Za-z0-9-]{8,}$/

/** Accepts `user@realm!id=secret`, with or without the `PVEAPIToken=` prefix. */
export function parseProxmoxApiToken(raw: string): string | null {
  const token = raw.trim().replace(/^PVEAPIToken=/, "")
  return TOKEN_RE.test(token) ? token : null
}

export function proxmoxTokenId(token: string): string {
  return token.slice(0, token.indexOf("="))
}

export function proxmoxTokenAuth(token: string): ProxmoxAuth {
  return { cookie: "", csrf: "", apiToken: token }
}

export function proxmoxAuthHeaders(auth: ProxmoxAuth): Record<string, string> {
  if (auth.apiToken) return { Authorization: `PVEAPIToken=${auth.apiToken}` }
  return { Cookie: `PVEAuthCookie=${auth.cookie}`, CSRFPreventionToken: auth.csrf }
}

export interface ProxmoxVmResource {
  vmid: number
  node: string
  name: string
  pool: string | null
}

async function getJson<T>(host: string, auth: ProxmoxAuth, path: string): Promise<T> {
  const res = await ludusFetch(`https://${host}:8006/api2/json${path}`, {
    headers: proxmoxAuthHeaders(auth),
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status === 401) throw new Error("Proxmox rejected the API token. Check that it exists and has not expired.")
  if (!res.ok) throw new Error(`Proxmox answered HTTP ${res.status} for ${path.split("?")[0]}.`)
  return ((await res.json()) as { data: T }).data
}

export async function listProxmoxVms(host: string, auth: ProxmoxAuth): Promise<ProxmoxVmResource[]> {
  const rows = await getJson<Array<{ vmid?: number | string; node?: string; name?: string; pool?: string; type?: string }>>(
    host,
    auth,
    "/cluster/resources?type=vm",
  )
  return (rows ?? [])
    .filter((r) => r.node && (!r.type || r.type === "qemu"))
    .map((r) => ({ vmid: Number(r.vmid), node: r.node!, name: r.name ?? "", pool: r.pool ?? null }))
}

/** Privileges by ACL path. */
export function readProxmoxPermissions(host: string, auth: ProxmoxAuth): Promise<Record<string, Record<string, number>>> {
  return getJson(host, auth, "/access/permissions")
}
