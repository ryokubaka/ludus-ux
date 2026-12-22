import "server-only"

import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import {
  canAccessExerciseRange,
  canMutateExerciseRange,
  canUseRangeTools,
  decideCptVmAccess,
  type CptVmAction,
} from "@/lib/cpt/access"
import { resolveCptActor } from "@/lib/cpt/actor"
import {
  getCptExerciseByRangeId,
  getCptMemberCell,
  getCptVmByName,
  getCptVmByProxmoxId,
  listCptMembershipsForUser,
  listCptVms,
} from "@/lib/cpt/store"
import type { CptActor, CptCell, CptVm } from "@/lib/cpt/types"
import type { ResolvedSession } from "@/lib/session/session"

export type CptGuardDenied = { allowed: false; status: 403; error: string }
export type CptGuardAllowed = { allowed: true }
export type CptGuardResult = CptGuardAllowed | CptGuardDenied

const ALLOWED: CptGuardAllowed = { allowed: true }

function deny(error: string): CptGuardDenied {
  return { allowed: false, status: 403, error }
}

function memberCell(actor: CptActor, exerciseId: string): CptCell | null {
  if (actor.isAdmin) return null
  return getCptMemberCell(exerciseId, actor.username)
}

export function cptRangeGuard(actor: CptActor, rangeId: string, mutate: boolean): CptGuardResult {
  const exercise = getCptExerciseByRangeId(rangeId)
  if (!exercise) return ALLOWED
  const cell = memberCell(actor, exercise.id)
  if (!canAccessExerciseRange({ isAdmin: actor.isAdmin, cell, rangeIsExercise: true })) {
    return deny("This range is part of an exercise you are not assigned to.")
  }
  if (mutate && !canMutateExerciseRange({ isAdmin: actor.isAdmin, cell, rangeIsExercise: true })) {
    return deny("This exercise range cannot be changed from range-wide tools.")
  }
  return ALLOWED
}

export function cptRangeWideReadGuard(actor: CptActor, rangeId: string): CptGuardResult {
  const range = cptRangeGuard(actor, rangeId, false)
  if (!range.allowed) return range
  const exercise = getCptExerciseByRangeId(rangeId)
  if (!exercise || actor.isAdmin) return ALLOWED
  const cell = memberCell(actor, exercise.id)
  if (cell && !canUseRangeTools(actor.isAdmin, cell)) {
    return deny("Range-wide exercise data is limited to LUX admins.")
  }
  return ALLOWED
}

export function cptVmGuard(
  actor: CptActor,
  vm: CptVm | null,
  action: CptVmAction,
): CptGuardResult & { viewOnly?: boolean } {
  if (!vm) {
    if (actor.isAdmin) return { allowed: true, viewOnly: false }
    if (listCptMembershipsForUser(actor.username).length > 0) {
      return deny("That VM is not assigned to your cell.")
    }
    return { allowed: true, viewOnly: false }
  }
  const cell = memberCell(actor, vm.exerciseId)
  const decision = decideCptVmAccess({
    isAdmin: actor.isAdmin,
    cell,
    vmCell: vm.cell,
    action,
  })
  if (!decision.allowed) return deny("That VM is not available to your cell.")
  return { allowed: true, viewOnly: decision.viewOnly }
}

export function filterCptRangePayload(actor: CptActor, rangeId: string, data: unknown): unknown {
  const exercise = getCptExerciseByRangeId(rangeId)
  if (!exercise || actor.isAdmin) return data
  const cell = memberCell(actor, exercise.id)
  if (!data || typeof data !== "object") return data
  const range = data as { VMs?: unknown; rangeID?: unknown }
  if (!Array.isArray(range.VMs)) return data
  const mapped = listCptVms(exercise.id)
  const byProxmox = new Map(mapped.map((vm) => [vm.proxmoxId, vm]))
  const byName = new Map(mapped.map((vm) => [vm.name.toLowerCase(), vm]))
  const vms = range.VMs.filter((entry) => {
    if (!entry || typeof entry !== "object") return false
    const vm = entry as { proxmoxID?: unknown; name?: unknown; vmName?: unknown }
    const proxmoxId = typeof vm.proxmoxID === "number" ? vm.proxmoxID : Number(vm.proxmoxID)
    const name = String(vm.name || vm.vmName || "").toLowerCase()
    const mappedVm = (Number.isFinite(proxmoxId) ? byProxmox.get(proxmoxId) : undefined) || byName.get(name) || null
    return decideCptVmAccess({
      isAdmin: false,
      cell,
      vmCell: mappedVm?.cell ?? null,
      action: "list",
    }).allowed
  })
  return { ...range, VMs: vms }
}

export function filterCptAccessibleRanges(actor: CptActor, data: unknown): unknown {
  if (actor.isAdmin) return data
  const memberships = listCptMembershipsForUser(actor.username)
  const memberExerciseIds = new Set(memberships.map((row) => row.exerciseId))
  const keep = (rangeId: string) => {
    const exercise = getCptExerciseByRangeId(rangeId)
    if (!exercise) return true
    return memberExerciseIds.has(exercise.id)
  }
  if (Array.isArray(data)) {
    return data.filter((entry) => {
      if (!entry || typeof entry !== "object") return false
      const rangeId = String((entry as { rangeID?: unknown }).rangeID || "")
      return keep(rangeId)
    })
  }
  if (data && typeof data === "object" && Array.isArray((data as { result?: unknown }).result)) {
    const wrapped = data as { result: unknown[] }
    return {
      ...wrapped,
      result: wrapped.result.filter((entry) => {
        if (!entry || typeof entry !== "object") return false
        const rangeId = String((entry as { rangeID?: unknown }).rangeID || "")
        return keep(rangeId)
      }),
    }
  }
  return data
}

function rangeIdFromProxy(query: URLSearchParams, body: unknown): string {
  const fromQuery = query.get("rangeID")?.trim() || query.get("rangeId")?.trim() || ""
  if (fromQuery) return fromQuery
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const obj = body as { rangeID?: unknown; rangeId?: unknown }
    return String(obj.rangeID ?? obj.rangeId ?? "").trim()
  }
  return ""
}

function machineNames(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return []
  const machines = (body as { machines?: unknown }).machines
  if (!Array.isArray(machines)) return []
  return machines.map((name) => String(name).trim()).filter(Boolean)
}

function snapshotVmIds(body: unknown): number[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return []
  const vmids = (body as { vmids?: unknown }).vmids
  if (!Array.isArray(vmids)) return []
  return vmids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"])

const RANGE_WIDE_READ = new Set([
  "/range/config",
  "/range/ansibleinventory",
  "/testing",
])

export function cptGuardForLudusProxy(
  actor: CptActor,
  method: string,
  basePath: string,
  query: URLSearchParams,
  body: unknown,
): CptGuardResult {
  if (actor.isAdmin) return ALLOWED
  const path = `/${basePath.split("?")[0]!.replace(/^\/+/, "").replace(/\/+$/, "")}`
  const rangeId = rangeIdFromProxy(query, body)
  const mutating = MUTATING.has(method.toUpperCase())
  const memberships = listCptMembershipsForUser(actor.username)

  if (path === "/ranges/accessible" || path === "/range/all") return ALLOWED

  if (path === "/range" && method.toUpperCase() === "GET") {
    if (!rangeId) return ALLOWED
    return cptRangeGuard(actor, rangeId, false)
  }

  if (RANGE_WIDE_READ.has(path) || path.startsWith("/range/logs") || path.startsWith("/testing")) {
    if (rangeId) {
      if (path.startsWith("/testing") || mutating) {
        const range = cptRangeGuard(actor, rangeId, true)
        if (!range.allowed) return range
      }
      const wide = cptRangeWideReadGuard(actor, rangeId)
      if (!wide.allowed) return wide
    } else if (memberships.length > 0) {
      return deny("Range-wide exercise data is limited to LUX admins.")
    }
    return ALLOWED
  }

  if (path === "/range/poweron" || path === "/range/poweroff") {
    if (!rangeId && memberships.length > 0) return deny("Name the exercise range before changing VM power.")
    if (rangeId) {
      const range = cptRangeGuard(actor, rangeId, false)
      if (!range.allowed) return range
    }
    const names = machineNames(body)
    if (names.length === 0) {
      if (rangeId && getCptExerciseByRangeId(rangeId)) {
        return deny("Power each allowed VM by name. Range-wide power is limited to LUX admins.")
      }
      return ALLOWED
    }
    for (const name of names) {
      const vm = rangeId ? getCptVmByName(rangeId, name) : null
      const decision = cptVmGuard(actor, vm, "power")
      if (!decision.allowed) return decision
    }
    return ALLOWED
  }

  const destroyVm = path.match(/^\/vm\/([^/]+)$/)
  if (method.toUpperCase() === "DELETE" && destroyVm) {
    const id = Number(decodeURIComponent(destroyVm[1]!))
    const vm = Number.isInteger(id) ? getCptVmByProxmoxId(id) : null
    return cptVmGuard(actor, vm, "mutate")
  }

  if (path.startsWith("/snapshots/")) {
    if (rangeId) {
      const range = cptRangeGuard(actor, rangeId, mutating)
      if (!range.allowed) return range
      const exercise = getCptExerciseByRangeId(rangeId)
      if (exercise) {
        const cell = memberCell(actor, exercise.id)
        if (cell === "white") return deny("White cell can view blue VMs and cannot change snapshots.")
        const ids = snapshotVmIds(body)
        if (mutating && ids.length === 0) {
          return deny("Name the VMs for this snapshot. Range-wide snapshots are limited to LUX admins.")
        }
        for (const id of ids) {
          const decision = cptVmGuard(actor, getCptVmByProxmoxId(id), mutating ? "mutate" : "list")
          if (!decision.allowed) return decision
        }
        if (!mutating) return ALLOWED
      }
    } else if (memberships.length > 0) {
      return deny("Name the exercise range before using snapshots.")
    }
    return ALLOWED
  }

  if (rangeId) {
    const exercise = getCptExerciseByRangeId(rangeId)
    if (exercise) {
      if (mutating) return cptRangeGuard(actor, rangeId, true)
      return cptRangeGuard(actor, rangeId, false)
    }
  } else if (mutating && memberships.length > 0 && path.startsWith("/range")) {
    return deny("Name the exercise range before changing it.")
  }

  return ALLOWED
}

export async function denyCptRangeIfNeeded(
  session: ResolvedSession,
  request: NextRequest,
  rangeId: string,
  mutate: boolean,
): Promise<NextResponse | null> {
  const actor = await resolveCptActor(session, request)
  if (!rangeId.trim()) {
    if (!actor.isAdmin && listCptMembershipsForUser(actor.username).length > 0) {
      return NextResponse.json({ error: "Range-wide exercise data is limited to LUX admins." }, { status: 403 })
    }
    return null
  }
  const result = mutate ? cptRangeGuard(actor, rangeId, true) : cptRangeWideReadGuard(actor, rangeId)
  if (result.allowed) return null
  return NextResponse.json({ error: result.error }, { status: result.status })
}

export async function denyCptConsoleIfNeeded(
  session: ResolvedSession,
  request: NextRequest,
  proxmoxId: number,
  action: "console" | "mutate",
): Promise<{ response: NextResponse | null; viewOnly: boolean }> {
  const actor = await resolveCptActor(session, request)
  const vm = getCptVmByProxmoxId(proxmoxId)
  const decision = cptVmGuard(actor, vm, action === "console" ? "console" : "mutate")
  if (!decision.allowed) {
    return {
      response: NextResponse.json({ error: decision.error }, { status: decision.status }),
      viewOnly: false,
    }
  }
  if (action === "mutate" && decision.viewOnly) {
    return {
      response: NextResponse.json({ error: "White cell consoles are view-only." }, { status: 403 }),
      viewOnly: true,
    }
  }
  return { response: null, viewOnly: !!decision.viewOnly }
}
