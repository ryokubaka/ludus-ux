/**
 * Hot Clone sources that exist on the Ludus server but not in this LUX database.
 *
 * A source row lives in SQLite, so a second LUX, or a reinstalled one, starts with none. The
 * range, its config, its VMs, and the GOAD workspace are all on the server. This module reads
 * those back and adds a row on request.
 *
 * Adding never changes the range or its VMs. LUX has no record of creating it, so the row has
 * no `creation`, and Delete removes the row only. `imported` keeps the reconcile from setting
 * start on boot on its VMs.
 */
import "server-only"
import { normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"
import { mapWithConcurrency } from "@/lib/core/concurrency"
import { resolveGoadPath } from "@/lib/core/runtime-paths"
import type { GoadInstance, RangeObject, UserObject } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { setInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { invalidateGoadInstanceCache, isGoadConfigured, listGoadInstancesResult } from "@/lib/goad/goad-ssh"
import { isGoadCatalogName } from "@/lib/goad/goad-wizard-args"
import type { HotcloneCaller } from "@/lib/hotclone/access"
import { HOTCLONE_SOURCE_RANGE_ID } from "@/lib/hotclone/constants"
import { HotcloneError } from "@/lib/hotclone/errors"
import { findHotcloneUser, HOTCLONE_USERNAME } from "@/lib/hotclone/hotclone-operator"
import { getRangeConfigYaml } from "@/lib/hotclone/ludus-range"
import { hashConfig, normalizeSourceConfig } from "@/lib/hotclone/range-config"
import { sourceKindFromRangeId } from "@/lib/hotclone/source-range-id"
import { publicSource, readBlueprintConfig, refreshSourceDependents, runReadiness } from "@/lib/hotclone/source-service"
import {
  deleteSourceRows,
  getSource,
  getSourceByRangeId,
  getSourceInternal,
  insertSource,
  listSources,
  sortedExtensions,
  sourceMatchKey,
  updateSource,
} from "@/lib/hotclone/store"
import type { HotcloneDiscoveredSource, HotcloneDiscoveredSourcesResponse, HotcloneSource } from "@/lib/hotclone/types"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { isLudusRangeRouterVmName, isLudusVmRunning } from "@/lib/ludus/ludus-range-router-vm"
import { getSettings } from "@/lib/settings/settings-store"
import { rootPasswordCredsIfSet } from "@/lib/ssh/root-ssh-auth"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

const LABEL_MAX = 80
/** Reading a config is one Ludus call per blueprint. Past this many, the source stays unlinked. */
const BLUEPRINT_MATCH_MAX = 60
/** GOAD writes this to `instance.json` once the lab playbooks have finished. */
const GOAD_INSTALLED = "installed"

interface Discovered {
  view: HotcloneDiscoveredSource
  range: RangeObject
  ownerUserId: string
}

/** `Hot Clone source: GOAD-Light` → `GOAD-Light`. LUX names a fresh source range that way. */
function labelFromRangeName(name: string | undefined, rangeId: string): string {
  const label = (name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/^\s*Hot Clone source:\s*/i, "")
    .trim()
    .slice(0, LABEL_MAX)
    .trim()
  return label || rangeId
}

async function goadInstancesByRange(): Promise<{ byRange: Map<string, GoadInstance[]>; error: string | null }> {
  const byRange = new Map<string, GoadInstance[]>()
  if (!isGoadConfigured()) return { byRange, error: "GOAD is not configured on this LUX server." }
  const listed = await listGoadInstancesResult(rootPasswordCredsIfSet(getSettings()))
  if (!listed.ok) return { byRange, error: "LUX could not read the GOAD workspaces on the Ludus host." }
  // Only the range ID the workspace itself records. Range numbers are reused, so an address proves nothing.
  for (const inst of listed.instances) {
    if (inst.ludusRangeId) byRange.set(inst.ludusRangeId, [...(byRange.get(inst.ludusRangeId) ?? []), inst])
  }
  return { byRange, error: null }
}

async function ludusList<T>(caller: HotcloneCaller, path: string, what: string): Promise<T[]> {
  const res = await ludusRequest<unknown>(path, { apiKey: caller.apiKey })
  if (res.error || res.status !== 200) {
    throw new HotcloneError("ludus_error", `Ludus could not list ${what}: ${(res.error || `HTTP ${res.status}`).slice(0, 300)}`)
  }
  return extractArray<T>(res.data)
}

/**
 * Who Ludus itself has assigned the range to. Range lists carry no owner, and the owner table
 * in this LUX is empty after a new install and stale when another LUX reassigns a range.
 */
async function directUserIds(caller: HotcloneCaller, rangeId: string): Promise<string[] | null> {
  const res = await ludusRequest<unknown>(`/ranges/${encodeURIComponent(rangeId)}/users`, { apiKey: caller.apiKey })
  if (res.error || res.status !== 200) return null
  return extractArray<{ userID?: string; accessType?: string }>(res.data)
    .filter((user) => (user.accessType ?? "").trim().toLowerCase() === "direct")
    .map((user) => (user.userID ?? "").trim())
    .filter(Boolean)
}

function goadReason(rangeId: string, instances: GoadInstance[], listError: string | null): string | null {
  if (instances.length === 0) {
    return (
      listError ??
      `No GOAD workspace under ${resolveGoadPath()}/workspace belongs to this range. If GOAD is installed elsewhere on the Ludus host, correct the GOAD path in Settings.`
    )
  }
  if (instances.length > 1) {
    return `More than one GOAD workspace names range ${rangeId}: ${instances.map((i) => i.instanceId).sort().join(", ")}. Remove the stale one.`
  }
  const inst = instances[0]!
  if (!isGoadCatalogName(inst.lab) || inst.extensions.some((e) => !isGoadCatalogName(e))) {
    return "Its GOAD workspace names an invalid lab or extension."
  }
  // Ludus reports SUCCESS once the VMs exist. GOAD configures the domain after that.
  if (String(inst.status).trim().toLowerCase() !== GOAD_INSTALLED) {
    return `GOAD has not finished installing this lab. Its workspace status is "${inst.status}".`
  }
  return null
}

/** Reads Ludus and the GOAD workspaces. A failed list is an error, never an empty result. */
async function discover(caller: HotcloneCaller): Promise<Discovered[]> {
  const [allRanges, users] = await Promise.all([
    ludusList<RangeObject>(caller, "/range/all", "ranges"),
    ludusList<UserObject>(caller, "/user/all", "users"),
  ])
  const operator = findHotcloneUser(users)
  if (!operator) return []
  const operatorId = operator.userID.trim()
  const known = new Set(listSources().map((s) => s.rangeId))
  const candidates = allRanges.filter((r) => HOTCLONE_SOURCE_RANGE_ID.test(r.rangeID ?? "") && !known.has(r.rangeID))
  const holders = new Map<string, string[] | null>()
  await mapWithConcurrency(candidates, 6, async (range) => {
    holders.set(range.rangeID, await directUserIds(caller, range.rangeID))
  })
  const isOperator = (id: string) => id.toLowerCase() === operatorId.toLowerCase()
  const ranges = candidates.filter((range) => {
    const ids = holders.get(range.rangeID)
    return ids === null || ids?.some(isOperator)
  })
  if (ranges.length === 0) return []

  const goad = await goadInstancesByRange()
  return ranges
    .map((range): Discovered => {
      const rangeId = range.rangeID
      const ids = holders.get(rangeId)
      const others = (ids ?? []).filter((id) => !isOperator(id))
      const instances = goad.byRange.get(rangeId) ?? []
      const inst = instances.length === 1 ? instances[0]! : null
      const idKind = sourceKindFromRangeId(rangeId)
      const isGoad = instances.length > 0 || idKind === "goad"
      const vms = (range.VMs ?? range.vms ?? []).filter((vm) => !isLudusRangeRouterVmName(vm.name || vm.vmName))
      const state = String(range.rangeState ?? "").trim().toUpperCase()

      let reason: string | null = null
      if (!ids) {
        reason = "LUX could not read who this range is assigned to in Ludus."
      } else if (others.length > 0) {
        reason = `The range is also assigned to ${others.join(", ")}. A source must belong to ${HOTCLONE_USERNAME} only.`
      } else if (state !== "SUCCESS") {
        reason = `The range state is ${state || "unknown"}. It may still be building, or its build failed.`
      } else if (vms.length === 0) {
        reason = "The range has no deployed VMs."
      } else if (isGoad) {
        reason = goadReason(rangeId, instances, goad.error)
      } else if (idKind === null && goad.error) {
        reason = `LUX cannot tell whether GOAD built this range. ${goad.error}`
      }
      return {
        range,
        ownerUserId: operatorId,
        view: {
          rangeId,
          label: labelFromRangeName(range.name, rangeId),
          kind: isGoad ? "goad" : "blueprint",
          goadLab: inst?.lab ?? null,
          goadExtensions: sortedExtensions(inst?.extensions ?? []),
          goadInstanceId: inst?.instanceId ?? null,
          vmCount: vms.length,
          runningVmCount: vms.filter(isLudusVmRunning).length,
          reason,
        },
      }
    })
    .sort((a, b) => a.view.label.localeCompare(b.view.label) || a.view.rangeId.localeCompare(b.view.rangeId))
}

/** `GET /api/hotclone/sources/discovered`. */
export async function listDiscoveredSources(caller: HotcloneCaller): Promise<HotcloneDiscoveredSourcesResponse> {
  return { sources: (await discover(caller)).map((d) => d.view) }
}

/**
 * The one blueprint whose config, written for this range, is exactly the range's config. A
 * published source is offered in place of its blueprint, so anything less than equal, or more
 * than one match, leaves the source unlinked.
 */
async function findExactBlueprint(
  caller: HotcloneCaller,
  rangeId: string,
): Promise<{ id: string; contentHash: string; rangeConfigHash: string } | null> {
  try {
    const want = hashConfig(await getRangeConfigYaml(caller.apiKey, rangeId))
    const res = await ludusRequest<unknown>("/blueprints", { apiKey: caller.apiKey })
    if (res.error || res.status !== 200) return null
    const ids = normalizeBlueprintList(res.data).map((bp) => bp.id)
    if (ids.length > BLUEPRINT_MATCH_MAX) return null
    const matches: Array<{ id: string; contentHash: string }> = []
    let unread = 0
    await mapWithConcurrency(ids, 4, async (id) => {
      try {
        const yaml = await readBlueprintConfig(caller.apiKey, id)
        const normalized = normalizeSourceConfig(yaml, rangeId)
        if (normalized.errors.length === 0 && hashConfig(normalized.yaml) === want) {
          matches.push({ id, contentHash: hashConfig(yaml) })
        }
      } catch {
        unread++
      }
    })
    return matches.length === 1 && unread === 0 ? { ...matches[0]!, rangeConfigHash: want } : null
  } catch (err) {
    logAndSafeError("hotclone/discovered-blueprint", err)
    return null
  }
}

/** `POST /api/hotclone/sources/discovered`. Adds the row, unpublished, and checks the range. */
export async function addDiscoveredSource(caller: HotcloneCaller, rawRangeId: unknown): Promise<HotcloneSource> {
  const rangeId = typeof rawRangeId === "string" ? rawRangeId.trim() : ""
  if (!HOTCLONE_SOURCE_RANGE_ID.test(rangeId)) throw new HotcloneError("bad_request", "rangeId must be a Hot Clone source range ID.")
  const assertNew = () => {
    if (getSourceByRangeId(rangeId)) throw new HotcloneError("target_exists", `Range ${rangeId} is already a Hot Clone source here.`)
  }
  assertNew()
  // The list the page showed can be stale. Owner, state, and workspace are read again.
  invalidateGoadInstanceCache()
  const found = (await discover(caller)).find((d) => d.view.rangeId === rangeId)
  if (!found) {
    throw new HotcloneError("source_not_found", `Ludus lists no range ${rangeId} that belongs to the ${HOTCLONE_USERNAME} user.`)
  }
  const { view, range } = found
  if (view.reason) throw new HotcloneError("source_not_ready", view.reason)

  const blueprint = view.kind === "blueprint" ? await findExactBlueprint(caller, rangeId) : null
  // A GOAD range whose workspace is gone looks the same, and may never have finished its lab.
  if (view.kind === "blueprint" && !blueprint && sourceKindFromRangeId(rangeId) === null) {
    throw new HotcloneError(
      "source_not_ready",
      `LUX cannot tell what built range ${rangeId}. No GOAD workspace names it, and no single blueprint gives its exact config.`,
    )
  }
  assertNew()
  const source = insertSource({
    kind: view.kind,
    blueprintId: blueprint?.id ?? null,
    contentHash: blueprint?.contentHash ?? null,
    goadLab: view.goadLab,
    goadExtensions: view.goadExtensions,
    goadInstanceId: view.goadInstanceId,
    matchKey:
      view.kind === "goad"
        ? sourceMatchKey({ kind: "goad", lab: view.goadLab!, extensions: view.goadExtensions })
        : blueprint
          ? sourceMatchKey({ kind: "blueprint", blueprintId: blueprint.id })
          : `range:${rangeId}`,
    label: view.label,
    rangeId,
    rangeNumber: range.rangeNumber ?? null,
    ownerUsername: HOTCLONE_USERNAME,
    ownerUserId: found.ownerUserId,
    status: "verifying",
    published: false,
    imported: true,
  })
  // It was a working source before. With `readyAt` set, LUX looks for clones another LUX made
  // from it, and the check below does not convert disks or restart its VMs.
  const built = Date.parse(range.lastDeployment ?? "")
  updateSource(source.id, { readyAt: Number.isFinite(built) && built > 0 ? built : Date.now() })
  try {
    await runReadiness(source.id, caller.apiKey)
    const checked = getSourceInternal(source.id)
    if (!checked?.facts || !checked.configYaml) {
      throw new HotcloneError("source_not_found", checked?.statusDetail ?? `Range ${rangeId} no longer exists.`)
    }
    if (blueprint && hashConfig(checked.configYaml) !== blueprint.rangeConfigHash) {
      throw new HotcloneError("source_not_ready", `The config of range ${rangeId} changed while LUX was checking it. Try again.`)
    }
  } catch (err) {
    deleteSourceRows(source.id)
    throw err
  }
  if (view.goadInstanceId) setInstanceRangeLocal(view.goadInstanceId, rangeId)
  await refreshSourceDependents(source.id)
  return publicSource(getSource(source.id)!)
}
