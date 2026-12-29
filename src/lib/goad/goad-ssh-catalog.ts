/** Reads GOAD workspaces, labs, extensions, and inventories from the Ludus host. */
import type { GoadInstance, GoadCatalog } from "@/lib/core/types"
import {
  isSafeGoadName,
  type GoadInventoryGroup,
  type GoadInventoryHost,
  type GoadJoinHint,
  type GoadPlannedVm,
  type GoadPlay,
  type GoadRawDomain,
  type GoadRawHost,
} from "@/lib/goad/goad-domain-map"
import { getSettings } from "@/lib/settings/settings-store"
import { TtlCache } from "@/lib/core/server-cache"
import { resolveGoadPath } from "@/lib/core/runtime-paths"
import { INSTANCE_ID_PATTERN } from "@/lib/goad/goad-pending-network-fs"
import {
  DISCOVER_PY,
  LIST_INSTANCES_PY,
  LIST_INVENTORIES_PY,
  READ_DOMAIN_CATALOG_PY,
  READ_DOMAIN_SOURCES_PY,
} from "@/lib/goad/goad-ssh-scripts"
import {
  pickFirstNonEmpty,
  sshExec,
  sshExecAccountOrUser,
  SSH_READ_TIMEOUT_MS,
  type SSHCreds,
} from "@/lib/goad/goad-ssh-transport"

/** Every call here only reads host files, so none may hold a request for long. */
const READ_OPTS = { timeoutMs: SSH_READ_TIMEOUT_MS }

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

// ── Per-instance Ludus range tracking ────────────────────────────────────────
//
// Each GOAD instance should have its own dedicated Ludus range so that
// destroying it only removes that instance's VMs — not the operator's
// other ranges.
//
// The range ID is stored in <goadPath>/workspace/<instanceId>/.goad_range_id
// as a plain string. GOAD is invoked with LUDUS_RANGE_ID=<rangeId> so it
// targets the correct range for all Ludus API calls.

/** Write the dedicated Ludus rangeID for a GOAD instance workspace as its owner. */
export async function writeGoadRangeId(
  instanceId: string,
  rangeId: string,
  exec: (command: string) => Promise<{ stdout: string; stderr: string; code: number }>,
): Promise<void> {
  const goadPath = resolveGoadPath()
  const safeId = instanceId.replace(/[^a-zA-Z0-9_-]/g, "")
  const dir = `${goadPath}/workspace/${safeId}`
  const filePath = `${dir}/.goad_range_id`
  const safeRangeId = rangeId.replace(/'/g, "")
  const { code, stderr } = await exec(
    `mkdir -p '${dir}' && printf '%s' '${safeRangeId}' > '${filePath}'`,
  )
  if (code !== 0) {
    throw new Error(stderr.trim() || `Failed to write .goad_range_id (exit ${code})`)
  }
  invalidateGoadInstanceCache()
}

/** Read the dedicated Ludus rangeID for a GOAD instance. Returns null if not set. */
export async function readGoadRangeId(
  instanceId: string,
  creds?: SSHCreds,
  exec?: (command: string) => Promise<{ stdout: string; stderr: string; code: number }>,
): Promise<string | null> {
  try {
    const goadPath = resolveGoadPath()
    const safeId = instanceId.replace(/[^a-zA-Z0-9_-]/g, "")
    const filePath = `${goadPath}/workspace/${safeId}/.goad_range_id`
    const run = exec ?? ((command: string) => sshExecAccountOrUser(command, creds, READ_OPTS))
    const { stdout, code } = await run(`cat '${filePath}' 2>/dev/null`)
    if (code !== 0 || !stdout.trim()) return null
    return stdout.trim()
  } catch {
    return null
  }
}

/**
 * Read all GOAD workspace instances over a SINGLE SSH connection.
 *
 * Previous approach opened one SSH connection per instance.json which caused
 * sshd rate-limits / connection-count exhaustion → random "no instances" errors.
 *
 * Now a small Python script is base64-encoded, piped to Python on the remote
 * host (just like discoverGoadCatalog), and returns all instances + ownership
 * data in one round-trip.
 */
/**
 * Result of listing GOAD workspaces.
 *
 * A transport or remote-command failure is distinct from an empty workspace
 * list. Callers that need to tell "no instances" apart from "could not list"
 * must use this result instead of the array-shaped wrapper below.
 */
export type GoadInstanceListResult =
  | { ok: true; instances: GoadInstance[] }
  | { ok: false; error: string }

/**
 * GOAD workspace listings are a single SSH+Python round trip but every page,
 * access check, and deploy-link poll used to pay it. Cache a successful listing
 * for a few seconds; failures are not cached so a retry can recover.
 *
 * Keyed by host/port/SSH user and goadPath. The listing itself is host-wide;
 * per-user visibility is applied by `fetchGoadInstancesForRequest`.
 */
const GOAD_INSTANCE_LIST_TTL_MS = 7000
const goadInstanceListCache = new TtlCache<GoadInstanceListResult>(GOAD_INSTANCE_LIST_TTL_MS, 32)

function goadInstanceListCacheKey(creds?: SSHCreds): string {
  const settings = getSettings()
  const host = pickFirstNonEmpty(
    settings.sshHost,
    process.env.LUDUS_SSH_HOST,
    process.env.GOAD_SSH_HOST,
  )
  const user = creds?.username || settings.proxmoxSshUser || "root"
  return `${host}:${settings.sshPort || 22}:${user}:${resolveGoadPath()}`
}

/** Drop the cached listing after a GOAD workspace mutation. */
export function invalidateGoadInstanceCache(): void {
  goadInstanceListCache.invalidate()
}

export async function listGoadInstancesResult(creds?: SSHCreds): Promise<GoadInstanceListResult> {
  return goadInstanceListCache.resolve(
    goadInstanceListCacheKey(creds),
    () => listGoadInstancesUncached(creds),
    { cacheable: (result) => result.ok },
  )
}

async function listGoadInstancesUncached(creds?: SSHCreds): Promise<GoadInstanceListResult> {
  try {
    const goadPath = resolveGoadPath();
    const encoded = Buffer.from(LIST_INSTANCES_PY).toString("base64");
    const cmd = `echo '${encoded}' | base64 -d | python3 - ${shellQuote(goadPath)}`;

    const { stdout, code } = await sshExecAccountOrUser(cmd, creds, READ_OPTS);

    if (code !== 0) {
      return {
        ok: false,
        error: `GOAD workspace listing failed (exit ${code}): ${stdout.trim().slice(0, 200) || "no output"}`,
      };
    }

    if (!stdout.trim()) {
      return { ok: false, error: "GOAD workspace listing returned no output" };
    }

    let parsed: Array<Record<string, unknown>>;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      console.error("listGoadInstances: failed to parse Python output:", stdout.slice(0, 200));
      return { ok: false, error: "GOAD workspace listing returned invalid JSON" };
    }

    if (!Array.isArray(parsed)) {
      return { ok: false, error: "GOAD workspace listing returned an unexpected payload" };
    }

    const instances: GoadInstance[] = []
    for (const data of parsed) {
      const instanceId = (data.id as string) || (data.__dir__ as string) || ""
      if (!instanceId) continue
      // ludusRangeId: prefer our .goad_range_id file (explicit tracking),
      // fall back to range_id/ludus_range_id that GOAD itself may write to instance.json.
      const ludusRangeId =
        (data.__goad_range_id__ as string) ||
        (data.range_id         as string) ||
        (data.ludus_range_id   as string) ||
        ""

      instances.push({
        instanceId,
        lab:          ((data.lab         as string) || "") as import("@/lib/core/types").GoadLabType,
        provider:     (data.provider    as string) || "",
        provisioner:  (data.provisioner as string) || "",
        ipRange:      (data.ip_range    as string) || "",
        status:       ((data.status      as string) || "CREATED") as import("@/lib/core/types").GoadInstanceStatus,
        isDefault:    Boolean(data.is_default),
        extensions:   ((data.extensions as string[]) || []) as import("@/lib/core/types").GoadExtension[],
        ownerUserId:  (data.__owner__   as string) || "",
        ludusRangeId: ludusRangeId || undefined,
      })
    }

    instances.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
    return { ok: true, instances };
  } catch (err) {
    console.error("Error listing GOAD instances:", err);
    return { ok: false, error: `GOAD workspace listing failed: ${(err as Error).message}` };
  }
}

/**
 * Array-shaped wrapper kept for callers whose behavior on failure is "treat as
 * no instances". New callers that need to surface a failure should use
 * `listGoadInstancesResult`.
 */
export async function listGoadInstances(creds?: SSHCreds): Promise<GoadInstance[]> {
  const result = await listGoadInstancesResult(creds);
  return result.ok ? result.instances : [];
}

// ── Catalog discovery ─────────────────────────────────────────────────────────

// The catalog (lab/extension definitions) is shared across all users and read-only,
// so we cache it globally. The cache key includes goadPath to handle path changes.
interface CacheEntry { data: GoadCatalog; expiry: number; goadPath: string }
let catalogCache: CacheEntry | null = null
const CATALOG_TTL_MS = 5 * 60 * 1000 // 5 minutes

export async function discoverGoadCatalog(creds?: SSHCreds): Promise<GoadCatalog> {
  const goadPath = resolveGoadPath();

  if (catalogCache && Date.now() < catalogCache.expiry && catalogCache.goadPath === goadPath) {
    return catalogCache.data;
  }

  const encoded = Buffer.from(DISCOVER_PY).toString("base64");
  const cmd = `echo '${encoded}' | base64 -d | python3 - ${shellQuote(goadPath)}`;

  const { stdout, code } = await sshExecAccountOrUser(cmd, creds, READ_OPTS);
  if (code !== 0 || !stdout.trim()) {
    return { configured: true, goadPath, labs: [], extensions: [] };
  }

  try {
    const parsed = JSON.parse(stdout.trim());
    const catalog: GoadCatalog = {
      configured: true,
      goadPath,
      labs: parsed.labs || [],
      extensions: parsed.extensions || [],
      capabilities: {
        provisionOnlyExtensions: parsed.capabilities?.provisionOnlyExtensions === true,
      },
    };
    catalogCache = { data: catalog, expiry: Date.now() + CATALOG_TTL_MS, goadPath };
    return catalog;
  } catch {
    return { configured: true, goadPath, labs: [], extensions: [] };
  }
}

/** Invalidate the catalog cache (call after GOAD path setting changes). */
export function invalidateCatalogCache(): void {
  catalogCache = null;
  domainCatalogCache = null;
}

/**
 * Read the lab config.json from the GOAD directory.
 */
export async function getGoadLabConfig(
  labName: string,
  creds?: SSHCreds
): Promise<Record<string, unknown> | null> {
  if (!isSafeGoadName(labName)) return null;
  try {
    const goadPath = resolveGoadPath();
    const configPath = `${goadPath}/ad/${labName}/data/config.json`;
    const { stdout, code } = await sshExecAccountOrUser(`cat ${shellQuote(configPath)} 2>/dev/null`, creds, READ_OPTS);
    if (code !== 0 || !stdout.trim()) return null;
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/** Single inventory file in the workspace (base or extension). */
export interface InstanceInventoryFile {
  name: string
  path: string
  content: string
}

function parseLastJsonObject(stdout: string): {
  hosts?: unknown
  domains?: unknown
  joins?: unknown
  vms?: unknown
  plays?: unknown
  inventory?: unknown
  groups?: unknown
} | null {
  const lines = stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]) as {
        hosts?: unknown
        domains?: unknown
        joins?: unknown
        vms?: unknown
        plays?: unknown
        inventory?: unknown
        groups?: unknown
      }
      if (parsed && typeof parsed === "object") return parsed
    } catch {
      // Banner lines can precede the JSON object.
    }
  }
  return null
}

function asRawHosts(value: unknown): GoadRawHost[] {
  if (!Array.isArray(value)) return []
  const hosts: GoadRawHost[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    const octet = Number(record.ipLastOctet) || 0
    hosts.push({
      key: String(record.key ?? ""),
      hostname: String(record.hostname ?? ""),
      type: String(record.type ?? ""),
      domain: String(record.domain ?? ""),
      ipLastOctet: octet || undefined,
    })
  }
  return hosts
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item ?? "").trim()).filter(Boolean)
}

function asPlays(value: unknown): GoadPlay[] {
  if (!Array.isArray(value)) return []
  const plays: GoadPlay[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    plays.push({
      extension: String(record.extension ?? ""),
      hosts: asStringList(record.hosts),
      roles: asStringList(record.roles),
      memberDomain: String(record.memberDomain ?? ""),
      domain: String(record.domain ?? ""),
      parentDomain: String(record.parentDomain ?? ""),
      domainName: String(record.domainName ?? ""),
    })
  }
  return plays
}

function asInventory(value: unknown): GoadInventoryHost[] {
  if (!Array.isArray(value)) return []
  const rows: GoadInventoryHost[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    rows.push({
      extension: String(record.extension ?? ""),
      host: String(record.host ?? ""),
      octet: Number(record.octet) || 0,
      groups: asStringList(record.groups),
    })
  }
  return rows
}

function asGroups(value: unknown): GoadInventoryGroup[] {
  if (!Array.isArray(value)) return []
  const rows: GoadInventoryGroup[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    rows.push({
      extension: String(record.extension ?? ""),
      name: String(record.name ?? ""),
      hosts: asStringList(record.hosts),
      children: asStringList(record.children),
    })
  }
  return rows
}

function asJoins(value: unknown): GoadJoinHint[] {
  if (!Array.isArray(value)) return []
  const joins: GoadJoinHint[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    joins.push({
      hosts: String(record.hosts ?? ""),
      memberDomain: String(record.memberDomain ?? ""),
      role: String(record.role ?? ""),
    })
  }
  return joins
}

function asPlannedVms(value: unknown): GoadPlannedVm[] {
  if (!Array.isArray(value)) return []
  const vms: GoadPlannedVm[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    vms.push({
      extension: String(record.extension ?? ""),
      vmName: String(record.vmName ?? ""),
      hostname: String(record.hostname ?? ""),
      template: String(record.template ?? ""),
      vlan: Number(record.vlan) || 0,
      ipLastOctet: Number(record.ipLastOctet) || 0,
      ramGb: Number(record.ramGb) || 0,
      cpus: Number(record.cpus) || 0,
    })
  }
  return vms
}

function asRawDomains(value: unknown): GoadRawDomain[] {
  if (!Array.isArray(value)) return []
  const domains: GoadRawDomain[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    domains.push({
      fqdn: String(record.fqdn ?? ""),
      dc: String(record.dc ?? ""),
      trust: String(record.trust ?? ""),
    })
  }
  return domains
}

/**
 * Read domain membership from a GOAD lab and its extensions.
 * Returns host keys, hostnames, types, and domain names only. Passwords stay on the host.
 */
export async function readGoadDomainSources(
  labName: string,
  extensions: readonly string[],
  creds?: SSHCreds,
): Promise<{
  hosts: GoadRawHost[]
  domains: GoadRawDomain[]
  joins: GoadJoinHint[]
  vms: GoadPlannedVm[]
  plays: GoadPlay[]
  inventory: GoadInventoryHost[]
  groups: GoadInventoryGroup[]
}> {
  const empty = {
    hosts: [] as GoadRawHost[],
    domains: [] as GoadRawDomain[],
    joins: [] as GoadJoinHint[],
    vms: [] as GoadPlannedVm[],
    plays: [] as GoadPlay[],
    inventory: [] as GoadInventoryHost[],
    groups: [] as GoadInventoryGroup[],
  }
  if (!isSafeGoadName(labName) || extensions.some((name) => !isSafeGoadName(name))) return empty
  try {
    const goadPath = resolveGoadPath()
    const encoded = Buffer.from(READ_DOMAIN_SOURCES_PY).toString("base64")
    const extArg = extensions.join(",")
    const cmd = `echo '${encoded}' | base64 -d | python3 - ${shellQuote(goadPath)} '${labName}' '${extArg}'`
    const { stdout, code } = await sshExecAccountOrUser(cmd, creds, READ_OPTS)
    if (code !== 0 || !stdout.trim()) return empty
    const parsed = parseLastJsonObject(stdout)
    if (!parsed) return empty
    return {
      hosts: asRawHosts(parsed.hosts),
      domains: asRawDomains(parsed.domains),
      joins: asJoins(parsed.joins),
      vms: asPlannedVms(parsed.vms),
      plays: asPlays(parsed.plays),
      inventory: asInventory(parsed.inventory),
      groups: asGroups(parsed.groups),
    }
  } catch {
    return empty
  }
}

let domainCatalogCache: {
  data: { labs: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[]; extensions: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[] }
  expiry: number
  goadPath: string
} | null = null

/**
 * Read every GOAD lab and extension domain map. Passwords stay on the host.
 * Used when a range was deployed from a lab but is not linked to an instance.
 */
export async function readGoadDomainCatalog(
  creds?: SSHCreds,
): Promise<{
  labs: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[]
  extensions: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[]
}> {
  const empty = { labs: [], extensions: [] }
  try {
    const goadPath = resolveGoadPath()
    if (domainCatalogCache && domainCatalogCache.goadPath === goadPath && domainCatalogCache.expiry > Date.now()) {
      return domainCatalogCache.data
    }
    const encoded = Buffer.from(READ_DOMAIN_CATALOG_PY).toString("base64")
    const cmd = `echo '${encoded}' | base64 -d | python3 - ${shellQuote(goadPath)}`
    const { stdout, code } = await sshExecAccountOrUser(cmd, creds, READ_OPTS)
    if (code !== 0 || !stdout.trim()) return empty
    const parsed = parseLastJsonObject(stdout) as { labs?: unknown; extensions?: unknown } | null
    if (!parsed) return empty
    const asGroups = (value: unknown) => {
      if (!Array.isArray(value)) return []
      const groups: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[] = []
      for (const row of value) {
        if (!row || typeof row !== "object") continue
        const record = row as Record<string, unknown>
        const name = String(record.name ?? "")
        if (!isSafeGoadName(name)) continue
        groups.push({ name, hosts: asRawHosts(record.hosts), domains: asRawDomains(record.domains) })
      }
      return groups
    }
    const data = { labs: asGroups(parsed.labs), extensions: asGroups(parsed.extensions) }
    domainCatalogCache = { data, expiry: Date.now() + 5 * 60 * 1000, goadPath }
    return data
  } catch {
    return empty
  }
}

/**
 * Return all compiled inventory files for a GOAD instance (base + extension inventories).
 * Path on server: <goadPath>/workspace/<instanceId>/inventory, .../adfs_inventory, etc.
 */
export async function getInstanceInventories(
  instanceId: string,
  creds?: SSHCreds
): Promise<InstanceInventoryFile[]> {
  // One path segment. "../other" would read another user's workspace.
  if (!INSTANCE_ID_PATTERN.test(instanceId)) return [];
  try {
    const goadPath = resolveGoadPath();
    const encoded = Buffer.from(LIST_INVENTORIES_PY).toString("base64");
    const cmd = `echo '${encoded}' | base64 -d | python3 - ${shellQuote(goadPath)} ${shellQuote(instanceId)}`;
    const { stdout, code } = await sshExecAccountOrUser(cmd, creds, READ_OPTS);
    if (code !== 0 || !stdout.trim()) return [];
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Change the OS-level owner of a GOAD instance workspace directory.
 * Runs `chown -R <targetUser>:<targetUser> <workspace>/<instanceId>` as root.
 * Used when re-assigning a GOAD instance from one Ludus user to another.
 */
export async function chownGoadInstance(
  instanceId: string,
  targetUser: string,
  _creds?: SSHCreds,
): Promise<void> {
  const goadPath = resolveGoadPath();
  const { code, stderr } = await sshExec(["chown-goad", targetUser, goadPath, instanceId])
  if (code !== 0) {
    throw new Error(`chown failed (exit ${code}): ${stderr.trim() || "unknown error"}`)
  }
  invalidateGoadInstanceCache()
}
