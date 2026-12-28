/**
 * Single source for LudusHound CLI argv (wizard + API).
 * Upstream: https://github.com/bagelByt3s/LudusHound
 */

export type LudushoundMode = "full" | "attackpath"

export type LudushoundBloodhoundSource = "external" | "filesmap" | "none"

export interface LudushoundFullNeo4jArgs {
  mode: "full"
  source: "external"
  server: string
  user: string
  pass: string
  aliveComputers: string[]
  output: string
  localRoles?: boolean
}

export interface LudushoundFullFilesMapArgs {
  mode: "full"
  source: "filesmap"
  filesMapJson: string
  aliveComputers: string[]
  output: string
  localRoles?: boolean
}

export interface LudushoundAttackPathArgs {
  mode: "attackpath"
  attackPath: string
  domainController: string
  output: string
  localRoles?: boolean
}

export type LudushoundGenerateArgs =
  | LudushoundFullNeo4jArgs
  | LudushoundFullFilesMapArgs
  | LudushoundAttackPathArgs

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

const WORKSPACE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/
const HOSTNAME_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const IPV6_GROUP_RE = /^[0-9a-fA-F]{1,4}$/

/**
 * Validate a LudusHound workspace ID as a single safe path segment.
 * Rejects empty values, leading dots (`.`, `..`, `.hidden`), `..`, slashes,
 * backslashes, whitespace, and characters outside `[a-zA-Z0-9._-]`.
 */
export function isValidLudushoundWorkspaceId(workspaceId: string): boolean {
  if (!workspaceId || workspaceId.length > 128) return false
  if (!WORKSPACE_ID_RE.test(workspaceId)) return false
  if (workspaceId.includes("..")) return false
  return true
}

export function assertValidLudushoundWorkspaceId(workspaceId: string): string {
  const trimmed = workspaceId.trim()
  if (!isValidLudushoundWorkspaceId(trimmed)) {
    throw new Error("Invalid LudusHound workspaceId")
  }
  return trimmed
}

function isStrictIpv4(value: string): boolean {
  const parts = value.split(".")
  if (parts.length !== 4) return false
  return parts.every((p) => IPV4_PART_RE.test(p) && Number(p) <= 255)
}

function isStrictIpv6(value: string): boolean {
  if (!value.includes(":") || !/^[0-9a-fA-F:]+$/.test(value)) return false
  const halves = value.split("::")
  if (halves.length > 2) return false
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  if (!left.every((g) => IPV6_GROUP_RE.test(g))) return false
  if (!right.every((g) => IPV6_GROUP_RE.test(g))) return false
  if (halves.length === 1) return left.length === 8
  return left.length + right.length < 8
}

/**
 * Parse and validate a Neo4j server host as a bare hostname, IPv4, or IPv6 literal.
 * Rejects schemes, ports, paths, query/fragment, userinfo, and whitespace to prevent SSRF/URL injection.
 */
export function parseValidNeo4jHost(raw: string): { host: string; urlHost: string } | null {
  if (typeof raw !== "string") return null
  if (/[\x00-\x1f\x7f]/.test(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 253) return null
  if (/[\x00-\x20\x7f/\\#@?%"'`]/.test(trimmed)) return null

  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null
    const inner = trimmed.slice(1, -1)
    if (!isStrictIpv6(inner)) return null
    return { host: inner, urlHost: `[${inner}]` }
  }

  if (trimmed.includes(":")) {
    if (!isStrictIpv6(trimmed)) return null
    return { host: trimmed, urlHost: `[${trimmed}]` }
  }

  if (isStrictIpv4(trimmed)) {
    return { host: trimmed, urlHost: trimmed }
  }

  // Reject numeric/octal/hex shorthand IP encodings (e.g. 2130706433, 127.1, 0177.0.0.1, 0x7f000001).
  if (/^[0-9.]+$/.test(trimmed) || /^0x[0-9a-fA-F]+$/.test(trimmed)) {
    return null
  }

  if (trimmed.includes("..")) return null
  const labels = trimmed.split(".")
  if (labels.length === 0 || !labels.every((label) => HOSTNAME_LABEL_RE.test(label))) {
    return null
  }
  return { host: trimmed, urlHost: trimmed }
}

export function isValidNeo4jHost(raw: string): boolean {
  return parseValidNeo4jHost(raw) !== null
}

/** Validate inputs before SSH; returns error message or null. */
export function validateLudushoundArgs(args: LudushoundGenerateArgs): string | null {
  if (!args.output?.trim()) return "Output path is required"
  if (args.localRoles != null && typeof args.localRoles !== "boolean") {
    return "localRoles must be a boolean"
  }

  if (args.mode === "attackpath") {
    if (!args.attackPath?.trim()) return "AttackPath JSON path is required"
    if (!args.domainController?.trim()) return "DomainController FQDN is required"
    if (!args.domainController.includes(".")) {
      return "DomainController must be an FQDN (e.g. DC01.GHOST.LOCAL)"
    }
    return null
  }

  if (!args.aliveComputers?.length) {
    return "At least one AliveComputer FQDN is required"
  }
  for (const fqdn of args.aliveComputers) {
    if (!fqdn.trim() || !fqdn.includes(".")) {
      return `Invalid AliveComputer FQDN: ${fqdn || "(empty)"}`
    }
  }

  if (args.source === "filesmap") {
    if (!args.filesMapJson?.trim()) return "FilesMapJson path is required"
    return null
  }

  if (!args.server?.trim()) return "BloodHound / Neo4j server host is required"
  if (!isValidNeo4jHost(args.server.trim())) {
    return "Invalid BloodHound / Neo4j server host (must be a bare hostname or IPv4/IPv6 address)"
  }
  if (!args.user?.trim()) return "Neo4j user is required"
  if (!args.pass) return "Neo4j password is required"
  return null
}

/** Build argv after the binary path (no binary itself). */
export function buildLudushoundArgv(args: LudushoundGenerateArgs): string[] {
  const err = validateLudushoundArgs(args)
  if (err) throw new Error(err)

  const flags: string[] = []
  if (args.localRoles) flags.push("-LocalRoles")

  if (args.mode === "attackpath") {
    return [
      ...flags,
      "-AttackPath",
      args.attackPath,
      "-DomainController",
      args.domainController,
      "-Output",
      args.output,
    ]
  }

  if (args.source === "filesmap") {
    return [
      ...flags,
      "-FilesMapJson",
      args.filesMapJson,
      "-AliveComputers",
      args.aliveComputers.join(","),
      "-Output",
      args.output,
    ]
  }

  return [
    ...flags,
    "-Server",
    args.server,
    "-User",
    args.user,
    "-Pass",
    args.pass,
    "-AliveComputers",
    args.aliveComputers.join(","),
    "-Output",
    args.output,
  ]
}

/** Full remote command: `cd <root> && ./LudusHound …` */
export function buildLudushoundCommand(binaryDir: string, args: LudushoundGenerateArgs): string {
  const argv = buildLudushoundArgv(args)
  const bin = `${binaryDir.replace(/\/+$/, "")}/LudusHound`
  const parts = [shellQuote(bin), ...argv.map(shellQuote)]
  return `cd ${shellQuote(binaryDir)} && ${parts.join(" ")}`
}

export const LUDUSHOUND_COLLECTION_NAME = "bagelByt3s.ludushound"
export const LUDUSHOUND_COLLECTION_TARBALL = "bagelByt3s-ludushound-1.0.0.tar.gz"
/** Upstream clone URL (official bagelByt3s repo). */
export const LUDUSHOUND_GIT_URL = "https://github.com/bagelByt3s/LudusHound.git"
/** Official Go toolchain version installed on Ludus host when missing (linux). */
export const LUDUSHOUND_GO_VERSION = "1.24.5"
export const DEFAULT_NEO4J_USER = "neo4j"
export const DEFAULT_NEO4J_PASS = "bloodhoundcommunityedition"
