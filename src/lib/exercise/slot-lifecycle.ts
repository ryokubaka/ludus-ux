import "server-only"

import type { RangeObject, VMObject } from "@/lib/core/types"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { ludusBlueprintApiPath } from "@/lib/ludus/ludus-blueprint-proxy-path"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import {
  ludusSnapshotByNameBody,
  ludusSnapshotCreateBody,
} from "@/lib/ludus/ludus-snapshot-payload"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { setOwnership } from "@/lib/range/range-ownership-store"
import { substituteRangeIdInConfig } from "@/lib/templates/range-config-templates"
import { startHotcloneDeploy } from "@/lib/hotclone/deploy-service"
import { getRange, rangeExists } from "@/lib/hotclone/ludus-range"
import { getJob } from "@/lib/hotclone/store"
import { isTerminalJobStatus } from "@/lib/hotclone/job-stream-parse"
import { resolveExerciseLudusApiKey, resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { calderaKillAllOperations } from "@/lib/exercise/caldera-client"
import {
  listExerciseVms,
  updateExerciseSlot,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import type { ExerciseSlot, ExerciseVm, ExerciseVmCell, ExerciseVmOs, ExerciseVmZone } from "@/lib/exercise/types"
import { proxmoxGuestExec, proxmoxVmPowerAction } from "@/lib/proxmox/proxmox-guest-agent"
import { runTestingStartEfiEnrollPreflight } from "@/lib/proxmox/proxmox-testing-stop-preflight"

export interface ClassifiedVm {
  cell: ExerciseVmCell
  zone: ExerciseVmZone
  os: ExerciseVmOs
  roleTag: string | null
  vlan: number | null
}

/**
 * Classify a Ludus VM into cell (`blue` | `red` | `control`), zone (`red` | `it` | `soc` | `ot` | `inet`),
 * OS, and role tag using VLAN octet (10.X.<vlan>.<host>) and naming conventions from
 * `ludus-source-meow/training-range`.
 */
export function classifyLudusVmForExercise(vm: {
  name?: string
  ip?: string
  os?: string
}): ClassifiedVm {
  const name = (vm.name || "").toLowerCase()
  const ip = (vm.ip || "").trim()
  let vlan: number | null = null
  const ipParts = ip.split(".")
  if (ipParts.length === 4) {
    const oct = Number(ipParts[2])
    if (Number.isInteger(oct) && oct >= 0 && oct <= 255) vlan = oct
  }

  const isRedirector =
    /-(cdn|redirector)\d*\b/.test(name) ||
    /\b(cdn-edge|cdn|redirector)\b/.test(name)
  const isControlInfra =
    !isRedirector &&
    (vlan === 50 ||
      /-(inet|hollownet|fakeinet|ghosts-server|ghosts)\b/.test(name) ||
      /\b(hollownet|fakeinet)\b/.test(name))
  const isRedByName = /\b(kali|caldera|red|adaptix|sliver|c2)\b/.test(name) || /-(kali|caldera|red)\d*/.test(name)
  const cell: ExerciseVmCell = isRedirector
    ? "red"
    : isControlInfra
      ? "control"
      : vlan === 99 || isRedByName
        ? "red"
        : "blue"

  let zone: ExerciseVmZone = "it"
  if (isRedirector) zone = "inet"
  else if (cell === "control" || vlan === 50) zone = "inet"
  else if (cell === "red" || vlan === 99) zone = "red"
  else if (vlan === 20 || /(-so\b|-so\d|securityonion)/.test(name)) zone = "soc"
  else if (vlan === 40 || /-(hmi|plc|sim|scada|ot)\b/.test(name)) zone = "ot"
  else zone = "it"

  const rawOs = (vm.os || "").toLowerCase()
  let os: ExerciseVmOs = "unknown"
  if (rawOs.includes("win")) os = "windows"
  else if (rawOs.includes("linux") || rawOs.includes("debian") || rawOs.includes("ubuntu") || rawOs.includes("kali")) {
    os = "linux"
  } else if (/-(dc\d*|ws\d*|win\d*|analyst\d*)\b/.test(name) && !rawOs.includes("linux")) {
    os = "windows"
  } else if (/-(kali\d*|caldera|so\d*|velo|openvas|hmi|plc|sim|target\d*|inet|hollownet|ghosts|cdn\d*|redirector\d*)\b/.test(name)) {
    os = "linux"
  }

  let roleTag: string | null = null
  if (isRedirector) roleTag = "redirector"
  else if (/-(inet|hollownet|fakeinet)\b|\bhollownet\b/.test(name)) roleTag = "inet"
  else if (/ghosts/.test(name)) roleTag = "ghosts_server"
  else if (/caldera/.test(name)) roleTag = "caldera"
  else if (/kali/.test(name)) roleTag = "kali"
  else if (/-dc\d*/.test(name)) roleTag = "dc"
  else if (/-analyst\d*/.test(name)) roleTag = "analyst"
  else if (/-ws\d*/.test(name)) roleTag = "workstation"
  else if (/-so\d*\b|securityonion/.test(name)) roleTag = "so"
  else if (/velo/.test(name)) roleTag = "velociraptor"
  else if (/openvas/.test(name)) roleTag = "openvas"
  else if (/-hmi\b/.test(name)) roleTag = "hmi"
  else if (/-plc\b/.test(name)) roleTag = "plc"
  else if (/-sim\b/.test(name)) roleTag = "sim"

  return { cell, zone, os, roleTag, vlan }
}

/**
 * Ensure a deployed Blue exercise slot range is placed into Ludus testing mode
 * (`PUT /testing/start`, blocking external Internet for all VMs with `testing.block_internet: true`).
 */
export async function ensureExerciseSlotTestingMode(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  opts?: { currentRange?: RangeObject },
): Promise<{
  ok: boolean
  testingEnabled: boolean
  alreadyEnabled: boolean
  error?: string
}> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    return {
      ok: false,
      testingEnabled: slot.testingEnabled,
      alreadyEnabled: false,
      error: "No service or admin Ludus API key is configured to enable testing mode.",
    }
  }

  const now = Date.now()
  let range = opts?.currentRange
  if (!range) {
    try {
      range = await getRange(apiKey, slot.rangeId)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, testingEnabled: slot.testingEnabled, alreadyEnabled: false, error: message }
    }
  }

  if (range.testingEnabled === true) {
    updateExerciseSlot(slot.id, { testingEnabled: true, testingCheckedAt: now })
    return { ok: true, testingEnabled: true, alreadyEnabled: true }
  }

  const rangeState = String(range.rangeState ?? "").toUpperCase()
  if (rangeState && rangeState !== "SUCCESS") {
    return {
      ok: false,
      testingEnabled: false,
      alreadyEnabled: false,
      error: `Range ${slot.rangeId} is in state ${rangeState}; testing mode can only start after deploy succeeds.`,
    }
  }

  // Enroll UEFI 2023 certificates when needed so Proxmox testing snapshots succeed cleanly.
  try {
    const efi = await runTestingStartEfiEnrollPreflight({ rangeId: slot.rangeId, apiKey })
    if (efi.fatal) {
      const detail = efi.errors.join("; ") || efi.skippedReason || "UEFI certificate enrollment failed"
      return { ok: false, testingEnabled: false, alreadyEnabled: false, error: detail }
    }
  } catch {
    // Non-fatal in environments without Proxmox SSH/UEFI guests
  }

  const res = await ludusRequest(`/testing/start?rangeID=${encodeURIComponent(slot.rangeId)}`, {
    method: "PUT",
    apiKey,
    timeout: 5 * 60_000,
  })
  if (res.error && res.status !== 200 && res.status !== 201 && res.status !== 204) {
    return {
      ok: false,
      testingEnabled: false,
      alreadyEnabled: false,
      error: res.error || `Ludus returned HTTP ${res.status}`,
    }
  }

  updateExerciseSlot(slot.id, { testingEnabled: true, testingCheckedAt: Date.now() })
  return { ok: true, testingEnabled: true, alreadyEnabled: false }
}

/**
 * Sync all non-router VMs from Ludus for a slot into `exercise_vms`.
 * Automatically discovers the slot's Caldera VM and populates `calderaUrl` +
 * `calderaVmProxmoxId` when not already manually overridden.
 * When a provisioning slot finishes deploying (`rangeState === "SUCCESS"`), automatically
 * places the Blue range into Ludus testing mode (no external Internet).
 */
export async function syncSlotVmsFromLudus(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  opts?: { autoEnableTesting?: boolean },
): Promise<{
  synced: ExerciseVm[]
  rangeNumber: number | null
  calderaDetected: boolean
  testingEnabled: boolean
  testingAutoStarted: boolean
  testingError?: string
}> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    throw new Error("No service or admin Ludus API key is configured to read exercise ranges.")
  }

  const range: RangeObject = await getRange(apiKey, slot.rangeId)
  const rawVms: VMObject[] = Array.isArray(range.VMs)
    ? range.VMs
    : Array.isArray(range.vms)
      ? range.vms
      : []

  const synced: ExerciseVm[] = []
  let calderaVm: ExerciseVm | null = null

  for (const raw of rawVms) {
    const ext = raw as VMObject & { vmid?: number; os?: string }
    const name = (raw.name || raw.vmName || "").trim()
    if (!name || isLudusRangeRouterVmName(name)) continue
    const proxmoxId = Number(raw.proxmoxID ?? ext.vmid)
    if (!Number.isInteger(proxmoxId) || proxmoxId <= 0) continue

    const rawIp =
      typeof raw.ip === "string" && raw.ip.trim() && raw.ip.trim().toLowerCase() !== "null"
        ? raw.ip.trim()
        : null
    const info = classifyLudusVmForExercise({ name, ip: rawIp ?? undefined, os: ext.os })
    const saved = upsertExerciseVm({
      exerciseId: slot.exerciseId,
      slotId: slot.id,
      proxmoxId,
      ludusId: typeof raw.ID === "number" ? raw.ID : null,
      name,
      ip: rawIp,
      vlan: info.vlan,
      os: info.os,
      zone: info.zone,
      roleTag: info.roleTag,
      cell: info.cell,
    })
    synced.push(saved)
    if (info.roleTag === "caldera") calderaVm = saved
  }

  const rangeNumber =
    typeof range.rangeNumber === "number" && range.rangeNumber > 0 ? range.rangeNumber : slot.rangeNumber

  const rangeState = String(range.rangeState ?? "").toUpperCase()
  const now = Date.now()
  let testingEnabled = range.testingEnabled === true
  let testingAutoStarted = false
  let testingError: string | undefined

  const patch: Parameters<typeof updateExerciseSlot>[1] = {
    rangeNumber,
    testingEnabled,
    testingCheckedAt: now,
  }
  if (slot.status !== "error") patch.lastError = null
  const hotcloneJob = slot.hotcloneJobId ? getJob(slot.hotcloneJobId) : null
  const hotcloneFailed =
    !!hotcloneJob && isTerminalJobStatus(hotcloneJob.status) && hotcloneJob.status !== "succeeded"
  const transitionedToReady =
    rangeState === "SUCCESS" &&
    slot.status === "provisioning" &&
    (!hotcloneJob || hotcloneJob.status === "succeeded")

  if (slot.status === "provisioning" && hotcloneFailed) {
    patch.status = "error"
    patch.lastError = (hotcloneJob.error || "Hot Clone deploy did not succeed.").slice(0, 500)
  } else if (transitionedToReady) {
    patch.status = "ready"
  } else if (rangeState === "ERROR" && slot.status === "provisioning") {
    patch.status = "error"
    patch.lastError = "Ludus reports the range deploy failed."
  }
  if (calderaVm) {
    if (!slot.calderaVmProxmoxId) patch.calderaVmProxmoxId = calderaVm.proxmoxId
    if (!slot.calderaUrl && calderaVm.ip) patch.calderaUrl = `http://${calderaVm.ip}:8888`
  }
  const updatedSlot = updateExerciseSlot(slot.id, patch)

  // Automatically place Blue exercise ranges into Ludus testing mode (no external Internet)
  // once deployment succeeds (or when explicitly requested on sync).
  const shouldAutoEnableTesting =
    !testingEnabled &&
    rangeState === "SUCCESS" &&
    !hotcloneFailed &&
    (transitionedToReady || opts?.autoEnableTesting === true)
  if (shouldAutoEnableTesting) {
    const testingRes = await ensureExerciseSlotTestingMode(updatedSlot, apiKey, { currentRange: range })
    testingEnabled = testingRes.testingEnabled
    testingAutoStarted = testingRes.ok && !testingRes.alreadyEnabled
    if (!testingRes.ok && testingRes.error) {
      testingError = testingRes.error
    }
  }

  return {
    synced,
    rangeNumber,
    calderaDetected: !!calderaVm,
    testingEnabled,
    testingAutoStarted,
    ...(testingError ? { testingError } : {}),
  }
}

/**
 * Discover a Caldera server VM inside a dedicated shared Control Zone Ludus range
 * (`training-control-zone`) and attempt to read its red API key via Proxmox guest-agent.
 */
export async function discoverControlRangeCaldera(
  rangeId: string,
  fallbackAdminKey?: string,
): Promise<{
  found: boolean
  calderaUrl: string | null
  calderaVmProxmoxId: number | null
  calderaApiKey: string | null
  vmName: string | null
}> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    throw new Error("No service or admin Ludus API key is configured to inspect the control range.")
  }
  const range: RangeObject = await getRange(apiKey, rangeId.trim())
  const rawVms: VMObject[] = Array.isArray(range.VMs)
    ? range.VMs
    : Array.isArray(range.vms)
      ? range.vms
      : []

  let calderaVm: { name: string; proxmoxId: number; ip: string | null } | null = null
  for (const raw of rawVms) {
    const ext = raw as VMObject & { vmid?: number }
    const name = (raw.name || raw.vmName || "").trim()
    if (!name || isLudusRangeRouterVmName(name)) continue
    const proxmoxId = Number(raw.proxmoxID ?? ext.vmid)
    if (!Number.isInteger(proxmoxId) || proxmoxId <= 0) continue
    if (/caldera/i.test(name)) {
      const rawIp =
        typeof raw.ip === "string" && raw.ip.trim() && raw.ip.trim().toLowerCase() !== "null"
          ? raw.ip.trim()
          : null
      calderaVm = { name, proxmoxId, ip: rawIp }
      break
    }
  }
  if (!calderaVm) {
    return { found: false, calderaUrl: null, calderaVmProxmoxId: null, calderaApiKey: null, vmName: null }
  }

  let calderaApiKey: string | null = null
  try {
    const creds = resolveExerciseProxmoxCredentials()
    const py = [
      "import re, pathlib",
      "for p in ['/opt/caldera/conf/local.yml', '/opt/caldera/conf/default.yml']:",
      "  fp = pathlib.Path(p)",
      "  if fp.exists():",
      "    txt = fp.read_text('utf-8', 'ignore')",
      "    m = re.search(r'^\\s*api_key_red\\s*:\\s*[\"\\']?([^\\s\"\\'#]+)', txt, re.M)",
      "    if m:",
      "      print(m.group(1))",
      "      break",
    ].join("\n")
    const execRes = await proxmoxGuestExec(creds, calderaVm.proxmoxId, ["/usr/bin/python3", "-c", py], {
      timeoutMs: 12_000,
    })
    if (execRes.ok && execRes.stdout.trim()) {
      calderaApiKey = execRes.stdout.trim().split(/\s+/)[0] || null
    }
  } catch {
    // Non-fatal: admin can still enter the API key manually
  }

  return {
    found: true,
    calderaUrl: calderaVm.ip ? `http://${calderaVm.ip}:8888` : null,
    calderaVmProxmoxId: calderaVm.proxmoxId,
    calderaApiKey,
    vmName: calderaVm.name,
  }
}

/**
 * Provision or redeploy a slot's Ludus range using the service/admin account
 * (never owned by cell users) — via Hot Clone when `slot.hotcloneSourceId` is
 * set, otherwise from `slot.blueprintId`.
 */
export async function provisionExerciseSlotRange(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
  actorUsername = "admin",
): Promise<{
  slot: ExerciseSlot
  created: boolean
  blueprintApplied: boolean
  deployStarted: boolean
  hotcloneJobId?: string
}> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    throw new Error("No service or admin Ludus API key is configured.")
  }

  updateExerciseSlot(slot.id, { status: "provisioning", hotcloneJobId: null, lastError: null })
  let created = false
  let blueprintApplied = false
  let deployStarted = false

  try {
    if (slot.hotcloneSourceId) {
      const exists = await rangeExists(apiKey, slot.rangeId)
      const who = await ludusRequest<unknown>("/user", { apiKey }).catch(() => ({ data: null }))
      const callerInfo = who.data ? ludusCallerFromGetUser(who.data, "") : null
      const ownerUsername = callerInfo?.userId || actorUsername.trim() || "admin"
      const started = await startHotcloneDeploy(
        {
          actorUsername: actorUsername.trim() || ownerUsername,
          ownerUsername,
          apiKey,
          isAdmin: true,
          impersonating: false,
          linuxUser: ownerUsername,
        },
        {
          sourceId: slot.hotcloneSourceId,
          entry: "exercise",
          target: exists
            ? { mode: "existing", rangeId: slot.rangeId }
            : {
                mode: "new",
                rangeId: slot.rangeId,
                name: `Exercise Slot: ${slot.name}`.slice(0, 64),
                description: `LUX brokered cyber exercise slot (${slot.exerciseId})`,
              },
        },
      )
      const updated = updateExerciseSlot(slot.id, {
        status: "provisioning",
        hotcloneJobId: started.jobId,
        lastError: null,
      })
      return {
        slot: updated,
        created: !exists,
        blueprintApplied: false,
        deployStarted: true,
        hotcloneJobId: started.jobId,
      }
    }

    const exists = await rangeExists(apiKey, slot.rangeId)
    if (!exists) {
      const who = await ludusRequest<unknown>("/user", { apiKey })
      const caller = who.data ? ludusCallerFromGetUser(who.data, "") : null
      const createBody: Record<string, unknown> = {
        rangeID: slot.rangeId,
        name: `Exercise Slot: ${slot.name}`,
        description: `LUX brokered cyber exercise slot (${slot.exerciseId})`,
      }
      if (caller?.userId) {
        createBody.userID = [caller.userId]
      }
      const res = await ludusRequest("/ranges/create", {
        method: "POST",
        apiKey,
        useAdminEndpoint: true,
        body: createBody,
      })
      if (res.error && res.status !== 409) {
        throw new Error(`Could not create Ludus range ${slot.rangeId}: ${res.error}`)
      }
      if (caller?.userId) {
        await ludusRequest(
          `/ranges/assign/${encodeURIComponent(caller.userId)}/${encodeURIComponent(slot.rangeId)}`,
          { method: "POST", apiKey },
        ).catch(() => null)
        setOwnership(slot.rangeId, caller.userId, caller.userId)
        bustAdminCache()
      }
      created = true
    }

    if (slot.blueprintId) {
      const applyPath = `${ludusBlueprintApiPath(slot.blueprintId, "apply")}?rangeID=${encodeURIComponent(slot.rangeId)}`
      const apply = await ludusRequest(applyPath, {
        method: "POST",
        apiKey,
        timeout: 60_000,
      })
      if (apply.error) {
        const isNotFound = apply.status === 404 || /\b404\b/i.test(apply.error)
        if (!isNotFound) {
          throw new Error(`Could not apply blueprint ${slot.blueprintId}: ${apply.error}`)
        }
        // Fallback for older Ludus servers without /blueprints/{id}/apply:
        // fetch blueprint YAML, substitute {{ range_id }}, and upload to /range/config.
        const cfgRes = await ludusRequest<{ result?: string } | string>(
          ludusBlueprintApiPath(slot.blueprintId, "config"),
          { apiKey, timeout: 30_000 },
        )
        const rawYaml =
          typeof cfgRes.data === "string"
            ? cfgRes.data
            : typeof cfgRes.data?.result === "string"
              ? cfgRes.data.result
              : ""
        if (cfgRes.error || !rawYaml.trim()) {
          throw new Error(`Could not apply blueprint ${slot.blueprintId}: ${apply.error}`)
        }
        const resolvedYaml = substituteRangeIdInConfig(rawYaml, slot.rangeId)
        const formData = new FormData()
        formData.append("file", new Blob([resolvedYaml], { type: "application/x-yaml" }), "range-config.yml")
        formData.append("force", "true")
        const upload = await ludusRequest(`/range/config?rangeID=${encodeURIComponent(slot.rangeId)}`, {
          method: "PUT",
          apiKey,
          body: formData,
          timeout: 60_000,
        })
        if (upload.error) {
          throw new Error(`Could not upload blueprint config for ${slot.rangeId}: ${upload.error}`)
        }
      }
      blueprintApplied = true
    }

    const deploy = await ludusRequest(`/range/deploy?rangeID=${encodeURIComponent(slot.rangeId)}`, {
      method: "POST",
      apiKey,
      body: { tags: "all", force: false },
      timeout: 60_000,
    })
    if (deploy.error) {
      throw new Error(`Could not start deploy for ${slot.rangeId}: ${deploy.error}`)
    }
    deployStarted = true

    const updated = updateExerciseSlot(slot.id, { status: "provisioning", lastError: null })
    return { slot: updated, created, blueprintApplied, deployStarted }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    updateExerciseSlot(slot.id, { status: "error", lastError: msg.slice(0, 500) })
    throw err
  }
}

/**
 * Take a clean baseline snapshot of all mapped VMs in a slot.
 */
export async function snapshotExerciseSlotClean(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
): Promise<{ slot: ExerciseSlot; snapshotName: string; vmids: number[] }> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) throw new Error("No service or admin Ludus API key is configured.")

  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const vmids = vms.map((v) => v.proxmoxId)
  if (vmids.length === 0) {
    throw new Error("Sync or map VMs in this slot before taking a clean snapshot.")
  }

  const res = await ludusRequest(`/snapshots/create?rangeID=${encodeURIComponent(slot.rangeId)}`, {
    method: "POST",
    apiKey,
    body: ludusSnapshotCreateBody({
      snapshotName: slot.cleanSnapshotName,
      description: `LUX exercise clean baseline (${slot.name})`,
      vmids,
      includeRAM: false,
    }),
    timeout: 120_000,
  })
  if (res.error) {
    updateExerciseSlot(slot.id, { lastError: res.error.slice(0, 500) })
    throw new Error(`Clean snapshot failed for ${slot.rangeId}: ${res.error}`)
  }

  const updated = updateExerciseSlot(slot.id, { status: "ready", lastError: null })
  return { slot: updated, snapshotName: slot.cleanSnapshotName, vmids }
}

/**
 * Reset a slot back to its clean baseline snapshot (and stop active Caldera ops).
 */
export async function resetExerciseSlotToClean(
  slot: ExerciseSlot,
  fallbackAdminKey?: string,
): Promise<{ slot: ExerciseSlot; snapshotName: string; vmids: number[]; calderaKilled: string[] }> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) throw new Error("No service or admin Ludus API key is configured.")

  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const vmids = vms.map((v) => v.proxmoxId)
  if (vmids.length === 0) {
    throw new Error("No VMs are mapped in this slot to reset.")
  }

  updateExerciseSlot(slot.id, { status: "resetting", lastError: null })

  let calderaKilled: string[] = []
  if (slot.calderaUrl && slot.calderaHasApiKey) {
    const killed = await calderaKillAllOperations(slot).catch(() => ({ ok: false, killed: [], errors: [] }))
    calderaKilled = killed.killed
  }

  const res = await ludusRequest(`/snapshots/rollback?rangeID=${encodeURIComponent(slot.rangeId)}`, {
    method: "POST",
    apiKey,
    body: ludusSnapshotByNameBody({
      snapshotName: slot.cleanSnapshotName,
      vmids,
    }),
    timeout: 120_000,
  })
  if (res.error) {
    updateExerciseSlot(slot.id, { status: "error", lastError: res.error.slice(0, 500) })
    throw new Error(`Reset rollback failed for ${slot.rangeId}: ${res.error}`)
  }

  const updated = updateExerciseSlot(slot.id, { status: "ready", lastError: null })
  return { slot: updated, snapshotName: slot.cleanSnapshotName, vmids, calderaKilled }
}

/**
 * Brokered single-VM power control for an allowed cell user (blue on own slot's
 * blue VMs; red on red VMs; admin on any VM; white cell strictly denied).
 */
export async function brokerExerciseVmPower(
  slot: ExerciseSlot,
  vm: ExerciseVm,
  action: "start" | "stop" | "shutdown" | "reset",
  fallbackAdminKey?: string,
): Promise<{ ok: boolean; error?: string }> {
  // Prefer Proxmox HTTP API with service credentials (supports start/stop/shutdown/reset directly)
  try {
    const creds = resolveExerciseProxmoxCredentials()
    const res = await proxmoxVmPowerAction(creds, vm.proxmoxId, action)
    if (res.ok) return { ok: true }
    // If start/stop fails via Proxmox, fall back to Ludus API for start/stop
    if (action === "reset" || action === "shutdown") return res
  } catch (err) {
    if (action === "reset" || action === "shutdown") {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) {
    return { ok: false, error: "Neither Proxmox service credentials nor Ludus service API key are configured." }
  }
  const path =
    action === "start"
      ? `/range/poweron?rangeID=${encodeURIComponent(slot.rangeId)}`
      : `/range/poweroff?rangeID=${encodeURIComponent(slot.rangeId)}`
  const res = await ludusRequest(path, {
    method: "PUT",
    apiKey,
    body: { machines: [vm.name] },
    timeout: 45_000,
  })
  if (res.error) return { ok: false, error: res.error }
  return { ok: true }
}
