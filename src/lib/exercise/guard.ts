import "server-only"
import { isParticipantSession } from "@/lib/exercise/platform/access-policy"

import { NextResponse } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import type { NextRequest } from "next/server"
import {
  canAccessExerciseRange,
  canMutateExerciseRange,
  decideExerciseVmAccess,
  isBlueAccessClosed,
  isBlueAccessPaused,
  teamAccessStatus,
  type ExerciseVmAction,
} from "@/lib/exercise/access"
import { resolveExerciseActor, resolveExerciseActorFromLayoutSession } from "@/lib/exercise/actor"
import { getLiveExerciseVm, isSlotConfirmedLive } from "@/lib/exercise/range-presence"
import { fetchLudusRangeSafely } from "@/lib/ludus/ludus-range-fetch"
import { getSettings } from "@/lib/settings/settings-store"
import {
  getExerciseSlotByRangeIdIgnoringCase,
  getExerciseMember,
  getExerciseRecord,
  getExerciseSlot,
  getExerciseVmByProxmoxId,
  listAllExerciseRangeIds,
  listExerciseMembershipsForUser,
  listExerciseVms,
  raiseExerciseRoeViolation,
} from "@/lib/exercise/store"
import type { ExerciseActor, ExerciseCell, ExerciseMember, ExerciseVm } from "@/lib/exercise/types"
import type { ResolvedSession } from "@/lib/session/session"

export type ExerciseGuardDenied = { allowed: false; status: 403; error: string }
export type ExerciseGuardAllowed = { allowed: true }
export type ExerciseGuardResult = ExerciseGuardAllowed | ExerciseGuardDenied

const ALLOWED: ExerciseGuardAllowed = { allowed: true }

function deny(error: string): ExerciseGuardDenied {
  return { allowed: false, status: 403, error }
}

function membershipFor(actor: ExerciseActor, exerciseId: string): ExerciseMember | null {
  if (actor.isAdmin) return null
  return getExerciseMember(exerciseId, actor.username)
}

const AUTO_ROE_DEDUPE_MS = 5 * 60_000

function flagBlueOffLimit(input: {
  exerciseId: string
  slotId?: string | null
  ruleId: string
  actorUsername: string
  targetHost?: string | null
  details: string
}): void {
  try {
    raiseExerciseRoeViolation({
      exerciseId: input.exerciseId,
      slotId: input.slotId ?? null,
      ruleId: input.ruleId,
      source: "auto",
      actorUsername: input.actorUsername,
      targetHost: input.targetHost ?? null,
      details: input.details,
      createdBy: "lux-guard",
      dedupeWindowMs: AUTO_ROE_DEDUPE_MS,
    })
  } catch {
    // Non-fatal: never break guard enforcement if logging fails
  }
}

export const EXERCISE_PAUSED_BLUE_DENY_MESSAGE =
  "Exercise is paused (PAUSEX). Blue team VM access is suspended until the exercise resumes."

export const EXERCISE_CLOSED_BLUE_DENY_MESSAGE = "Blue team VM access is open only while the exercise is running."

export const EXERCISE_UNCONFIRMED_VM_MESSAGE = "LUX could not confirm this VM with Ludus. Try again in a moment."

export function exerciseRangeGuard(actor: ExerciseActor, rangeId: string, mutate: boolean): ExerciseGuardResult {
  const slot = getExerciseSlotByRangeIdIgnoringCase(rangeId)
  if (!slot) return ALLOWED
  if (actor.isAdmin) return ALLOWED
  const member = membershipFor(actor, slot.exerciseId)
  const exercise = getExerciseRecord(slot.exerciseId)
  const exerciseStatus = teamAccessStatus(exercise?.status, slot)
  const accessPolicy = exercise?.accessPolicy ?? null
  if (isBlueAccessPaused(false, member?.cell ?? null, exerciseStatus)) {
    flagBlueOffLimit({
      exerciseId: slot.exerciseId,
      slotId: member?.slotId ?? slot.id,
      ruleId: "pausex_access_attempt",
      actorUsername: actor.username,
      targetHost: rangeId,
      details: `Attempted range ${mutate ? "mutation" : "read"} on ${rangeId} while exercise is paused (PAUSEX).`,
    })
    return deny(EXERCISE_PAUSED_BLUE_DENY_MESSAGE)
  }
  if (isBlueAccessClosed(false, member?.cell ?? null, exerciseStatus, accessPolicy)) {
    return deny(EXERCISE_CLOSED_BLUE_DENY_MESSAGE)
  }
  if (
    !canAccessExerciseRange({
      isAdmin: false,
      cell: member?.cell ?? null,
      rangeIsExercise: true,
      memberSlotId: member?.slotId ?? null,
      rangeSlotId: slot.id,
      exerciseStatus,
      accessPolicy,
    })
  ) {
    if (member?.cell === "blue") {
      flagBlueOffLimit({
        exerciseId: slot.exerciseId,
        slotId: member.slotId,
        ruleId: "scope_boundary_violation",
        actorUsername: actor.username,
        targetHost: rangeId,
        details: `Attempted to access out-of-scope exercise range ${rangeId}.`,
      })
    }
    return deny("This range is part of an exercise slot you are not assigned to.")
  }
  if (mutate && !canMutateExerciseRange({ isAdmin: false, cell: member?.cell ?? null, rangeIsExercise: true })) {
    if (member?.cell === "blue") {
      flagBlueOffLimit({
        exerciseId: slot.exerciseId,
        slotId: member.slotId ?? slot.id,
        ruleId: "unauthorized_range_api",
        actorUsername: actor.username,
        targetHost: rangeId,
        details: `Attempted range-wide mutation on exercise range ${rangeId}.`,
      })
    }
    return deny("This exercise range cannot be changed from range-wide tools.")
  }
  return ALLOWED
}

export function exerciseRangeWideReadGuard(actor: ExerciseActor, rangeId: string): ExerciseGuardResult {
  const slot = getExerciseSlotByRangeIdIgnoringCase(rangeId)
  if (!slot) return ALLOWED
  if (actor.isAdmin) return ALLOWED
  return deny("Range-wide exercise data is limited to LUX admins.")
}

export function exerciseVmGuard(
  actor: ExerciseActor,
  vm: ExerciseVm | null,
  action: ExerciseVmAction,
): ExerciseGuardResult & { viewOnly?: boolean; isExerciseVm: boolean; cell?: ExerciseCell | null } {
  if (!vm) {
    // Non-exercise VM: leave personal/non-exercise ranges untouched.
    // Exercise ranges are owned by the service account, so unmapped VMs in an
    // exercise range are never brokered with service credentials.
    return { allowed: true, viewOnly: false, isExerciseVm: false, cell: null }
  }
  if (actor.isAdmin) {
    return { allowed: true, viewOnly: false, isExerciseVm: true, cell: null }
  }
  const member = membershipFor(actor, vm.exerciseId)
  const cell = member?.cell ?? null
  const exercise = getExerciseRecord(vm.exerciseId)
  const exerciseStatus = teamAccessStatus(exercise?.status, getExerciseSlot(vm.slotId))
  const accessPolicy = exercise?.accessPolicy ?? null
  if (isBlueAccessPaused(false, cell, exerciseStatus)) {
    flagBlueOffLimit({
      exerciseId: vm.exerciseId,
      slotId: member?.slotId ?? vm.slotId,
      ruleId: "pausex_access_attempt",
      actorUsername: actor.username,
      targetHost: vm.name,
      details: `Attempted ${action} on ${vm.name} (VMID ${vm.proxmoxId}) during PAUSEX.`,
    })
    return { ...deny(EXERCISE_PAUSED_BLUE_DENY_MESSAGE), isExerciseVm: true, cell }
  }
  if (isBlueAccessClosed(false, cell, exerciseStatus, accessPolicy)) {
    return { ...deny(EXERCISE_CLOSED_BLUE_DENY_MESSAGE), isExerciseVm: true, cell }
  }
  const decision = decideExerciseVmAccess({
    isAdmin: false,
    cell,
    vmCell: vm.cell,
    action,
    memberSlotId: member?.slotId ?? null,
    vmSlotId: vm.slotId,
    exerciseStatus,
    accessPolicy,
  })
  if (!decision.allowed) {
    if (cell === "blue" && action !== "list") {
      flagBlueOffLimit({
        exerciseId: vm.exerciseId,
        slotId: member?.slotId ?? null,
        ruleId: "scope_boundary_violation",
        actorUsername: actor.username,
        targetHost: vm.name,
        details: `Attempted ${action} on out-of-scope VM ${vm.name} (${vm.cell} cell, slot ${vm.rangeId}).`,
      })
    }
    return { ...deny("That VM is not available to your cell."), isExerciseVm: true, cell }
  }
  return { allowed: true, viewOnly: decision.viewOnly, isExerciseVm: true, cell }
}

export function filterExerciseRangePayload(actor: ExerciseActor, rangeId: string, data: unknown): unknown {
  const slot = getExerciseSlotByRangeIdIgnoringCase(rangeId)
  if (!slot || actor.isAdmin) return data
  const member = membershipFor(actor, slot.exerciseId)
  const exercise = getExerciseRecord(slot.exerciseId)
  const exerciseStatus = teamAccessStatus(exercise?.status, slot)
  const accessPolicy = exercise?.accessPolicy ?? null
  if (!data || typeof data !== "object") return data
  const range = data as { VMs?: unknown; rangeID?: unknown; numberOfVMs?: unknown }
  if (!Array.isArray(range.VMs)) return data
  const mapped = listExerciseVms(slot.exerciseId, slot.id)
  const byProxmox = new Map(mapped.map((vm) => [vm.proxmoxId, vm]))
  const byName = new Map(mapped.map((vm) => [vm.name.toLowerCase(), vm]))
  const vms = range.VMs.filter((entry) => {
    if (!entry || typeof entry !== "object") return false
    const vm = entry as { proxmoxID?: unknown; name?: unknown; vmName?: unknown }
    const proxmoxId = typeof vm.proxmoxID === "number" ? vm.proxmoxID : Number(vm.proxmoxID)
    const name = String(vm.name || vm.vmName || "").toLowerCase()
    const mappedVm = (Number.isFinite(proxmoxId) ? byProxmox.get(proxmoxId) : undefined) || byName.get(name) || null
    return decideExerciseVmAccess({
      isAdmin: false,
      cell: member?.cell ?? null,
      vmCell: mappedVm?.cell ?? null,
      action: "list",
      memberSlotId: member?.slotId ?? null,
      vmSlotId: mappedVm?.slotId ?? slot.id,
      exerciseStatus,
      accessPolicy,
    }).allowed
  })
  return { ...range, VMs: vms, numberOfVMs: vms.length }
}

export function filterExerciseAccessibleRanges(actor: ExerciseActor, data: unknown): unknown {
  if (actor.isAdmin) return data
  const memberships = listExerciseMembershipsForUser(actor.username)
  const membershipByExercise = new Map(memberships.map((row) => [row.exerciseId, row]))
  const keep = (rangeId: string) => {
    const slot = getExerciseSlotByRangeIdIgnoringCase(rangeId)
    if (!slot) return true
    const member = membershipByExercise.get(slot.exerciseId)
    const exercise = getExerciseRecord(slot.exerciseId)
    const exerciseStatus = teamAccessStatus(exercise?.status, slot)
    const accessPolicy = exercise?.accessPolicy ?? null
    return canAccessExerciseRange({
      isAdmin: false,
      cell: member?.cell ?? null,
      rangeIsExercise: true,
      memberSlotId: member?.slotId ?? null,
      rangeSlotId: slot.id,
      exerciseStatus,
      accessPolicy,
    })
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

/** Every range a request names. Ludus reads `rangeID` from the query, so a decoy elsewhere must not hide it. */
function rangeIdsFromProxy(query: URLSearchParams, body: unknown): string[] {
  const ids = [...query.getAll("rangeID"), ...query.getAll("rangeId")]
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const obj = body as { rangeID?: unknown; rangeId?: unknown }
    ids.push(String(obj.rangeID ?? ""), String(obj.rangeId ?? ""))
  }
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
}

function snapshotVmIds(body: unknown): number[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return []
  const vmids = (body as { vmids?: unknown }).vmids
  if (!Array.isArray(vmids)) return []
  return vmids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
}

/**
 * Strict allowlist proxy guard for exercise ranges.
 *
 * - Admins bypass freely.
 * - Non-exercise ranges and non-exercise VMs are left alone so exercise
 *   participants can still use their own personal Ludus ranges.
 * - For any range belonging to an exercise slot, non-admins are DENIED by
 *   default for every endpoint (including `/range/rdpconfigs`, `/range/etchosts`,
 *   `/range/sshconfig`, `/range/config`, `/range/ansibleinventory`, `/testing*`,
 *   `/snapshots*`, `/range/power*`, `/range/deploy*`, `/range/logs*`, `/vm/*`).
 *   Only `GET /range` (filtered to the caller's cell & slot VMs) and
 *   `GET /ranges/accessible` (filtered) are permitted. All allowed exercise
 *   VM operations (power, consoles, effects) run through `/api/exercise/**`
 *   brokered routes.
 */
export function exerciseGuardForLudusProxy(
  actor: ExerciseActor,
  method: string,
  basePath: string,
  query: URLSearchParams,
  body: unknown,
  defaultRangeId = "",
): ExerciseGuardResult {
  if (actor.isAdmin) return ALLOWED
  const upperMethod = method.toUpperCase()
  const path = `/${basePath.split("?")[0]!.replace(/^\/+/, "").replace(/\/+$/, "")}`
  const named = rangeIdsFromProxy(query, body)
  const rangeId = named.find((id) => getExerciseSlotByRangeIdIgnoringCase(id)) ?? (defaultRangeId || named[0] || "")

  if (upperMethod === "GET" && (path === "/ranges/accessible" || path === "/range/all")) {
    return ALLOWED
  }

  // Block VM deletion on any mapped exercise VM even if rangeID wasn't sent.
  const destroyVm = path.match(/^\/vm\/([^/]+)$/)
  if (destroyVm) {
    const id = Number(decodeURIComponent(destroyVm[1]!))
    const mappedVm = Number.isInteger(id) ? getExerciseVmByProxmoxId(id) : null
    if (mappedVm) {
      const member = membershipFor(actor, mappedVm.exerciseId)
      if (member?.cell === "blue") {
        flagBlueOffLimit({
          exerciseId: mappedVm.exerciseId,
          slotId: member.slotId,
          ruleId: "unauthorized_range_api",
          actorUsername: actor.username,
          targetHost: mappedVm.name,
          details: `Attempted direct Ludus proxy ${upperMethod} ${path} on exercise VM ${mappedVm.name}.`,
        })
      }
      return deny("Exercise VMs cannot be destroyed or modified directly through the Ludus proxy.")
    }
  }

  // Block snapshot endpoints targeting any mapped exercise VM even without rangeID.
  if (path.startsWith("/snapshots/")) {
    for (const id of snapshotVmIds(body)) {
      const mappedVm = getExerciseVmByProxmoxId(id)
      if (mappedVm) {
        const member = membershipFor(actor, mappedVm.exerciseId)
        if (member?.cell === "blue") {
          flagBlueOffLimit({
            exerciseId: mappedVm.exerciseId,
            slotId: member.slotId,
            ruleId: "unauthorized_range_api",
            actorUsername: actor.username,
            targetHost: mappedVm.name,
            details: `Attempted direct snapshot operation (${upperMethod} ${path}) on exercise VM ${mappedVm.name}.`,
          })
        }
        return deny("Exercise snapshots are managed by LUX admins.")
      }
    }
  }

  // If the target range belongs to an exercise slot, enforce strict allowlist.
  const slot = rangeId ? getExerciseSlotByRangeIdIgnoringCase(rangeId) : null
  if (rangeId && slot) {
    if (upperMethod === "GET" && path === "/range") {
      return exerciseRangeGuard(actor, rangeId, false)
    }
    const member = membershipFor(actor, slot.exerciseId)
    if (member?.cell === "blue") {
      flagBlueOffLimit({
        exerciseId: slot.exerciseId,
        slotId: member.slotId ?? slot.id,
        ruleId: "unauthorized_range_api",
        actorUsername: actor.username,
        targetHost: rangeId,
        details: `Attempted direct Ludus proxy call ${upperMethod} ${path} on exercise range ${rangeId}.`,
      })
    }
    return deny("Direct Ludus range operations on an exercise slot are limited to LUX admins. Use the Exercise page.")
  }

  return ALLOWED
}

const DEFAULT_RANGE_TTL_MS = 15_000
const defaultRanges = new Map<string, { at: number; rangeId: string }>()

/** The range Ludus uses when a request names none. Null when Ludus did not answer. */
async function defaultRangeIdFor(apiKey: string): Promise<string | null> {
  const hit = defaultRanges.get(apiKey)
  if (hit && Date.now() - hit.at < DEFAULT_RANGE_TTL_MS) return hit.rangeId
  const res = await fetchLudusRangeSafely("/range", { apiKey, timeout: 10_000 }).catch(() => null)
  if (!res || res.status === 0 || res.status >= 500) return null
  // A 4xx means the caller has no default range, so the request itself will fail too.
  const rangeId = String((res.data as { rangeID?: unknown } | undefined)?.rangeID ?? "").trim()
  if (defaultRanges.size > 500) defaultRanges.clear()
  defaultRanges.set(apiKey, { at: Date.now(), rangeId })
  return rangeId
}

const UNKNOWN_DEFAULT_RANGE = "LUX could not check which range this request targets. Try again in a moment."

/** Ludus endpoints that act on the caller's default range when `rangeID` is left out. */
function usesDefaultRange(method: string, path: string): boolean {
  if (path === "/range/all" || path === "/range/tags") return false
  if (/^\/(range|testing|snapshots|antisandbox)(\/|$)/.test(path)) return true
  return method.toUpperCase() !== "GET" && /^\/blueprints\/.+\/apply$/.test(path)
}

/** `exerciseGuardForLudusProxy`, after finding the default range a request without `rangeID` acts on. */
export async function exerciseGuardForLudusProxyRequest(
  actor: ExerciseActor,
  apiKey: string,
  method: string,
  basePath: string,
  query: URLSearchParams,
  body: unknown,
): Promise<ExerciseGuardResult> {
  const direct = exerciseGuardForLudusProxy(actor, method, basePath, query, body)
  if (!direct.allowed || actor.isAdmin) return direct
  if (query.get("rangeID")?.trim()) return direct
  const path = `/${basePath.split("?")[0]!.replace(/^\/+/, "").replace(/\/+$/, "")}`
  if (!usesDefaultRange(method, path) || listAllExerciseRangeIds().size === 0) return direct
  const fallback = await defaultRangeIdFor(apiKey)
  if (fallback === null) return deny(UNKNOWN_DEFAULT_RANGE)
  return fallback ? exerciseGuardForLudusProxy(actor, method, basePath, query, body, fallback) : direct
}

/** An empty `rangeId` means the caller's default range. */
export async function denyExerciseRangeIfNeeded(
  session: ResolvedSession,
  request: NextRequest,
  rangeId: string,
  mutate: boolean,
): Promise<NextResponse | null> {
  let id = rangeId.trim()
  let actor: ExerciseActor | null = null
  if (!id) {
    if (listAllExerciseRangeIds().size === 0) return null
    actor = await resolveExerciseActor(session, request)
    if (actor.isAdmin) return null
    const apiKey = (await resolveAdminImpersonationFromRequest(session, request)).apiKey || session.apiKey
    const fallback = await defaultRangeIdFor(apiKey)
    if (fallback === null) return NextResponse.json({ error: UNKNOWN_DEFAULT_RANGE }, { status: 403 })
    id = fallback
  }
  if (!id || !getExerciseSlotByRangeIdIgnoringCase(id)) return null
  actor ??= await resolveExerciseActor(session, request)
  const result = mutate ? exerciseRangeGuard(actor, id, true) : exerciseRangeWideReadGuard(actor, id)
  if (result.allowed) return null
  return NextResponse.json({ error: result.error }, { status: result.status })
}

/** Server-rendered pages skip prefetching an exercise range, so the browser asks through the guarded proxy. */
export async function exerciseHidesPrefetch(session: ResolvedSession, rangeId: string): Promise<boolean> {
  if (!getExerciseSlotByRangeIdIgnoringCase(rangeId)) return false
  return !(await resolveExerciseActorFromLayoutSession(session)).isAdmin
}

export async function filterExercisePrefetchRanges<T extends { rangeID: string }>(session: ResolvedSession, ranges: T[]): Promise<T[]> {
  if (!ranges.some((r) => getExerciseSlotByRangeIdIgnoringCase(r.rangeID))) return ranges
  return filterExerciseAccessibleRanges(await resolveExerciseActorFromLayoutSession(session), ranges) as T[]
}

export async function denyExerciseConsoleIfNeeded(
  session: ResolvedSession,
  request: NextRequest,
  proxmoxId: number,
  action: "console" | "mutate",
): Promise<{
  response: NextResponse | null
  viewOnly: boolean
  isExerciseVm: boolean
  vm: ExerciseVm | null
  cell: ExerciseCell | null
  username?: string
}> {
  const actor = await resolveExerciseActor(session, request)
  const vm = await getLiveExerciseVm(proxmoxId, actor.isAdmin ? session.apiKey : undefined)
  if (!vm && isParticipantSession(session)) {
    return {
      response: NextResponse.json({ error: "This VM is not part of your exercise." }, { status: 403 }),
      viewOnly: false,
      isExerciseVm: false,
      vm: null,
      cell: null,
    }
  }
  if (vm && !actor.isAdmin && !getSettings().exerciseEnabled) {
    return {
      response: NextResponse.json({ error: "The exercise module is disabled." }, { status: 403 }),
      viewOnly: false,
      isExerciseVm: true,
      vm,
      cell: null,
    }
  }
  const decision = exerciseVmGuard(actor, vm, action === "console" ? "console" : "mutate")
  if (!decision.allowed) {
    return {
      response: NextResponse.json({ error: decision.error }, { status: decision.status }),
      viewOnly: false,
      isExerciseVm: decision.isExerciseVm,
      vm,
      cell: decision.cell ?? null,
    }
  }
  if (action === "mutate" && decision.viewOnly) {
    return {
      response: NextResponse.json({ error: "White cell consoles are strictly view-only." }, { status: 403 }),
      viewOnly: true,
      isExerciseVm: decision.isExerciseVm,
      vm,
      cell: decision.cell ?? null,
    }
  }
  if (vm && !actor.isAdmin && !isSlotConfirmedLive(vm.slotId)) {
    return {
      response: NextResponse.json({ error: EXERCISE_UNCONFIRMED_VM_MESSAGE }, { status: 503 }),
      viewOnly: false,
      isExerciseVm: true,
      vm,
      cell: decision.cell ?? null,
    }
  }
  return {
    response: null,
    viewOnly: !!decision.viewOnly,
    isExerciseVm: decision.isExerciseVm,
    vm,
    cell: decision.cell ?? null,
    username: actor.username,
  }
}
