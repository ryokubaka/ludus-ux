/**
 * Server-side GOAD deploy linkage — range ↔ instance mapping + ownership.
 *
 * The /goad/new UI does this client-side (handoff → poll → set-range).
 * Assistant /api/goad/execute skips that UI, so without this the dashboard
 * "GOAD Instance" button never appears and workspaces stay host-owned.
 */

import { createDeployHandoff, linkHandoffToTask } from "@/lib/goad/goad-deploy-handoff-store"
import {
  getAllInstanceRangesLocal,
  getInstanceRangeLocal,
  setInstanceRangeLocal,
} from "@/lib/goad/goad-instance-range-store"
import { chownGoadInstance, listGoadInstances, writeGoadRangeId } from "@/lib/goad/goad-ssh"
import { getRunningTasksForInstance, getTask, listTasks, updateTaskInstance } from "@/lib/goad/goad-task-store"
import { rootPasswordCredsIfSet } from "@/lib/ssh/root-ssh-auth"
import { effectivePrivilegedSshUser } from "@/lib/ssh/root-ssh-preflight"
import { getSettings } from "@/lib/settings/settings-store"
import { setOwnership } from "@/lib/range/range-ownership-store"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { getSourceByRangeId, updateSource } from "@/lib/hotclone/store"

function syncHotcloneSourceInstance(rangeId: string, instanceId: string): void {
  try {
    const src = getSourceByRangeId(rangeId)
    if (src && src.goadInstanceId !== instanceId) {
      updateSource(src.id, { goadInstanceId: instanceId })
    }
  } catch {
    // Best effort: SQLite hotclone_sources may not exist in minimal unit-test fixtures.
  }
}

const POLL_MS = 3_000
const POLL_MAX_MS = 5 * 60 * 1000

/** Active unlinked deploy pollers (taskId → { rangeId, username }) for concurrency disambiguation. */
const activeUnlinkedPollers = new Map<string, { rangeId: string; username: string }>()
/** In-process claim lock (instanceId → rangeId) preventing two concurrent pollers from linking one workspace. */
const activeInstanceClaims = new Map<string, string>()

function safeGetInstanceRangeLocal(instanceId: string): string | null {
  try {
    return typeof getInstanceRangeLocal === "function" ? getInstanceRangeLocal(instanceId) : null
  } catch {
    return null
  }
}

function safeGetAllInstanceRangesLocal(): Map<string, string> {
  try {
    return typeof getAllInstanceRangesLocal === "function" ? getAllInstanceRangesLocal() : new Map()
  } catch {
    return new Map()
  }
}

function claimInstanceForRange(instanceId: string, rangeId: string): boolean {
  const existingClaim = activeInstanceClaims.get(instanceId)
  if (existingClaim && existingClaim !== rangeId) return false
  const storedRange = safeGetInstanceRangeLocal(instanceId)
  if (storedRange && storedRange !== rangeId) return false
  activeInstanceClaims.set(instanceId, rangeId)
  return true
}

function releaseInstanceClaim(instanceId: string, rangeId: string): void {
  if (activeInstanceClaims.get(instanceId) === rangeId) {
    activeInstanceClaims.delete(instanceId)
  }
}

function excludedInstanceIdsForRange(rangeId: string): Set<string> {
  const excluded = new Set<string>()
  for (const [instId, ownerRange] of activeInstanceClaims) {
    if (ownerRange !== rangeId) excluded.add(instId)
  }
  for (const [instId, storedRange] of safeGetAllInstanceRangesLocal()) {
    if (storedRange !== rangeId) excluded.add(instId)
  }
  return excluded
}

function hasConcurrentPeerPoller(taskId: string, username: string): boolean {
  for (const [otherTaskId, info] of activeUnlinkedPollers) {
    if (otherTaskId !== taskId && sameLinuxUser(info.username, username)) {
      return true
    }
  }
  return false
}

async function resolveRangeNumberForLink(rangeId: string, apiKey?: string | null): Promise<number | null> {
  try {
    const src = getSourceByRangeId(rangeId)
    if (src?.rangeNumber != null) return src.rangeNumber
  } catch {
    // Minimal test fixture
  }
  const key = apiKey?.trim()
  if (!key) return null
  try {
    const res = await ludusRequest<{ rangeNumber?: unknown }>(
      `/range?rangeID=${encodeURIComponent(rangeId)}`,
      { apiKey: key, timeout: 10_000 },
    )
    const n = Number(res.data?.rangeNumber)
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

function sameLinuxUser(a: string, b: string): boolean {
  const left = a.trim().toLowerCase()
  const right = b.trim().toLowerCase()
  return left.length > 0 && left === right
}

function isResolvedOwnerName(owner: string): boolean {
  const name = owner.trim()
  return name.length > 0 && !/^\d+$/.test(name)
}

type WorkspaceOwnerGate = "allow" | "foreign" | "unresolved"

function workspaceOwnerGate(directoryOwner: string, targetUser: string, hostUser: string): WorkspaceOwnerGate {
  if (!isResolvedOwnerName(directoryOwner)) return "unresolved"
  if (sameLinuxUser(directoryOwner, hostUser) || sameLinuxUser(directoryOwner, targetUser)) return "allow"
  return "foreign"
}

export function goadCommandRunsAsHostAccount(opts: {
  sshPassword?: string | null
  impersonating: boolean
}): boolean {
  if (opts.impersonating) return false
  return !opts.sshPassword?.trim()
}

export function shouldDeferHostWorkspaceChown(opts: {
  directoryOwner: string
  targetUser: string
  hostUser: string
  hostProcessActive: boolean
}): boolean {
  if (!opts.hostProcessActive) return false
  if (sameLinuxUser(opts.targetUser, opts.hostUser)) return false
  if (!isResolvedOwnerName(opts.directoryOwner)) return true
  return sameLinuxUser(opts.directoryOwner, opts.hostUser)
}

export function setRangeHostProcessActive(instanceId: string): boolean {
  if (getRunningTasksForInstance(instanceId).length > 0) return true
  return listTasks().some((task) => task.status === "running" && !task.instanceId?.trim())
}

function hostGoadProcessActive(taskId: string, instanceId: string): boolean {
  if (getTask(taskId)?.status === "running") return true
  return setRangeHostProcessActive(instanceId)
}

/**
 * Save the instance↔range mapping as soon as a new workspace is identified.
 * The host file and chown wait for GOAD to stop writing, but the dashboard and
 * source reconciliation need this row while the install is still running.
 * A workspace owned by another account is not linked.
 */
function linkInstanceEarly(opts: {
  taskId: string
  rangeId: string
  instanceId: string
  username: string
  directoryOwner: string
}): boolean {
  const hostUser = effectivePrivilegedSshUser(getSettings().proxmoxSshUser)
  const gate = workspaceOwnerGate(opts.directoryOwner, opts.username, hostUser)
  if (gate === "foreign") return false
  if (!claimInstanceForRange(opts.instanceId, opts.rangeId)) return false
  setInstanceRangeLocal(opts.instanceId, opts.rangeId)
  updateTaskInstance(opts.taskId, opts.instanceId)
  syncHotcloneSourceInstance(opts.rangeId, opts.instanceId)
  return true
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitWhileHostGoadWrites(taskId: string, instanceId: string): Promise<void> {
  while (hostGoadProcessActive(taskId, instanceId)) {
    await sleep(POLL_MS)
  }
}

export type GoadOwnerExec = (
  command: string,
) => Promise<{ stdout: string; stderr: string; code: number }>

export type GoadDeployLinkageOpts = {
  taskId: string
  rangeId: string
  /** Linux / GOAD workspace owner (session or impersonated user). */
  username: string
  /** Optional Ludus API key to resolve PocketBase userID for range_ownership. */
  apiKey?: string | null
  /** When redeploying an existing instance. */
  instanceId?: string
  /** Snapshot of instance ids before execute started. */
  beforeInstanceIds?: Iterable<string>
  runAsOwner: GoadOwnerExec
  /** Network section the pending-network workflow merges after a successful install. */
  networkRulesJson?: string
}

export type GoadDeployLinkageResult =
  | { ok: true }
  | { ok: false; error: string; skip?: boolean; pending?: boolean; awaitingProcess?: boolean }

/** Pure helper — pick the new instance from a list (exported for tests). */
export function pickNewGoadInstanceId(
  instances: Array<{ instanceId: string; ludusRangeId?: string; ipRange?: string }>,
  opts: {
    rangeId: string
    beforeIds: Set<string>
    rangeNumber?: number | null
    taskLogText?: string | null
    excludeInstanceIds?: ReadonlySet<string>
    allowUnverifiedFallback?: boolean
  },
): string | null {
  const excluded = opts.excludeInstanceIds
  const eligible = instances.filter(
    (i) => !opts.beforeIds.has(i.instanceId) && (!excluded || !excluded.has(i.instanceId)),
  )
  const byRange = eligible.find((i) => i.ludusRangeId && i.ludusRangeId === opts.rangeId)
  if (byRange) return byRange.instanceId

  const unclaimed = eligible.filter((i) => !i.ludusRangeId || i.ludusRangeId === opts.rangeId)

  if (opts.taskLogText) {
    const byLog = unclaimed.find((i) => opts.taskLogText!.includes(i.instanceId))
    if (byLog) return byLog.instanceId
  }

  if (opts.rangeNumber != null) {
    const expectedOctet = String(opts.rangeNumber)
    const byIp = unclaimed.find((i) => i.ipRange && i.ipRange.split(".")[1] === expectedOctet)
    if (byIp) return byIp.instanceId
  }

  if (opts.allowUnverifiedFallback === false) return null
  const nonContradicting =
    opts.rangeNumber != null
      ? unclaimed.filter((i) => !i.ipRange || i.ipRange.split(".")[1] === String(opts.rangeNumber))
      : unclaimed
  return nonContradicting[0]?.instanceId ?? null
}

export async function finalizeGoadDeployLinkage(opts: {
  taskId: string
  rangeId: string
  instanceId: string
  username: string
  apiKey?: string | null
  runAsOwner: GoadOwnerExec
  /** Linux owner of the workspace directory (from the host account's instance list). */
  directoryOwner: string
  hostProcessActive?: boolean
}): Promise<GoadDeployLinkageResult> {
  const { taskId, rangeId, instanceId, username, apiKey, runAsOwner, directoryOwner } = opts
  const settings = getSettings()
  const rootCreds = rootPasswordCredsIfSet(settings)
  const ownerLinux = username.trim()
  const hostUser = effectivePrivilegedSshUser(settings.proxmoxSshUser)
  const gate = workspaceOwnerGate(directoryOwner, ownerLinux, hostUser)

  if (gate === "unresolved") {
    return { ok: false, error: "Workspace owner is unresolved", pending: true }
  }
  if (gate === "foreign") {
    return { ok: false, error: `Workspace is owned by ${directoryOwner.trim()}`, skip: true }
  }
  if (
    shouldDeferHostWorkspaceChown({
      directoryOwner,
      targetUser: ownerLinux,
      hostUser,
      hostProcessActive: opts.hostProcessActive === true,
    })
  ) {
    return {
      ok: false,
      error: "Host GOAD process is still writing the workspace",
      pending: true,
      awaitingProcess: true,
    }
  }

  if (ownerLinux && ownerLinux.toLowerCase() !== "root") {
    try {
      await chownGoadInstance(instanceId, ownerLinux, rootCreds)
    } catch (err) {
      const error = (err as Error).message
      console.warn("[goad-deploy-link] chownGoadInstance:", error)
      return { ok: false, error }
    }
  }

  try {
    await writeGoadRangeId(instanceId, rangeId, runAsOwner)
  } catch (err) {
    const error = (err as Error).message
    console.warn("[goad-deploy-link] writeGoadRangeId:", error)
    return { ok: false, error }
  }

  setInstanceRangeLocal(instanceId, rangeId)
  updateTaskInstance(taskId, instanceId)
  syncHotcloneSourceInstance(rangeId, instanceId)

  if (apiKey?.trim()) {
    try {
      const who = await ludusRequest<unknown>("/user", { apiKey: apiKey.trim() })
      const caller = ludusCallerFromGetUser(who.data, ownerLinux)
      if (caller?.userId) {
        setOwnership(rangeId, caller.userId, ownerLinux || "goad-deploy-link")
      }
    } catch (err) {
      console.warn("[goad-deploy-link] setOwnership:", (err as Error).message)
    }
  }

  return { ok: true }
}

/**
 * Register handoff + background poll (or immediate finalize when instanceId known).
 * Fire-and-forget from /api/goad/execute — never blocks the SSE stream.
 */
export function scheduleGoadDeployLinkage(opts: GoadDeployLinkageOpts): { handoffId: string } {
  const rangeId = opts.rangeId.trim()
  const username = opts.username.trim()
  const handoff = createDeployHandoff({
    rangeId,
    instanceId: opts.instanceId,
    username,
    networkRulesJson: opts.networkRulesJson,
  })
  linkHandoffToTask(handoff.id, opts.taskId)

  if (opts.instanceId?.trim()) {
    const instanceId = opts.instanceId.trim()
    void (async () => {
      const rootCreds = rootPasswordCredsIfSet(getSettings())
      let deadline = Date.now() + POLL_MAX_MS
      try {
        while (true) {
          const listed = await listGoadInstances(rootCreds)
          const directoryOwner =
            listed.find((i) => i.instanceId === instanceId)?.ownerUserId?.trim() ?? ""
          linkInstanceEarly({
            taskId: opts.taskId,
            rangeId,
            instanceId,
            username,
            directoryOwner,
          })
          const linked = await finalizeGoadDeployLinkage({
            taskId: opts.taskId,
            rangeId,
            instanceId,
            username,
            apiKey: opts.apiKey,
            runAsOwner: opts.runAsOwner,
            directoryOwner,
            hostProcessActive: hostGoadProcessActive(opts.taskId, instanceId),
          })
          if (linked.ok) return
          if (linked.awaitingProcess) {
            await waitWhileHostGoadWrites(opts.taskId, instanceId)
            deadline = Date.now() + POLL_MAX_MS
            continue
          }
          if (!linked.pending) {
            console.warn("[goad-deploy-link] finalize known instance:", linked.error)
            return
          }
          if (Date.now() >= deadline) break
          await sleep(POLL_MS)
        }
        console.warn(
          `[goad-deploy-link] timed out waiting for workspace owner (task=${opts.taskId} range=${rangeId} instance=${instanceId})`,
        )
      } catch (err) {
        console.error("[goad-deploy-link] finalize known instance:", err)
      } finally {
        releaseInstanceClaim(instanceId, rangeId)
      }
    })()
    return { handoffId: handoff.id }
  }

  const beforeIds = new Set(
    [...(opts.beforeInstanceIds || [])].map((id) => id.trim()).filter(Boolean),
  )
  activeUnlinkedPollers.set(opts.taskId, { rangeId, username })

  void (async () => {
    const settings = getSettings()
    const rootCreds = rootPasswordCredsIfSet(settings)
    let deadline = Date.now() + POLL_MAX_MS
    let heldId: string | null = null
    let claimedId: string | null = null
    let rangeNumber: number | null | undefined = undefined
    try {
      while (true) {
        if (!heldId && Date.now() >= deadline) break
        if (!heldId) await sleep(POLL_MS)
        try {
          if (rangeNumber === undefined) {
            rangeNumber = await resolveRangeNumberForLink(rangeId, opts.apiKey)
          }
          const instances = await listGoadInstances(rootCreds)
          const taskLines = getTask(opts.taskId)?.lines
          const taskLogText = Array.isArray(taskLines) && taskLines.length > 0 ? taskLines.join("\n") : null
          const newId: string | null =
            heldId ??
            pickNewGoadInstanceId(instances, {
              rangeId,
              beforeIds,
              rangeNumber,
              taskLogText,
              excludeInstanceIds: excludedInstanceIdsForRange(rangeId),
              allowUnverifiedFallback: !hasConcurrentPeerPoller(opts.taskId, username),
            })
          if (!newId) continue
          const directoryOwner =
            instances.find((i) => i.instanceId === newId)?.ownerUserId?.trim() ?? ""
          const claimed = linkInstanceEarly({
            taskId: opts.taskId,
            rangeId,
            instanceId: newId,
            username,
            directoryOwner,
          })
          if (!claimed) {
            if (!heldId) beforeIds.add(newId)
            heldId = null
            continue
          }
          claimedId = newId
          const linked = await finalizeGoadDeployLinkage({
            taskId: opts.taskId,
            rangeId,
            instanceId: newId,
            username,
            apiKey: opts.apiKey,
            runAsOwner: opts.runAsOwner,
            directoryOwner,
            hostProcessActive: hostGoadProcessActive(opts.taskId, newId),
          })
          if (linked.ok) return
          if (linked.awaitingProcess) {
            heldId = newId
            await waitWhileHostGoadWrites(opts.taskId, newId)
            deadline = Date.now() + POLL_MAX_MS
            continue
          }
          releaseInstanceClaim(newId, rangeId)
          claimedId = null
          heldId = null
          if (linked.pending) continue
          if (linked.skip) {
            beforeIds.add(newId)
            continue
          }
          console.warn("[goad-deploy-link] finalize:", linked.error)
          return
        } catch (err) {
          console.warn("[goad-deploy-link] poll:", (err as Error).message)
          if (heldId) await sleep(POLL_MS)
        }
      }
      console.warn(
        `[goad-deploy-link] timed out waiting for GOAD instance (task=${opts.taskId} range=${rangeId})`,
      )
    } finally {
      activeUnlinkedPollers.delete(opts.taskId)
      if (claimedId) releaseInstanceClaim(claimedId, rangeId)
      if (heldId) releaseInstanceClaim(heldId, rangeId)
    }
  })()

  return { handoffId: handoff.id }
}
