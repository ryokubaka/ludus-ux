/**
 * Pure validation and manifest helpers for the Red Infrastructure workflow
 * (Adaptix BeaconHTTP listeners, Hollownet-backed redirectors, and Reflectra
 * payload artifacts). Shared by server routes and unit tests.
 */

export const RED_INFRA_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
export const RED_INFRA_URI_RE = /^\/[a-zA-Z0-9.=-]+(?:\/[a-zA-Z0-9.=-]+)*$/
export const RED_INFRA_LISTENER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/
export const RED_INFRA_ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
export const RED_INFRA_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
export const RED_INFRA_REDIRECT_URL_RE = /^https?:\/\/[^\s"'<>{};]+$/

/** The only ports `training-range` admits from VLAN 50 to VLAN 99 (`ports: "8080:8099"`). */
export const RED_INFRA_LISTENER_PORT_MIN = 8080
export const RED_INFRA_LISTENER_PORT_MAX = 8099
export const RED_INFRA_DEFAULT_LISTENER_PORT = 8080
export const RED_INFRA_MAX_ALLOWED_PATHS = 16

export const DEFAULT_BEACON_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
]

export interface PayloadArtifactFile {
  name: string
  size: number
  sha256: string
}

export interface PayloadArtifactManifest {
  id: string
  slotId: string
  createdAt: number
  listenerName: string
  domain: string | null
  adaptixFileName: string | null
  source: PayloadArtifactFile | null
  files: PayloadArtifactFile[]
  reflectra: { durationMs: number } | null
}

export type ValidationResult<T> = ({ ok: true } & T) | { ok: false; error: string }

export function isValidArtifactId(value: unknown): value is string {
  return typeof value === "string" && RED_INFRA_ARTIFACT_ID_RE.test(value) && !value.includes("..")
}

export function isValidArtifactFileName(value: unknown): value is string {
  return typeof value === "string" && RED_INFRA_FILE_NAME_RE.test(value) && !value.includes("..")
}

export function isValidListenerName(value: unknown): value is string {
  return typeof value === "string" && RED_INFRA_LISTENER_NAME_RE.test(value)
}

export function slotArtifactDirName(slotId: string): string {
  const safe = slotId.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.+/g, "_").slice(0, 80)
  return safe && safe !== "." && safe !== ".." ? safe : "slot"
}

/** Flat, collision-free download name on the redirector for one artifact file. */
export function publishNameForArtifact(artifactId: string, fileName: string): string {
  return `${artifactId}-${fileName}`
}

export function normalizeDomainInput(raw: unknown): string {
  let value = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
  value = value.split("/")[0] ?? ""
  value = value.split(":")[0] ?? ""
  return value.replace(/\.+$/, "")
}

export function validateDomainInput(raw: unknown): ValidationResult<{ domain: string }> {
  const domain = normalizeDomainInput(raw)
  if (!domain) return { ok: false, error: "Enter a redirector domain name." }
  if (!RED_INFRA_DOMAIN_RE.test(domain) || domain.length > 253) {
    return {
      ok: false,
      error: "Domain must be a public-style hostname with a dot, for example cdn-updates.example (no scheme or path).",
    }
  }
  return { ok: true, domain }
}

export function parseAllowedPathsInput(raw: unknown): ValidationResult<{ paths: string[] }> {
  const rawItems = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,;]+/)
      : []
  const paths: string[] = []
  for (const item of rawItems) {
    if (typeof item !== "string") continue
    let path = item.trim()
    if (!path) continue
    if (!path.startsWith("/")) path = `/${path}`
    if (!RED_INFRA_URI_RE.test(path)) {
      return {
        ok: false,
        error: `Allowed path "${path}" is invalid. Use URI segments like /api/v1/status (no query strings or trailing slash).`,
      }
    }
    if (path === "/_dl" || path.startsWith("/_dl/")) {
      return { ok: false, error: "Allowed paths cannot use /_dl/ because that prefix is reserved for payload downloads." }
    }
    if (path === "/favicon.ico") {
      return { ok: false, error: "Allowed paths cannot use /favicon.ico; the redirector reserves it for its decoy page." }
    }
    if (!paths.includes(path)) paths.push(path)
  }
  if (paths.length === 0) {
    return { ok: false, error: "At least one allowed beacon path is required (for example /api/v1/status)." }
  }
  if (paths.length > RED_INFRA_MAX_ALLOWED_PATHS) {
    return { ok: false, error: `Use at most ${RED_INFRA_MAX_ALLOWED_PATHS} allowed beacon paths per listener.` }
  }
  return { ok: true, paths }
}

export function validateListenerPort(raw: unknown): ValidationResult<{ port: number }> {
  const port =
    raw === undefined || raw === null || raw === "" ? RED_INFRA_DEFAULT_LISTENER_PORT : Number(raw)
  const inRange = port >= RED_INFRA_LISTENER_PORT_MIN && port <= RED_INFRA_LISTENER_PORT_MAX
  if (!Number.isInteger(port) || !inRange) {
    return {
      ok: false,
      error: `Listener port must be between ${RED_INFRA_LISTENER_PORT_MIN} and ${RED_INFRA_LISTENER_PORT_MAX} (the blueprint firewall only admits redirector-to-Adaptix traffic on those ports).`,
    }
  }
  return { ok: true, port }
}

export function validateRedirectUrl(raw: unknown): ValidationResult<{ url: string }> {
  const url = typeof raw === "string" ? raw.trim() : ""
  if (!url || !RED_INFRA_REDIRECT_URL_RE.test(url) || url.length > 500) {
    return { ok: false, error: "Redirect mode requires an http:// or https:// redirect URL." }
  }
  return { ok: true, url }
}

export function validateSleepSeconds(raw: unknown): ValidationResult<{ seconds: number }> {
  const seconds = raw === undefined || raw === null || raw === "" ? 3 : Number(raw)
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
    return { ok: false, error: "Sleep must be a whole number of seconds from 1 to 3600." }
  }
  return { ok: true, seconds }
}

export function validateJitter(raw: unknown): ValidationResult<{ jitter: number }> {
  const jitter = raw === undefined || raw === null || raw === "" ? 10 : Number(raw)
  if (!Number.isInteger(jitter) || jitter < 0 || jitter > 80) {
    return { ok: false, error: "Jitter must be a whole number from 0 to 80 percent." }
  }
  return { ok: true, jitter }
}

export interface BeaconHttpListenerConfigInput {
  domain: string
  listenerPort?: number | string
  allowedPaths: string[] | string
  encryptKey: string
  userAgents?: string[] | string
}

const BEACON_PAGE_ERROR =
  "<!doctype html><html><head><title>404 Not Found</title></head><body><h1>Not Found</h1><p>The requested resource was not found on this server.</p></body></html>"
const BEACON_PAGE_PAYLOAD =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Update Service</title></head><body><div id=\"status\"><<<PAYLOAD_DATA>>></div></body></html>"

export function buildBeaconHttpListenerConfig(
  input: BeaconHttpListenerConfigInput,
): ValidationResult<{ config: Record<string, unknown> }> {
  const domain = validateDomainInput(input.domain)
  if (!domain.ok) return domain
  const port = validateListenerPort(input.listenerPort)
  if (!port.ok) return port
  const paths = parseAllowedPathsInput(input.allowedPaths)
  if (!paths.ok) return paths
  if (!/^[0-9a-f]{32}$/.test(input.encryptKey)) {
    return { ok: false, error: "Listener encrypt key must be 32 lowercase hex characters." }
  }
  const rawAgents = Array.isArray(input.userAgents)
    ? input.userAgents
    : typeof input.userAgents === "string"
      ? input.userAgents.split(/\r?\n/)
      : []
  const userAgents = rawAgents
    .map((ua) => (typeof ua === "string" ? ua.trim() : ""))
    .filter(Boolean)
    .slice(0, 8)

  return {
    ok: true,
    config: {
      host_bind: "0.0.0.0",
      port_bind: port.port,
      callback_addresses: [`${domain.domain}:443`],
      encrypt_key: input.encryptKey,
      ssl: true,
      http_method: "POST",
      uri: paths.paths,
      hb_header: "X-Beacon-Id",
      user_agent: userAgents.length > 0 ? userAgents : DEFAULT_BEACON_USER_AGENTS,
      host_header: [domain.domain],
      request_headers: "",
      response_headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
      "x-forwarded-for": true,
      "page-error": BEACON_PAGE_ERROR,
      "page-payload": BEACON_PAGE_PAYLOAD,
      server_headers: "",
      protocol: "http",
    },
  }
}

export interface AgentGenerateConfigInput {
  sleepSeconds?: number | string
  jitter?: number | string
  userAgent?: string
}

export function buildAdaptixAgentGenerateConfig(
  input: AgentGenerateConfigInput,
): ValidationResult<{ config: Record<string, unknown> }> {
  const sleep = validateSleepSeconds(input.sleepSeconds)
  if (!sleep.ok) return sleep
  const jitter = validateJitter(input.jitter)
  if (!jitter.ok) return jitter
  const userAgent = typeof input.userAgent === "string" ? input.userAgent.trim().slice(0, 512) : ""
  return {
    ok: true,
    config: {
      os: "windows",
      arch: "x64",
      format: "DLL",
      sleep: `${sleep.seconds}s`,
      jitter: jitter.jitter,
      svcname: "beacon",
      is_killdate: false,
      kill_date: "",
      kill_time: "",
      is_workingtime: false,
      start_time: "",
      end_time: "",
      iat_hiding: false,
      is_sideloading: false,
      sideloading_content: "",
      dns_resolvers: "",
      doh_resolvers: "",
      dns_mode: "",
      user_agent: userAgent,
      use_proxy: false,
      proxy_type: "",
      proxy_host: "",
      proxy_port: 0,
      proxy_username: "",
      proxy_password: "",
      rotation_mode: "random",
    },
  }
}

function normalizeArtifactFile(raw: unknown): PayloadArtifactFile | null {
  if (!raw || typeof raw !== "object") return null
  const row = raw as Record<string, unknown>
  if (!isValidArtifactFileName(row.name)) return null
  const size = Number(row.size)
  if (!Number.isInteger(size) || size < 0) return null
  const sha256 = typeof row.sha256 === "string" ? row.sha256.trim().toLowerCase() : ""
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null
  return { name: row.name, size, sha256 }
}

/**
 * Validate a manifest read from kali01 so malformed/tampered JSON cannot steer
 * downloads or deliveries outside the slot artifact directory.
 */
export function normalizeArtifactManifest(
  raw: unknown,
  expected: { slotId: string; artifactId?: string },
): PayloadArtifactManifest | null {
  if (!raw || typeof raw !== "object") return null
  const row = raw as Record<string, unknown>
  const id = typeof row.id === "string" ? row.id : ""
  if (!isValidArtifactId(id)) return null
  if (expected.artifactId && id !== expected.artifactId) return null
  const slotId = typeof row.slotId === "string" ? row.slotId : ""
  if (!slotId || slotId !== expected.slotId) return null
  const createdAt = Number(row.createdAt)
  const listenerName = typeof row.listenerName === "string" ? row.listenerName : ""
  const filesRaw = Array.isArray(row.files) ? row.files : []
  const files: PayloadArtifactFile[] = []
  for (const item of filesRaw) {
    const file = normalizeArtifactFile(item)
    if (!file) continue
    if (files.some((existing) => existing.name === file.name)) continue
    files.push(file)
  }
  if (files.length === 0) return null
  const source = row.source === null || row.source === undefined ? null : normalizeArtifactFile(row.source)
  const domainRaw = typeof row.domain === "string" ? normalizeDomainInput(row.domain) : ""
  const domain = domainRaw && RED_INFRA_DOMAIN_RE.test(domainRaw) ? domainRaw : null
  const reflectraRaw =
    row.reflectra && typeof row.reflectra === "object" ? (row.reflectra as Record<string, unknown>) : null
  const duration = reflectraRaw ? Number(reflectraRaw.durationMs) : NaN
  return {
    id,
    slotId,
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
    listenerName,
    domain,
    adaptixFileName: typeof row.adaptixFileName === "string" ? row.adaptixFileName : null,
    source,
    files,
    reflectra: Number.isFinite(duration) ? { durationMs: Math.max(0, Math.round(duration)) } : null,
  }
}
