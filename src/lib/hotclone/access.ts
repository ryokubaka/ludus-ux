/**
 * Who is calling, and what they may deploy from (spec §3.4, §4.2, §8.2).
 */
import "server-only"
import { NextResponse, type NextRequest } from "next/server"
import { TtlCache } from "@/lib/core/server-cache"
import {
  effectiveImpersonatedOperatorUsername,
  resolveAdminImpersonationFromRequest,
} from "@/lib/admin/admin-impersonation-request"
import { normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"
import { isGoadConfigured } from "@/lib/goad/goad-ssh"
import { HotcloneError } from "@/lib/hotclone/errors"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { requireAdmin, type RequireAdminOk } from "@/lib/session/require-admin"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import type { ResolvedSession } from "@/lib/session/session"
import { getSettings } from "@/lib/settings/settings-store"
import { sameOperator } from "@/lib/users/operator-name"
import type { HotcloneAvailableSource, HotcloneJob, HotcloneSource, HotcloneSourceInternal } from "@/lib/hotclone/types"

export interface HotcloneCaller {
  /** Session login. */
  actorUsername: string
  /** Effective operator: the impersonated user while impersonating, else the session login. */
  ownerUsername: string
  apiKey: string
  isAdmin: boolean
  impersonating: boolean
  linuxUser: string
}

export async function resolveCaller(session: ResolvedSession, request: NextRequest): Promise<HotcloneCaller> {
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  const impersonating = Boolean(imp.apiKey)
  const ownerUsername = await effectiveImpersonatedOperatorUsername(session, request)
  return {
    actorUsername: session.username,
    ownerUsername: ownerUsername || session.username,
    apiKey: imp.apiKey || session.apiKey,
    isAdmin: await liveSessionIsAdmin(session),
    impersonating,
    linuxUser: (imp.sshLogin || imp.ludusPrincipal || session.username).trim(),
  }
}

export const IMPERSONATION_NOT_ALLOWED_MESSAGE =
  "Stop impersonating to manage Hot Clone sources. A source belongs to your own Ludus account."

/**
 * Gate for `/api/hotclone/sources/**`: a live-checked admin. With `mutating`, an
 * impersonating admin gets `403 impersonation_not_allowed`. The returned caller
 * always uses the admin's own key and login: a source belongs to the admin.
 */
export async function requireSourceAdmin(
  request: NextRequest,
  opts: { mutating: boolean },
): Promise<{ ok: true; admin: RequireAdminOk; caller: HotcloneCaller } | { ok: false; response: NextResponse }> {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin
  const session = admin.session
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  const impersonating = Boolean(imp.apiKey)
  if (opts.mutating && impersonating) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: IMPERSONATION_NOT_ALLOWED_MESSAGE, code: "impersonation_not_allowed" },
        { status: 403 },
      ),
    }
  }
  return {
    ok: true,
    admin,
    caller: {
      actorUsername: session.username,
      ownerUsername: session.username,
      apiKey: session.apiKey,
      isAdmin: true,
      impersonating,
      linuxUser: session.username,
    },
  }
}

/** Rejects with `HotcloneError("source_not_found")` so the answer does not confirm a source exists. */
export async function assertSourceUsableBy(caller: HotcloneCaller, source: HotcloneSourceInternal): Promise<void> {
  const ok =
    source.kind === "blueprint"
      ? source.blueprintId
        ? await callerCanUseBlueprint(caller, source.blueprintId, { fresh: true })
        : true
      : callerCanUseGoad(caller)
  if (!ok) throw new HotcloneError("source_not_found", "That Hot Clone source does not exist.")
}

const BLUEPRINT_ACCESS_TTL_MS = 60_000
const blueprintIdsCache = new TtlCache<ReadonlySet<string>>(BLUEPRINT_ACCESS_TTL_MS, 64)

/**
 * Cache partition for blueprint access. `caller.apiKey` always belongs to
 * `ownerUsername` (the impersonated user while impersonating), so the owner
 * names the partition and the key itself is never hashed or stored.
 */
function blueprintAccessPartition(caller: HotcloneCaller): string | null {
  const owner = caller.ownerUsername?.trim().toLowerCase()
  return owner ? `owner:${owner}` : null
}

/** Set of blueprint IDs the caller can access, cached for 60 s per owner unless `fresh` is set. */
export async function listCallerBlueprintIds(
  caller: HotcloneCaller,
  opts?: { fresh?: boolean },
): Promise<ReadonlySet<string>> {
  const key = caller.apiKey?.trim()
  if (!key) return new Set()
  const load = async (): Promise<ReadonlySet<string>> => {
    const res = await ludusRequest<unknown>("/blueprints", { apiKey: key })
    if (res.error || res.status !== 200) return new Set()
    return new Set(normalizeBlueprintList(res.data).map((bp) => bp.id))
  }
  const partition = blueprintAccessPartition(caller)
  if (process.env.VITEST || !partition) return load()
  if (opts?.fresh) {
    const freshIds = await load()
    blueprintIdsCache.set(partition, freshIds)
    return freshIds
  }
  return blueprintIdsCache.resolve(partition, load)
}

/** `GET /blueprints` with the caller's key lists the blueprint. */
export async function callerCanUseBlueprint(
  caller: HotcloneCaller,
  blueprintId: string,
  opts?: { fresh?: boolean },
): Promise<boolean> {
  const id = blueprintId.trim()
  if (!id || !caller.apiKey) return false
  const ids = await listCallerBlueprintIds(caller, opts)
  return ids.has(id)
}

export function callerCanUseGoad(caller: HotcloneCaller): boolean {
  void caller
  return getSettings().goadEnabled !== false && isGoadConfigured()
}

/** An admin, the job's effective operator, or the admin who started it. */
export function callerCanSeeJob(caller: HotcloneCaller, job: HotcloneJob): boolean {
  if (caller.isAdmin) return true
  return sameOperator(job.username, caller.ownerUsername) || sameOperator(job.actorUsername, caller.actorUsername)
}

/** The non-admin view of a source, built field by field: no range ID, owner, facts, or config. */
export function availableSourceView(source: HotcloneSource, opts: { stale: boolean }): HotcloneAvailableSource {
  return {
    id: source.id,
    kind: source.kind,
    label: source.label,
    goadLab: source.goadLab,
    goadExtensions: [...source.goadExtensions],
    vmCount: source.vmCount,
    ramMb: source.ramMb,
    readyAt: source.readyAt,
    stale: opts.stale,
  }
}
