/**
 * After a GOAD deploy-class SSH task completes successfully, consume any wizard
 * pending-network snapshot and apply it + trigger Ludus `network` tag deploy.
 * Runs in-process on the server so users do not need to keep the instance page open.
 */

import { getInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { clearHandoffNetworkRules, getHandoffByTaskId } from "@/lib/goad/goad-deploy-handoff-store"
import {
  setTaskHasNetworkRules,
  updateTaskPhase,
  type TaskStatus,
} from "@/lib/goad/goad-task-store"
import { reconcilePbAfterFollowOnLudusDeploy } from "@/lib/goad/goad-ludus-reconcile"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { getProxyLudusTimeoutMs } from "@/lib/lux/proxy-ludus-timeout"
import { mergeNetworkSection, networkSectionEqual } from "@/lib/range/network-rules"
import { insertLuxDeployTagRun, updateLuxDeployTagRunLudusLogId } from "@/lib/logs/range-log-markers-store"
import { correlateLudusLogIdAfterRangeAction } from "@/lib/range/range-ludus-log-correlate"
import { filterLudusDeployTags } from "@/lib/ludus/ludus-deploy-tags"
import { getSettings } from "@/lib/settings/settings-store"
import { LUDUS_WAIT_ABSOLUTE_MAX_MS, waitUntilLudusRangeNotDeploying } from "@/lib/range/wait-ludus-range-state"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { waitForNetworkTagDeployCompletion } from "@/lib/range/wait-lux-network-tag-deploy"
import {
  claimPendingNetworkEnvelope,
  pendingNetworkGeneration,
  returnPendingNetworkSnapshot,
  startPendingNetworkGeneration,
} from "@/lib/goad/goad-pending-network-fs"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { writeAppLog } from "@/lib/logs/app-log"
import { sameOperator } from "@/lib/users/operator-name"
import type { RangeObject } from "@/lib/core/types"

function parseSnapshotJson(json: string | undefined): Record<string, unknown> | null {
  if (!json?.trim()) return null
  try {
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Same predicate as `isDeployActionCommand` in goad-instance-tab-utils (lib must not import components). */
function isDeployClassGoadCommand(command: string): boolean {
  return /;\s*(provide|install|install_extension|provision_lab)\b/.test(command)
}

function buildLudusUserUrl(ludusPath: string): string {
  const settings = getSettings()
  const baseUrl = settings.ludusUrl.replace(/\/$/, "").trim()
  const apiPath = ludusPath.startsWith("/api/v2") ? ludusPath : `/api/v2${ludusPath}`
  return `${baseUrl}${apiPath}`
}

async function putRangeConfigYaml(
  apiKey: string,
  yaml: string,
  rangeId: string,
): Promise<{ ok: boolean; error?: string }> {
  const ludusPath = `/range/config?rangeID=${encodeURIComponent(rangeId)}`
  const formData = new FormData()
  formData.append("file", new Blob([yaml], { type: "application/x-yaml" }), "range-config.yml")
  try {
    const res = await ludusFetch(buildLudusUserUrl(ludusPath), {
      method: "PUT",
      headers: { "X-API-KEY": apiKey },
      body: formData,
      cache: "no-store",
    })
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    if (!res.ok) {
      return { ok: false, error: data?.error || `HTTP ${res.status}` }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function runAfterGoadTaskCompleteIfNeeded(args: {
  taskId: string
  command: string
  exitCode: number
  status: TaskStatus
  instanceId?: string
  username?: string
  ludusApiKey?: string
  /** Only `true` allows skipping the network run when the config already matches. */
  deployCoversNetwork?: boolean
}): Promise<void> {
  const { taskId, command, exitCode, status, instanceId, username, ludusApiKey } = args
  if (status !== "completed" || exitCode !== 0) return
  if (!instanceId) return
  if (!isDeployClassGoadCommand(command)) return
  // Rules are applied with the task owner's key, so they must be that owner's rules.
  const taskOwner = username?.trim()
  if (!taskOwner) return

  // Prefer in-memory apiKey, fall back to the persisted handoff record so
  // the workflow survives a container restart between task start and completion.
  let key = ludusApiKey?.trim()
  if (!key) {
    const { resolveTaskLudusApiKey } = await import("@/lib/goad/goad-task-store")
    key = resolveTaskLudusApiKey(taskId)
  }

  const linked = getHandoffByTaskId(taskId)
  const handoff = linked && sameOperator(linked.username, taskOwner) ? linked : null
  const rangeId = handoff?.rangeId?.trim() || getInstanceRangeLocal(instanceId)?.trim()

  if (!key) return
  if (!rangeId) return

  // Atomically claim the snapshot via renameSync so concurrent workers or the
  // [id] page wizard effect never double-consume the same pending-network file.
  const envelope = claimPendingNetworkEnvelope(instanceId)
  let snapshot: Record<string, unknown> | null
  if (envelope) {
    if (!sameOperator(envelope.username, taskOwner)) {
      writeAppLog({
        category: "app",
        event: "pending_network_owner_mismatch",
        outcome: "blocked",
        username: taskOwner,
        detail: `instanceId=${instanceId} taskId=${taskId} snapshotOwner=${envelope.username ?? "none"}`,
        level: "warn",
      })
      return
    }
    snapshot = envelope.snapshot
  } else {
    snapshot = parseSnapshotJson(handoff?.networkRulesJson)
  }
  if (!snapshot) return
  // Rules taken from the handoff row had no file, so nothing marked them as the newest yet.
  const generation = envelope ? pendingNetworkGeneration(instanceId) : startPendingNetworkGeneration(instanceId)
  clearHandoffNetworkRules({ instanceId, username: taskOwner, taskId })

  setTaskHasNetworkRules(taskId, true)
  updateTaskPhase(taskId, "network-deploy")

  // Set once Ludus accepted the deploy, or none is needed. Until then a failure puts the rules back.
  let applied = false
  let problem = "Ludus did not accept the network deploy"
  try {
    const cfg = await ludusRequest<{ result: string }>(
      `/range/config?rangeID=${encodeURIComponent(rangeId)}`,
      { apiKey: key, timeout: getProxyLudusTimeoutMs("/range/config", "GET") },
    )
    const yaml = cfg.data?.result
    if (cfg.error || !yaml) {
      problem = `could not read the range config: ${cfg.error || "empty answer"}`
      return
    }
    const configMatches = networkSectionEqual(yaml, snapshot)
    // A matching config only proves the rules were saved. They reached the
    // router only if the deploy that just finished ran the `network` tag.
    if (configMatches && args.deployCoversNetwork === true) {
      applied = true
      return
    }
    if (!configMatches) {
      const merged = mergeNetworkSection(yaml, snapshot)
      const put = await putRangeConfigYaml(key, merged, rangeId)
      if (!put.ok) {
        problem = `could not save the range config: ${put.error}`
        return
      }
    }

    await waitUntilLudusRangeNotDeploying(
      () =>
        ludusRequest<RangeObject>(`/range?rangeID=${encodeURIComponent(rangeId)}`, {
          apiKey: key,
          timeout: 45_000,
        }),
      { pollMs: 5_000, absoluteMaxMs: LUDUS_WAIT_ABSOLUTE_MAX_MS },
    )

    await ensureRangeDeployHostPatches({ tags: "network" })

    for (let attempt = 0; attempt < 3; attempt++) {
      const { assertRouterTemplateReady } = await import("@/lib/ludus/ludus-router-template-assert")
      const router = await assertRouterTemplateReady(key)
      if (!router.ok) {
        problem = `the router template is not ready: ${router.error}`
        return
      }
      const tagRunAt = Date.now()
      const dep = await ludusRequest<unknown>(`/range/deploy?rangeID=${encodeURIComponent(rangeId)}`, {
        method: "POST",
        apiKey: key,
        body: { tags: "network" },
        timeout: getProxyLudusTimeoutMs("/range/deploy", "POST"),
      })
      if (dep.error) problem = `Ludus refused the network deploy: ${dep.error}`
      if (!dep.error) {
        applied = true
        const tags = filterLudusDeployTags(["network"])
        const tagsCsv = tags.join(",")
        const runId = insertLuxDeployTagRun({
          rangeId,
          username: username?.trim() || "unknown",
          tagsCsv,
          requestedAt: tagRunAt,
        })
        void (async () => {
          const ludusLogId = await correlateLudusLogIdAfterRangeAction({
            rangeId,
            apiKey: key,
            requestedAtMs: tagRunAt,
          })
          if (ludusLogId) updateLuxDeployTagRunLudusLogId(runId, ludusLogId)
        })()

        const nw = await waitForNetworkTagDeployCompletion({
          rangeId,
          requestedAtMs: tagRunAt,
          fetchHistory: async () => {
            const h = await ludusRequest<unknown>(
              `/range/logs/history?rangeID=${encodeURIComponent(rangeId)}`,
              { apiKey: key, timeout: 25_000 },
            )
            return { data: h.data, error: h.error, status: h.status }
          },
          fetchStatus: () =>
            ludusRequest<RangeObject>(`/range?rangeID=${encodeURIComponent(rangeId)}`, {
              apiKey: key,
              timeout: 45_000,
            }),
          pollMs: 5_000,
          absoluteMaxMs: LUDUS_WAIT_ABSOLUTE_MAX_MS,
        })
        if (!nw.ok) {
          console.warn("[pending-network-workflow] network tag wait:", nw.via, nw.detail)
        }
        await reconcilePbAfterFollowOnLudusDeploy(rangeId, key)
        break
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 2000))
    }
  } catch (err) {
    console.error("[pending-network-workflow] error:", err)
    problem = err instanceof Error ? err.message : String(err)
  } finally {
    if (!applied) {
      let kept = false
      try {
        kept = returnPendingNetworkSnapshot(instanceId, snapshot, taskOwner, generation)
      } catch (err) {
        console.error("[pending-network-workflow] could not keep the rules:", err)
      }
      writeAppLog({
        category: "app",
        event: "pending_network_not_applied",
        outcome: "failure",
        username: taskOwner,
        detail: `instanceId=${instanceId} taskId=${taskId} ${kept ? "rules kept for the next try" : "rules not kept"}: ${problem}`,
        level: "warn",
      })
    }
    updateTaskPhase(taskId, null)
  }
}
