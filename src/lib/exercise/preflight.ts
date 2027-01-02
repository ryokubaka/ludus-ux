import "server-only"

import { calderaAgentForVm, calderaRunnerVm, calderaListAgents, resolveCalderaTargetForSlot } from "@/lib/exercise/caldera-client"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import { buildBatchedCheckCommand, buildGuestAgentCheckCommand, canBatchCheck, interpretGuestCheckResult, parseBatchedCheckOutput, type GuestCheckResult } from "@/lib/exercise/checks"
import { resolveCheckForTarget, suggestEffectTarget } from "@/lib/exercise/effect-targets"
import { catalogItemUsesCaldera } from "@/lib/exercise/flow-types"
import { withVmGuestExecLock } from "@/lib/exercise/grading-engine"
import { withManifestTargets } from "@/lib/exercise/platform/manifest-cache"
import type { PreflightItem, PreflightLevel, PreflightResult } from "@/lib/exercise/preflight-types"
import { exerciseVmPoweredOn, isSlotConfirmedLive, refreshExercisePresenceWithin } from "@/lib/exercise/range-presence"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { getCatalogForExercise, getExerciseRecord, listExerciseMembers, listExerciseSlots, listExerciseVms } from "@/lib/exercise/store"
import type { VmKitConfig } from "@/lib/exercise/team-kit"
import { loadKitConfig } from "@/lib/exercise/team-kit-store"
import type { ExerciseCatalogItem, ExerciseCheckSpec, ExerciseRecord, ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"
import { exerciseProxmoxAuth } from "@/lib/exercise/proxmox-scope"

type Exec = (vm: ExerciseVm, argv: string[]) => Promise<GuestCheckResult>
type Add = (area: PreflightItem["area"], level: PreflightLevel, message: string) => void

const host = (vm: ExerciseVm) => vm.hostname || vm.name
const list = (names: string[], max = 6) => (names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : names.join(", "))
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** Telemetry agents a role installs, as a check that is "in effect" while the agent is down. */
const TELEMETRY: Array<{ role: string; os: "windows" | "linux"; label: string; service: string }> = [
  { role: "ludus_sysmon", os: "windows", label: "Sysmon", service: "Sysmon64" },
  { role: "ludus_so_elastic_agent", os: "windows", label: "Elastic Agent", service: "Elastic Agent" },
  { role: "ludus_so_elastic_agent", os: "linux", label: "Elastic Agent", service: "elastic-agent" },
  { role: "ludus_velociraptor_client", os: "windows", label: "Velociraptor", service: "Velociraptor" },
  { role: "ludus_velociraptor_client", os: "linux", label: "Velociraptor", service: "velociraptor_client" },
]

type Probe = { kind: "check" | "telemetry"; label: string; spec: ExerciseCheckSpec; argv: string[]; inEffectExitCode: number }

async function runProbes(vm: ExerciseVm, probes: Probe[], exec: Exec): Promise<Array<{ probe: Probe; status: string; snippet: string }>> {
  const out: Array<{ probe: Probe; status: string; snippet: string }> = []
  const take = (probe: Probe, res: GuestCheckResult) => out.push({ probe, ...interpretGuestCheckResult(res, probe.inEffectExitCode) })
  const batch = probes.filter((p) => canBatchCheck(p.spec, p.argv))
  for (let i = 0; i < batch.length; i += 8) {
    const part = batch.slice(i, i + 8)
    if (part.length === 1) {
      take(part[0]!, await exec(vm, part[0]!.argv))
      continue
    }
    const res = await exec(vm, buildBatchedCheckCommand(part[0]!.spec.os, part))
    const parts = parseBatchedCheckOutput(res, part.length)
    for (const [j, probe] of part.entries()) take(probe, parts?.[j] ?? (res.ok ? await exec(vm, probe.argv) : res))
  }
  for (const probe of probes) if (!batch.includes(probe)) take(probe, await exec(vm, probe.argv))
  return out
}

async function limited<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!)
    }
  }))
  return out
}

async function checkTeam(
  exercise: ExerciseRecord,
  slot: ExerciseSlot,
  catalog: readonly ExerciseCatalogItem[],
  fromScenario: boolean,
  exec: Exec | null,
  config: Map<string, VmKitConfig> | null,
  add: Add,
): Promise<void> {
  const vms = listExerciseVms(exercise.id, slot.id)
  const blue = withManifestTargets(vms.filter((vm) => vm.cell === "blue"))
  if (slot.status !== "ready" && slot.status !== "running") {
    add("Range", "fail", slot.status === "error" ? `The range has an error. ${slot.lastError ?? ""}`.trim() : "The range is not ready.")
    return
  }
  if (blue.length === 0) {
    add("Range", "fail", "The range has no blue VMs.")
    return
  }
  const off = vms.filter((vm) => exerciseVmPoweredOn(vm.proxmoxId) === false)
  if (off.length) add("Range", "fail", `Powered off: ${list(off.map(host))}.`)
  else add("Range", "pass", `${plural(vms.length, "VM")} deployed.`)
  const unassigned = vms.filter((vm) => vm.roleTag === "unassigned")
  if (unassigned.length) add("Range", "warn", `Not assigned to a cell: ${list(unassigned.map(host))}.`)
  if (slot.testingEnabled) add("Isolation", "pass", "Testing mode is on.")
  else add("Isolation", "fail", `Testing mode is off. ${slot.lastError ?? ""}`.trim())
  if (slot.cleanSnapshotAt) add("Snapshot", "pass", "A clean snapshot exists.")
  else add("Snapshot", "warn", "No clean snapshot, so this team cannot be reset.")

  const cfgOf = (vm: ExerciseVm) => config?.get(vm.name.toLowerCase())
  const targets = catalog.map((item) => ({ item, vm: suggestEffectTarget(item, blue) }))

  if (exercise.redOpsMode === "caldera") {
    const needed = new Map<number, ExerciseVm>()
    for (const vm of blue) if (cfgOf(vm)?.roles.includes("ludus_caldera_agent")) needed.set(vm.proxmoxId, vm)
    let automated = 0
    for (const { item, vm } of targets) {
      if (!catalogItemUsesCaldera(item, exercise.redOpsMode)) continue
      automated++
      const runner = vm && item.calderaAbilityId ? calderaRunnerVm({ exerciseId: exercise.id, slotId: slot.id, targetProxmoxId: vm.proxmoxId, calderaHost: item.calderaHost }) : null
      if (runner) needed.set(runner.proxmoxId, runner)
    }
    const level: PreflightLevel = automated > 0 ? "fail" : "warn"
    if (!resolveCalderaTargetForSlot(slot)) add("Caldera", level, "Caldera is not connected.")
    else {
      const res = await calderaListAgents(slot).catch(() => null)
      if (!res?.ok || !Array.isArray(res.data)) add("Caldera", level, `Caldera did not answer. ${res?.error ?? ""}`.trim())
      else {
        const agents = res.data.filter((a) => a.trusted !== false)
        const missing = [...needed.values()].filter((vm) => !calderaAgentForVm(agents, vm, vms))
        if (agents.length === 0) add("Caldera", level, "No agents are checked in.")
        else if (missing.length) add("Caldera", level, `${plural(agents.length, "agent")} checked in. Missing: ${list(missing.map(host))}.`)
        else add("Caldera", "pass", `${plural(agents.length, "agent")} checked in.`)
      }
    }
  }

  const probes = new Map<number, { vm: ExerciseVm; probes: Probe[] }>()
  const plan = (vm: ExerciseVm, kind: Probe["kind"], label: string, spec: ExerciseCheckSpec) => {
    const entry = probes.get(vm.proxmoxId) ?? { vm, probes: [] }
    entry.probes.push({ kind, label, spec, ...buildGuestAgentCheckCommand(spec) })
    probes.set(vm.proxmoxId, entry)
  }
  const unmatched: string[] = []
  const broken: string[] = []
  for (const { item, vm } of targets) {
    if (!item.check) continue
    if (!vm) {
      unmatched.push(item.label)
      continue
    }
    try {
      plan(vm, "check", item.label, resolveCheckForTarget(item.check, vm, blue))
    } catch (err) {
      broken.push(`${item.label} (${err instanceof Error ? err.message : String(err)})`)
    }
  }
  if (unmatched.length && fromScenario) add("Checks", "warn", `No fitting host for: ${list(unmatched, 4)}.`)
  for (const vm of blue) {
    for (const t of TELEMETRY) {
      if (t.os !== vm.os || !cfgOf(vm)?.roles.includes(t.role)) continue
      plan(vm, "telemetry", `${t.label} on ${host(vm)}`, { kind: t.os === "windows" ? "windows_service_stopped" : "linux_service_stopped", os: t.os, serviceName: t.service })
    }
  }
  if (!exec) return

  const live = blue.filter((vm) => exerciseVmPoweredOn(vm.proxmoxId) !== false)
  const results = await limited(live, 4, async (vm) => {
    const ping = await exec(vm, vm.os === "windows" ? ["cmd.exe", "/c", "exit 0"] : ["/bin/true"])
    if (!ping.ok) return { vm, up: false, done: [] }
    return { vm, up: true, done: await runProbes(vm, probes.get(vm.proxmoxId)?.probes ?? [], exec) }
  })
  const silent = results.filter((r) => !r.up).map((r) => host(r.vm))
  if (silent.length) add("Guest agents", "fail", `No answer from: ${list(silent)}.`)
  else if (live.length) add("Guest agents", "pass", `${plural(live.length, "guest agent")} answered.`)

  const done = results.flatMap((r) => r.done.map((d) => ({ ...d, vm: r.vm })))
  const checks = done.filter((d) => d.probe.kind === "check")
  for (const c of checks) if (c.status !== "in_effect" && c.status !== "blocked") broken.push(`${c.probe.label} on ${host(c.vm)} (${c.snippet.slice(0, 120)})`)
  if (broken.length) add("Checks", fromScenario ? "fail" : "warn", `Checks that fail: ${list(broken, 4)}.`)
  else if (checks.length) add("Checks", "pass", `${plural(checks.length, "check")} ran.`)
  const early = checks.filter((c) => c.status === "in_effect" && c.probe.spec.objective !== "hardening").map((c) => c.probe.label)
  if (early.length && exercise.status === "draft") add("Checks", "warn", `Already present before the start: ${list(early, 4)}.`)

  const telemetry = done.filter((d) => d.probe.kind === "telemetry")
  const down = telemetry.filter((t) => t.status !== "blocked").map((t) => t.probe.label)
  if (down.length) add("Telemetry", "warn", `Not running: ${list(down)}.`)
  else if (telemetry.length) add("Telemetry", "pass", `${plural(telemetry.length, "telemetry agent")} running.`)
}

export async function runExercisePreflight(
  exerciseId: string,
  opts: { adminKey?: string; exec?: Exec; config?: (slot: ExerciseSlot) => Map<string, VmKitConfig> | null } = {},
): Promise<PreflightResult> {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  const items: PreflightItem[] = []
  const adder = (slotId: string | null): Add => (area, level, message) => items.push({ slotId, area, level, message })
  const all = adder(null)

  if (!opts.exec) await refreshExercisePresenceWithin(exerciseId, 10_000, { fallbackAdminKey: opts.adminKey, maxAgeMs: 0 })
  const slots = listExerciseSlots(exerciseId)
  const members = listExerciseMembers(exerciseId)
  if (slots.length === 0) all("Staffing", "fail", "The exercise has no teams.")
  const empty = slots.filter((s) => !members.some((m) => m.cell === "blue" && m.slotId === s.id))
  if (empty.length) all("Staffing", "fail", `No blue members on: ${list(empty.map((s) => s.name))}.`)
  else if (slots.length) all("Staffing", "pass", "Every team has blue members.")
  if (!members.some((m) => m.cell === "red")) all("Staffing", "warn", "No red members. An admin has to run effects.")
  if (!members.some((m) => m.cell === "white" || m.cell === "control")) all("Staffing", "warn", "No white or control members. An admin has to approve effects.")

  let exec = opts.exec ?? null
  if (!exec) {
    try {
      const creds = resolveExerciseProxmoxCredentials()
      const auth = await exerciseProxmoxAuth(creds)
      exec = (vm, argv) =>
        withVmGuestExecLock(vm.proxmoxId, () => proxmoxGuestExec(creds, vm.proxmoxId, argv, { auth, timeoutMs: vm.os === "windows" ? 45_000 : 20_000 }))
    } catch (err) {
      all("Guest agents", "fail", `Could not reach Proxmox. ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const own = getCatalogForExercise(exerciseId)
  const catalog = own.length ? own : EXERCISE_EFFECT_CATALOG
  const perTeam = await limited(slots, 2, async (slot) => {
    const found: PreflightItem[] = []
    const add: Add = (area, level, message) => found.push({ slotId: slot.id, area, level, message })
    const config = opts.config ? opts.config(slot) : await loadKitConfig(slot.rangeId, opts.adminKey, true)
    const confirmed = !!opts.exec || isSlotConfirmedLive(slot.id)
    if (exec && !confirmed && (slot.status === "ready" || slot.status === "running")) add("Guest agents", "warn", "Ludus did not confirm this range, so its VMs were not probed.")
    await checkTeam(exercise, slot, catalog, own.length > 0, confirmed ? exec : null, config, add)
    return found
  })
  items.push(...perTeam.flat())
  return {
    checkedAt: Date.now(),
    items,
    failures: items.filter((i) => i.level === "fail").length,
    warnings: items.filter((i) => i.level === "warn").length,
  }
}
