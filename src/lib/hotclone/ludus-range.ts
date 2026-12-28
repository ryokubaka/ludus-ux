/**
 * Server-side Ludus range calls for Hot Clone jobs. They use `ludusRequest`, never `/api/proxy`
 * (spec §3.4, §8.8), so the mutation guard never blocks a Hot Clone workflow's own call.
 */
import "server-only"
import { bustAdminCache } from "@/lib/admin/admin-data"
import type { RangeObject } from "@/lib/core/types"
import { HotcloneError } from "@/lib/hotclone/errors"
import { insertLuxDeployTagRun, updateLuxDeployTagRunLudusLogId } from "@/lib/logs/range-log-markers-store"
import { ludusRangeCreateApiKey, ludusRequest } from "@/lib/ludus/ludus-client"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { correlateLudusLogIdAfterRangeAction } from "@/lib/range/range-ludus-log-correlate"
import { removeOwnership, setOwnership } from "@/lib/range/range-ownership-store"
import { getSettings } from "@/lib/settings/settings-store"

/** A Ludus call failed. `ludusStatus` is the HTTP status Ludus answered (0 when unreachable). */
export class LudusRangeError extends HotcloneError {
  constructor(message: string, readonly ludusStatus: number) {
    super("ludus_error", message)
    this.name = "LudusRangeError"
  }
}

export function isLudusNotFound(err: unknown): boolean {
  return err instanceof LudusRangeError && err.ludusStatus === 404
}

/** Poll intervals. Tests shorten them. */
export const ludusRangeTiming = {
  pollMs: 10_000,
  /** A terminal state read this soon after the deploy request may still be the previous run. */
  settleGraceMs: 60_000,
  /** `waitRangeSettled` gives up after this long. */
  settleMaxMs: 6 * 60 * 60 * 1000,
  deleteMaxMs: 20 * 60 * 1000,
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function rangeQuery(rangeId: string): string {
  return `rangeID=${encodeURIComponent(rangeId)}`
}

function fail(what: string, res: { error?: string; status: number }): never {
  const detail = (res.error || `HTTP ${res.status}`).slice(0, 300)
  throw new LudusRangeError(`${what}: ${detail}`, res.status)
}

/**
 * `/ranges/assign` is admin-only. A `ROOT.` key cannot call it, and neither can
 * the `hotclone` owner key. Prefer the signed-in admin key when the job stored
 * one; otherwise use `apiKey` only when that caller is a Ludus admin.
 */
function rangeAssignApiKey(adminApiKey: string | undefined, ownerApiKey: string, ownerIsAdmin: boolean): string {
  const admin = (adminApiKey ?? "").trim()
  if (admin) return admin
  if (ownerIsAdmin) return ownerApiKey.trim()
  return ""
}

/**
 * Creates `rangeId` and assigns it to the Ludus user behind `apiKey` (matched by
 * `ownerHint`). The user ID comes from `GET /user`, never from client input.
 */
export async function createRangeForOwner(args: {
  apiKey: string
  adminApiKey?: string
  rangeId: string
  name: string
  description?: string
  ownerHint: string
  assignedBy: string
}): Promise<{ userId: string; rangeNumber: number }> {
  const who = await ludusRequest<unknown>("/user", { apiKey: args.apiKey })
  if (who.error || who.status !== 200) fail("Ludus GET /user failed", who)
  const caller = ludusCallerFromGetUser(who.data, args.ownerHint)
  if (!caller?.userId) {
    throw new LudusRangeError(`Ludus has no user record for ${args.ownerHint}.`, who.status)
  }
  const userId = caller.userId

  const createKey = ludusRangeCreateApiKey(args.apiKey, getSettings().rootApiKey)
  const created = await ludusRequest<Record<string, unknown>>("/ranges/create", {
    method: "POST",
    apiKey: createKey,
    useAdminEndpoint: true,
    body: {
      rangeID: args.rangeId,
      name: args.name,
      ...(args.description ? { description: args.description } : {}),
      userID: [userId],
    },
  })
  if (created.error) {
    if (created.status === 409 || /exist/i.test(created.error)) {
      throw new HotcloneError("target_exists", `Range ${args.rangeId} already exists.`)
    }
    fail("Ludus could not create the range", created)
  }

  const assignKey = rangeAssignApiKey(args.adminApiKey, args.apiKey, caller.user.isAdmin === true)
  if (!assignKey) {
    console.warn(
      `[ludus-range] assign ${args.rangeId} to ${userId} skipped: /ranges/assign needs an admin API key`,
    )
  } else {
    const assigned = await ludusRequest(
      `/ranges/assign/${encodeURIComponent(userId)}/${encodeURIComponent(args.rangeId)}`,
      { method: "POST", apiKey: assignKey },
    )
    const alreadyOwned = typeof assigned.error === "string" && /already has access/i.test(assigned.error)
    if (assigned.error && !alreadyOwned) {
      // `/ranges/create` already grants the `userID` list access. Keep the
      // ownership row even when Ludus refuses the redundant assign call.
      console.warn(
        `[ludus-range] assign ${args.rangeId} to ${userId} failed: ${assigned.error.slice(0, 200)}`,
      )
    }
  }
  setOwnership(args.rangeId, userId, args.assignedBy)
  revalidateLudusResource("ranges")
  bustAdminCache()

  let rangeNumber = Number((created.data as { rangeNumber?: unknown } | undefined)?.rangeNumber)
  if (!Number.isInteger(rangeNumber) || rangeNumber <= 0) {
    rangeNumber = (await getRange(args.apiKey, args.rangeId)).rangeNumber
  }
  return { userId, rangeNumber }
}

export async function getRange(apiKey: string, rangeId: string): Promise<RangeObject> {
  const res = await ludusRequest<RangeObject>(`/range?${rangeQuery(rangeId)}`, { apiKey, timeout: 45_000 })
  if (res.error || res.status >= 400 || !res.data || typeof res.data !== "object") {
    fail(`Ludus could not read range ${rangeId}`, res)
  }
  const range = res.data as RangeObject
  if (!Array.isArray(range.VMs)) range.VMs = Array.isArray(range.vms) ? range.vms : []
  return range
}

/** True when the caller's key can read `rangeId`. A 404 or 403 is false; other failures throw. */
export async function rangeExists(apiKey: string, rangeId: string): Promise<boolean> {
  const res = await ludusRequest<RangeObject>(`/range?${rangeQuery(rangeId)}`, { apiKey, timeout: 45_000 })
  if (res.status === 200 && res.data) return true
  if (res.status === 404 || res.status === 403 || res.status === 400) return false
  fail(`Ludus could not read range ${rangeId}`, res)
}

export async function getRangeConfigYaml(apiKey: string, rangeId: string): Promise<string> {
  const res = await ludusRequest<unknown>(`/range/config?${rangeQuery(rangeId)}`, { apiKey, timeout: 45_000 })
  if (res.error || res.status >= 400) fail(`Ludus could not read the config of ${rangeId}`, res)
  const data = res.data
  if (typeof data === "string") return data
  if (data && typeof data === "object" && typeof (data as { result?: unknown }).result === "string") {
    return (data as { result: string }).result
  }
  throw new LudusRangeError(`Ludus returned no config for ${rangeId}.`, res.status)
}

/** `PUT /range/config` as a multipart upload with `force=true` (the shape the Ludus v2 API takes). */
export async function putRangeConfigYaml(apiKey: string, rangeId: string, yaml: string): Promise<void> {
  const base = getSettings().ludusUrl.trim().replace(/\/$/, "")
  if (!base) throw new LudusRangeError("The Ludus API URL is not set.", 0)
  const form = new FormData()
  form.append("file", new Blob([yaml], { type: "application/x-yaml" }), "range-config.yml")
  form.append("force", "true")
  let response: Response
  try {
    response = await ludusFetch(`${base}/api/v2/range/config?${rangeQuery(rangeId)}`, {
      method: "PUT",
      headers: { "X-API-KEY": apiKey },
      body: form,
      cache: "no-store",
    })
  } catch (err) {
    throw new LudusRangeError(`Ludus could not save the config of ${rangeId}: ${(err as Error).message}`, 0)
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    fail(`Ludus could not save the config of ${rangeId}`, { error: body?.error, status: response.status })
  }
}

/** `tags` null is a full deploy. A tag deploy is recorded for Range Logs like a browser tag deploy. */
export async function deployRange(apiKey: string, rangeId: string, tags: string | null, username: string): Promise<{ requestedAt: number }> {
  const requestedAt = Date.now()
  const res = await ludusRequest<unknown>(`/range/deploy?${rangeQuery(rangeId)}`, {
    method: "POST",
    apiKey,
    body: tags ? { tags } : undefined,
    timeout: 120_000,
  })
  if (res.error || res.status >= 400) fail(`Ludus could not start a deploy of ${rangeId}`, res)
  if (tags) {
    const runId = insertLuxDeployTagRun({ rangeId, username: username.trim() || "unknown", tagsCsv: tags, requestedAt })
    void correlateLudusLogIdAfterRangeAction({ rangeId, apiKey, requestedAtMs: requestedAt })
      .then((logId) => {
        if (logId) updateLuxDeployTagRunLudusLogId(runId, logId)
      })
      .catch(() => {})
  }
  return { requestedAt }
}

const IN_FLIGHT = new Set(["DEPLOYING", "WAITING"])

/**
 * Polls `GET /range` until the deploy requested at `requestedAt` ends.
 * A terminal state counts once the range was seen in flight, once
 * `lastDeployment` is after the request, or after a grace period.
 */
export async function waitRangeSettled(
  apiKey: string,
  rangeId: string,
  opts: { requestedAt: number; cancelled?: () => boolean; onPoll?: (state: string) => void },
): Promise<"SUCCESS" | "ERROR" | "ABORTED" | "TIMEOUT"> {
  const started = Date.now()
  let sawInFlight = false
  while (Date.now() - started < ludusRangeTiming.settleMaxMs) {
    if (opts.cancelled?.()) return "ABORTED"
    const res = await ludusRequest<RangeObject>(`/range?${rangeQuery(rangeId)}`, { apiKey, timeout: 45_000 })
    const state = String(res.data?.rangeState ?? "").trim().toUpperCase()
    if (state) opts.onPoll?.(state)
    if (IN_FLIGHT.has(state)) {
      sawInFlight = true
    } else if (state) {
      const last = Date.parse(String(res.data?.lastDeployment ?? ""))
      const fresh =
        sawInFlight ||
        (Number.isFinite(last) && last >= opts.requestedAt - 5_000) ||
        Date.now() - opts.requestedAt >= ludusRangeTiming.settleGraceMs
      if (fresh) {
        if (state === "SUCCESS") return "SUCCESS"
        if (state === "ABORTED") return "ABORTED"
        return "ERROR"
      }
    }
    await sleep(ludusRangeTiming.pollMs)
  }
  return "TIMEOUT"
}

const ANSI_ESCAPE = /\x1b\[[0-9;]*[A-Za-z]/g
const ANSIBLE_FAILURE = /^(?:fatal|failed): \[|\b(?:ERROR|FAILED|UNREACHABLE)!/
const LOOSE_ERROR = /\bfatal\b|^"?(?:msg|stderr)"?\s*:/i
const ANSIBLE_DETAIL = /^"?(?:msg|stderr)"?\s*:/i
const RECAP_FAILURE = /\b(?:unreachable|failed)=[1-9]/

/**
 * Index of the last task failure Ansible did not ignore, or -1. Ansible keeps
 * going for the other hosts after one fails, so this can be hundreds of lines
 * before the end. `...ignoring` is printed after the failure it belongs to.
 */
function lastAnsibleFailure(lines: string[]): number {
  let ignored = false
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line === "...ignoring") ignored = true
    else if (/^(?:TASK|PLAY) \[/.test(line)) ignored = false
    else if (ANSIBLE_FAILURE.test(line)) {
      if (!ignored) return i
      ignored = false
    }
  }
  return -1
}

/**
 * The last lines of a deploy log and one line that says why it failed. The
 * failure comes first in `lines` when it is further back than the tail.
 */
export function extractLudusLogFailureTail(
  rawText: string,
  maxLines = 20,
): { lines: string[]; summary: string | null } {
  const cleaned = rawText
    .replace(ANSI_ESCAPE, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  if (cleaned.length === 0) return { lines: [], summary: null }
  const tail = cleaned.slice(-Math.max(1, maxLines))
  const at = lastAnsibleFailure(cleaned)
  if (at >= 0) {
    let summary = cleaned[at]!.trim()
    // The YAML log format puts the message on a later line.
    if (/=>\s*\{?$/.test(summary)) {
      const detail = cleaned.slice(at + 1, at + 11).find((line) => ANSIBLE_DETAIL.test(line.trim()))
      if (detail) summary = `${summary} ${detail.trim()}`
    }
    const inTail = at >= cleaned.length - tail.length
    return { lines: inTail ? tail : [summary, ...tail], summary: summary.slice(0, 240) }
  }
  const trimmed = tail.map((line) => line.trim())
  const summary =
    trimmed.findLast((line) => LOOSE_ERROR.test(line) && !/^fatal: \[/.test(line)) ??
    trimmed.findLast((line) => RECAP_FAILURE.test(line)) ??
    trimmed[trimmed.length - 1]!
  return { lines: tail, summary: summary.slice(0, 240) }
}

/**
 * Best-effort read of the tail of `GET /range/logs?rangeID=…` before rollback deletes the range.
 * Never throws so callers can always proceed with cleanup.
 */
export async function readRangeLogsTail(
  apiKey: string,
  rangeId: string,
  maxLines = 20,
): Promise<{ lines: string[]; summary: string | null }> {
  try {
    const res = await ludusRequest<unknown>(`/range/logs?${rangeQuery(rangeId)}`, {
      apiKey,
      timeout: 15_000,
    })
    if (res.error || res.status >= 400 || res.data == null) return { lines: [], summary: null }
    const raw =
      typeof res.data === "string"
        ? res.data
        : typeof (res.data as { result?: unknown }).result === "string"
          ? (res.data as { result: string }).result
          : ""
    return extractLudusLogFailureTail(raw, maxLines)
  } catch {
    return { lines: [], summary: null }
  }
}

/** Powers every VM in the range on or off. */
export async function powerRange(apiKey: string, rangeId: string, on: boolean): Promise<void> {
  const range = await getRange(apiKey, rangeId)
  const machines = range.VMs.map((vm) => vm.name || vm.vmName || "").filter(Boolean)
  if (machines.length === 0) return
  const res = await ludusRequest(`/range/${on ? "poweron" : "poweroff"}?${rangeQuery(rangeId)}`, {
    method: "PUT",
    apiKey,
    body: { machines },
    timeout: 120_000,
  })
  if (res.error || res.status >= 400) fail(`Ludus could not power ${on ? "on" : "off"} ${rangeId}`, res)
}

/**
 * `DELETE /range?rangeID=…&force=true`, then waits until the range is gone. A 404 counts as done.
 * The wait for an in-flight run is long enough for the ID or the pool to change, so `confirm` runs
 * after it, right before the delete, and throws to stop it. Use `deleteClaimedRange` in destroy-gate.ts.
 */
export async function deleteRangeAndWait(
  apiKey: string,
  rangeId: string,
  opts: { confirm: (range: RangeObject) => Promise<void> },
): Promise<void> {
  const deadline = Date.now() + ludusRangeTiming.deleteMaxMs
  // A destroy or deploy in flight must finish before Ludus accepts the delete.
  for (;;) {
    const res = await ludusRequest<RangeObject>(`/range?${rangeQuery(rangeId)}`, { apiKey, timeout: 45_000 })
    if (res.status === 404) {
      removeOwnership(rangeId)
      return
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      fail(`Ludus could not read range ${rangeId}`, res)
    }
    // An answer without a state does not say that the range is idle.
    const state = res.error || res.status >= 400 ? "" : String(res.data?.rangeState ?? "").trim().toUpperCase()
    if (state && state !== "DESTROYING" && !IN_FLIGHT.has(state)) break
    if (Date.now() >= deadline) {
      throw new LudusRangeError(`Range ${rangeId} is ${state || "in an unknown state"}, so it was not deleted.`, 0)
    }
    await sleep(ludusRangeTiming.pollMs)
  }

  await opts.confirm(await getRange(apiKey, rangeId))
  const del = await ludusRequest(`/range?${rangeQuery(rangeId)}&force=true`, { method: "DELETE", apiKey, timeout: 120_000 })
  if (del.status !== 404 && (del.error || del.status >= 400)) fail(`Ludus could not delete ${rangeId}`, del)

  let gone = del.status === 404
  while (!gone && Date.now() < deadline) {
    const res = await ludusRequest<RangeObject>(`/range?${rangeQuery(rangeId)}`, { apiKey, timeout: 45_000 })
    if (res.status === 404) gone = true
    else await sleep(ludusRangeTiming.pollMs)
  }
  if (!gone) throw new LudusRangeError(`Range ${rangeId} is still listed after the delete.`, 0)
  removeOwnership(rangeId)
  revalidateLudusResource("ranges")
  bustAdminCache()
}

/**
 * `DELETE /range/{rangeID}/vms`, then polls `GET /range` until Ludus finishes
 * destroying non-router VMs while preserving the range itself. A 404 counts as done.
 * `confirm` sees the range as read right before the delete and throws to stop it.
 */
export async function deleteRangeVmsAndWait(
  apiKey: string,
  rangeId: string,
  opts: { confirm: (range: RangeObject) => Promise<void>; onPoll?: (remaining: number, state: string) => void },
): Promise<void> {
  try {
    await opts.confirm(await getRange(apiKey, rangeId))
  } catch (err) {
    if (isLudusNotFound(err)) return
    throw err
  }
  const deadline = Date.now() + ludusRangeTiming.deleteMaxMs
  const del = await ludusRequest(`/range/${encodeURIComponent(rangeId)}/vms`, {
    method: "DELETE",
    apiKey,
    timeout: 120_000,
  })
  if (del.status !== 404 && (del.error || del.status >= 400)) {
    fail(`Ludus could not destroy VMs in ${rangeId}`, del)
  }

  if (del.status !== 404) {
    let remaining = 0
    let lastState = ""
    let settled = false
    while (Date.now() < deadline) {
      const res = await ludusRequest<RangeObject>(`/range?${rangeQuery(rangeId)}`, { apiKey, timeout: 45_000 })
      if (res.status === 404) {
        settled = true
        break
      }
      if (res.error || res.status >= 400) {
        fail(`Ludus could not read range ${rangeId} while waiting for VM teardown`, res)
      }
      const state = String(res.data?.rangeState ?? "").trim().toUpperCase()
      lastState = state
      const vms = Array.isArray(res.data?.VMs)
        ? res.data.VMs
        : Array.isArray(res.data?.vms)
          ? res.data.vms
          : []
      const nonRouter = vms.filter((vm) => !isLudusRangeRouterVmName(vm.name || vm.vmName))
      const routerCount = vms.length - nonRouter.length
      const counted = typeof res.data?.numberOfVMs === "number" ? res.data.numberOfVMs : vms.length
      const extraCounted = counted > vms.length ? Math.max(0, counted - routerCount) : 0
      remaining = Math.max(nonRouter.length, extraCounted)
      opts.onPoll?.(remaining, state)
      if (state !== "DESTROYING" && !IN_FLIGHT.has(state) && remaining === 0) {
        settled = true
        break
      }
      await sleep(ludusRangeTiming.pollMs)
    }
    if (!settled) {
      throw new LudusRangeError(
        remaining > 0
          ? `Range ${rangeId} still has ${remaining} VM(s) after waiting for VM teardown.`
          : `Range ${rangeId} is still ${lastState || "busy"} after waiting for VM teardown.`,
        0,
      )
    }
  }

  revalidateLudusResource("ranges")
  bustAdminCache()
}
