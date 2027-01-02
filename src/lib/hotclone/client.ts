/**
 * Browser client for `/api/hotclone/*`. One function per route.
 *
 * Every call sends the impersonation header the other pages send. A non-2xx
 * answer throws `HotcloneClientError`.
 */
import type { BlueprintRequirement } from "@/lib/blueprints/blueprint-dependencies"
import { readImpersonationHeadersFromSessionStorage } from "@/lib/session/impersonation-headers"
import type { HotcloneErrorCode } from "@/lib/hotclone/errors"
import type {
  HotcloneAvailability,
  HotcloneAvailabilityQuery,
  HotcloneConversionCandidateFilter,
  HotcloneConversionCandidatesResponse,
  HotcloneConversionPreflightResponse,
  HotcloneDeployRequest,
  HotcloneDeployResponse,
  HotcloneDeploysResponse,
  HotcloneDiscoveredSourcesResponse,
  HotcloneErrorBody,
  HotcloneJob,
  HotclonePluginActionRequest,
  HotclonePluginActionResponse,
  HotclonePluginStatus,
  HotcloneReadyCatalog,
  HotcloneSource,
  HotcloneSourceAction,
  HotcloneSourceActionResponse,
  HotcloneSourceCreateRequest,
  HotcloneSourceCreateResponse,
  HotcloneSourceDetailResponse,
  HotcloneSourceKind,
  HotcloneSourcePatchRequest,
  HotcloneSourcesResponse,
  HotcloneTargetRangesResponse,
} from "@/lib/hotclone/types"

const BASE = "/api/hotclone"

export class HotcloneClientError extends Error {
  constructor(
    /** Null when the server answered without a Hot Clone error code. */
    readonly code: HotcloneErrorCode | null,
    message: string,
    /** HTTP status. 0 when the request never got an answer. */
    readonly status: number,
    /** Parsed JSON body, or null. Carries extras such as `dependents`. */
    readonly body: HotcloneErrorBody | null,
  ) {
    super(message)
    this.name = "HotcloneClientError"
  }
}

function seg(value: string): string {
  return encodeURIComponent(value)
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...readImpersonationHeadersFromSessionStorage() }
  if (body !== undefined) headers["Content-Type"] = "application/json"

  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    })
  } catch (err) {
    throw new HotcloneClientError(null, err instanceof Error ? err.message : "Network request failed", 0, null)
  }

  const parsed: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    const errBody =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as HotcloneErrorBody) : null
    const message =
      errBody && typeof errBody.error === "string" && errBody.error
        ? errBody.error
        : `Request failed (HTTP ${res.status})`
    const code = errBody && typeof errBody.code === "string" ? errBody.code : null
    throw new HotcloneClientError(code, message, res.status, errBody)
  }
  return parsed as T
}

// ── Plugin ───────────────────────────────────────────────────────────────────
export function getPluginStatus(refresh = false): Promise<HotclonePluginStatus> {
  return request("GET", refresh ? "/plugin?refresh=1" : "/plugin")
}

export function runPluginAction(req: HotclonePluginActionRequest): Promise<HotclonePluginActionResponse> {
  return request("POST", "/plugin", req)
}

// ── Sources ──────────────────────────────────────────────────────────────────
export function listSources(refresh = false): Promise<HotcloneSourcesResponse> {
  return request("GET", refresh ? "/sources?refresh=1" : "/sources")
}

export async function getSourceByRange(
  rangeId: string,
  opts?: { reconcile?: boolean },
): Promise<HotcloneSource | null> {
  const params = new URLSearchParams({ rangeId: rangeId.trim() })
  if (opts?.reconcile) params.set("reconcile", "1")
  const res = await request<HotcloneSourcesResponse>("GET", `/sources?${params.toString()}`)
  return res.sources[0] ?? null
}

export function createSource(req: HotcloneSourceCreateRequest): Promise<HotcloneSourceCreateResponse> {
  return request("POST", "/sources", req)
}

export function listDiscoveredSources(): Promise<HotcloneDiscoveredSourcesResponse> {
  return request("GET", "/sources/discovered")
}

export function addDiscoveredSource(rangeId: string): Promise<{ source: HotcloneSource }> {
  return request("POST", "/sources/discovered", { rangeId })
}

export function getSourceDetail(id: string): Promise<HotcloneSourceDetailResponse> {
  return request("GET", `/sources/${seg(id)}`)
}

export function patchSource(id: string, req: HotcloneSourcePatchRequest): Promise<{ source: HotcloneSource }> {
  return request("PATCH", `/sources/${seg(id)}`, req)
}

export function deleteSource(id: string): Promise<{ jobId: string }> {
  return request("DELETE", `/sources/${seg(id)}`)
}

export function runSourceAction(id: string, action: HotcloneSourceAction): Promise<HotcloneSourceActionResponse> {
  return request("POST", `/sources/${seg(id)}/actions`, { action })
}

export function listConversionCandidates(opts: {
  kind?: HotcloneConversionCandidateFilter
  lab?: string
} = {}): Promise<HotcloneConversionCandidatesResponse> {
  const params = new URLSearchParams({ kind: opts.kind ?? "all" })
  if (opts.lab?.trim()) params.set("lab", opts.lab.trim())
  return request("GET", `/sources/candidates?${params.toString()}`)
}

export interface HotcloneBlueprintDependencyCheckResponse {
  blueprintId: string
  targetUser: string
  required: BlueprintRequirement[]
  missing: BlueprintRequirement[]
  adminOnlyNames: string[]
  ready: boolean
  templatesReady: boolean
  requirementsYaml?: string
  detailAvailable: boolean
}

export interface HotcloneBlueprintDependencyInstallResponse {
  ok: boolean
  installed: string[]
  failed: Array<{ name: string; error: string }>
  check: HotcloneBlueprintDependencyCheckResponse
}

export function checkHotcloneBlueprintDependencies(
  blueprintId: string,
): Promise<HotcloneBlueprintDependencyCheckResponse> {
  const params = new URLSearchParams({ blueprintId: blueprintId.trim() })
  return request("GET", `/sources/dependencies?${params.toString()}`)
}

export function installHotcloneBlueprintDependencies(
  blueprintId: string,
  missing?: BlueprintRequirement[],
): Promise<HotcloneBlueprintDependencyInstallResponse> {
  return request("POST", "/sources/dependencies", {
    blueprintId: blueprintId.trim(),
    ...(missing && missing.length > 0 ? { missing } : {}),
  })
}

export function preflightSourceConversion(opts: {
  kind: HotcloneSourceKind
  rangeId: string
  blueprintId?: string
  lab?: string
}): Promise<HotcloneConversionPreflightResponse> {
  const params = new URLSearchParams({ kind: opts.kind, rangeId: opts.rangeId })
  if (opts.blueprintId?.trim()) params.set("blueprintId", opts.blueprintId.trim())
  if (opts.lab?.trim()) params.set("lab", opts.lab.trim())
  return request("GET", `/sources/preflight?${params.toString()}`)
}

// ── Availability ─────────────────────────────────────────────────────────────
/** Extensions sorted and comma-joined, the form `match_key` and the query string use. */
export function extensionsCsv(extensions: readonly string[]): string {
  return [...extensions].sort().join(",")
}

/** The `ref` part of `queryKeys.hotcloneAvailable(scopeTag, kind, ref)`. */
export function availabilityRef(query: HotcloneAvailabilityQuery): string {
  return query.kind === "blueprint" ? query.blueprintId : `${query.lab}|${extensionsCsv(query.extensions)}`
}

export function getAvailability(query: HotcloneAvailabilityQuery): Promise<HotcloneAvailability> {
  const params = new URLSearchParams({ kind: query.kind })
  if (query.kind === "blueprint") {
    params.set("blueprintId", query.blueprintId)
  } else {
    params.set("lab", query.lab)
    params.set("extensions", extensionsCsv(query.extensions))
  }
  return request("GET", `/available?${params.toString()}`)
}

export function listReadyCatalog(): Promise<HotcloneReadyCatalog> {
  return request("GET", "/ready")
}

export function listTargetRanges(): Promise<HotcloneTargetRangesResponse> {
  return request("GET", "/targets")
}

// ── Deploys and jobs ─────────────────────────────────────────────────────────
export function listDeploys(limit?: number, targetRangeId?: string): Promise<HotcloneDeploysResponse> {
  const params = new URLSearchParams()
  if (limit !== undefined) params.set("limit", String(limit))
  if (targetRangeId?.trim()) params.set("targetRangeId", targetRangeId.trim())
  const qs = params.toString()
  return request("GET", qs ? `/deploys?${qs}` : "/deploys")
}

export function startDeploy(req: HotcloneDeployRequest): Promise<HotcloneDeployResponse> {
  return request("POST", "/deploys", req)
}

export function getJob(id: string): Promise<{ job: HotcloneJob }> {
  return request("GET", `/jobs/${seg(id)}`)
}

export function cancelJob(id: string): Promise<{ job: HotcloneJob }> {
  return request("POST", `/jobs/${seg(id)}/cancel`)
}

/** URL for `new EventSource(...)`. The stream route checks the session cookie itself. */
export function jobStreamUrl(id: string): string {
  return `${BASE}/jobs/${seg(id)}/stream`
}
