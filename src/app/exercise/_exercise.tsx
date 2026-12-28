"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge } from "@/lib/ui/status-colors"
import type {
  ExerciseCalderaTransport,
  ExerciseCatalogItem,
  ExerciseCell,
  ExerciseEffect,
  ExerciseGateway,
  ExerciseGatewayProposal,
  ExerciseGatewayWork,
  ExerciseInject,
  ExerciseInjectAudience,
  ExerciseMember,
  ExerciseRecord,
  ExerciseScenarioRecord,
  ExerciseScenarioStatus,
  ExerciseSlot,
  ExerciseVm,
} from "@/lib/exercise/types"

type ExerciseListItem = ExerciseRecord
type VmView = ExerciseVm & { viewOnly: boolean; canPower: boolean }

type ExerciseView = {
  exercise: ExerciseRecord & { elapsedMs: number }
  cell: ExerciseCell | "admin"
  memberSlotId: string | null
  canManage: boolean
  canControl: boolean
  canChooseEffect: boolean
  canApproveEffect: boolean
  canKillCaldera: boolean
  canSeeEffects: boolean
  canSeeGrading: boolean
  canManageClockAndInjects: boolean
  canManageClock: boolean
  canManageScenarios: boolean
  slots: ExerciseSlot[]
  members: ExerciseMember[]
  vms: VmView[]
  catalog: readonly ExerciseCatalogItem[]
  effectTargets: Array<{
    proxmoxId: number
    slotId: string
    name: string
    zone: string
    roleTag: string | null
  }>
  effects: ExerciseEffect[]
  injects: ExerciseInject[]
}

type CalderaState = {
  configured: boolean
  reachable?: boolean
  error?: string | null
  agents: Array<{ paw: string; host: string; platform?: string; group?: string; last_seen?: string }>
  adversaries: Array<{ adversary_id: string; name: string; description?: string }>
  abilities: Array<{ ability_id: string; name: string; tactic?: string; technique_id?: string }>
  operations: Array<{
    id: string
    name: string
    state: string
    autonomous?: number
    chain?: Array<{ id: string; paw: string; status: number; ability?: { name?: string } }>
  }>
}

type TabId = "vms" | "effects" | "injects" | "setup" | "scenarios"

function cellLabel(cell: ExerciseCell | "admin"): string {
  switch (cell) {
    case "admin":
      return "LUX admin"
    case "control":
      return "Exercise control"
    case "blue":
      return "Blue cell"
    case "red":
      return "Red cell"
    case "white":
      return "White cell"
  }
}

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  return `T+${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}

export function ExercisePageClient() {
  const [exercises, setExercises] = useState<ExerciseListItem[]>([])
  const [selectedId, setSelectedId] = useState<string>("")
  const [view, setView] = useState<ExerciseView | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [tab, setTab] = useState<TabId>("vms")
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [clockDisplayMs, setClockDisplayMs] = useState(0)

  // Create exercise form
  const [name, setName] = useState("")
  const [rangeId, setRangeId] = useState("")
  const [initialSlotName, setInitialSlotName] = useState("Blue Team 1")
  const [scenarioIdForNew, setScenarioIdForNew] = useState("")

  // Add slot form
  const [slotName, setSlotName] = useState("")
  const [slotRangeId, setSlotRangeId] = useState("")
  const [slotBlueprint, setSlotBlueprint] = useState("ryokubaka-ludus-source-meow/training-range")
  const [slotCalderaUrl, setSlotCalderaUrl] = useState("")
  const [slotCalderaKey, setSlotCalderaKey] = useState("")
  const [slotCalderaTransport, setSlotCalderaTransport] = useState<ExerciseCalderaTransport>("direct")

  // Member & VM mapping forms
  const [memberName, setMemberName] = useState("")
  const [memberCell, setMemberCell] = useState<ExerciseCell>("blue")
  const [memberSlotId, setMemberSlotId] = useState("")
  const [vmSlotId, setVmSlotId] = useState("")
  const [vmName, setVmName] = useState("")
  const [vmId, setVmId] = useState("")
  const [vmCell, setVmCell] = useState<"blue" | "red">("blue")

  // Red effects + Caldera forms
  const [effectSlotId, setEffectSlotId] = useState("")
  const [catalogId, setCatalogId] = useState("")
  const [targetVm, setTargetVm] = useState("")
  const [paramValue, setParamValue] = useState("")
  const [calderaSlotId, setCalderaSlotId] = useState("")
  const [caldera, setCaldera] = useState<CalderaState | null>(null)
  const [selectedAdversaryId, setSelectedAdversaryId] = useState("")

  // Injects form
  const [injectTitle, setInjectTitle] = useState("")
  const [injectBody, setInjectBody] = useState("")
  const [injectAudience, setInjectAudience] = useState<ExerciseInjectAudience>("blue")
  const [injectSlotId, setInjectSlotId] = useState("")
  const [injectDeliverNow, setInjectDeliverNow] = useState(true)

  // Scenarios & Gateways
  const [scenarios, setScenarios] = useState<ExerciseScenarioRecord[]>([])
  const [scenarioYaml, setScenarioYaml] = useState("")
  const [gateways, setGateways] = useState<ExerciseGateway[]>([])
  const [gatewayWork, setGatewayWork] = useState<ExerciseGatewayWork[]>([])
  const [gatewayProposals, setGatewayProposals] = useState<ExerciseGatewayProposal[]>([])
  const [newGatewayName, setNewGatewayName] = useState("")
  const [createdGatewayToken, setCreatedGatewayToken] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    const res = await fetch("/api/exercise")
    const data = (await res.json().catch(() => ({}))) as {
      exercises?: ExerciseListItem[]
      isAdmin?: boolean
      error?: string
    }
    if (!res.ok) {
      setError(data.error || "Could not load exercises.")
      return
    }
    setIsAdmin(!!data.isAdmin)
    const list = data.exercises || []
    setExercises(list)
    setSelectedId((current) => (current && list.some((e) => e.id === current) ? current : list[0]?.id || ""))
  }, [])

  const loadView = useCallback(async (id: string) => {
    if (!id) {
      setView(null)
      return
    }
    const res = await fetch(`/api/exercise/${encodeURIComponent(id)}`)
    const data = (await res.json().catch(() => ({}))) as ExerciseView & { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not load that exercise.")
      setView(null)
      return
    }
    setError(null)
    setView(data)
    setClockDisplayMs(data.exercise.elapsedMs)
    const firstSlot = data.slots[0]?.id ?? ""
    const keepSlot = (cur: string) => (cur && data.slots.some((s) => s.id === cur) ? cur : firstSlot)
    setVmSlotId(keepSlot)
    setEffectSlotId(keepSlot)
    setCalderaSlotId(keepSlot)
    if (data.catalog.length > 0) {
      setCatalogId((cur) => (cur && data.catalog.some((c) => c.id === cur) ? cur : data.catalog[0]!.id))
    }
  }, [])

  const loadScenariosAndGateways = useCallback(async () => {
    const [scRes, gwRes] = await Promise.all([
      fetch("/api/exercise/scenarios"),
      fetch("/api/exercise/gateways"),
    ])
    if (scRes.ok) {
      const scData = (await scRes.json()) as {
        scenarios?: ExerciseScenarioRecord[]
        defaultTemplateYaml?: string
      }
      setScenarios(scData.scenarios || [])
      if (scData.defaultTemplateYaml) {
        setScenarioYaml((cur) => cur || scData.defaultTemplateYaml!)
      }
    }
    if (gwRes.ok) {
      const gwData = (await gwRes.json()) as {
        gateways?: ExerciseGateway[]
        work?: ExerciseGatewayWork[]
        proposals?: ExerciseGatewayProposal[]
      }
      setGateways(gwData.gateways || [])
      setGatewayWork(gwData.work || [])
      setGatewayProposals(gwData.proposals || [])
    }
  }, [])

  const loadCaldera = useCallback(async (exId: string, slotId: string) => {
    if (!exId || !slotId) {
      setCaldera(null)
      return
    }
    const res = await fetch(`/api/exercise/${encodeURIComponent(exId)}/slots/${encodeURIComponent(slotId)}/caldera`)
    if (!res.ok) {
      setCaldera(null)
      return
    }
    const data = (await res.json()) as CalderaState
    setCaldera(data)
    if (data.adversaries?.length) {
      setSelectedAdversaryId((cur) => cur || data.adversaries[0]!.adversary_id)
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    void loadView(selectedId)
  }, [loadView, selectedId])

  useEffect(() => {
    if (isAdmin || view?.canSeeGrading) {
      void loadScenariosAndGateways()
    }
  }, [isAdmin, view?.canSeeGrading, loadScenariosAndGateways])

  useEffect(() => {
    if (tab === "effects" && selectedId && calderaSlotId && view?.canSeeEffects) {
      void loadCaldera(selectedId, calderaSlotId)
    }
  }, [tab, selectedId, calderaSlotId, view?.canSeeEffects, loadCaldera])

  // Live exercise clock tick when running
  useEffect(() => {
    if (!view?.exercise.clockRunning) return
    const interval = setInterval(() => {
      setClockDisplayMs((ms) => ms + 1000)
    }, 1000)
    return () => clearInterval(interval)
  }, [view?.exercise.clockRunning])

  const selectedCatalogItem = useMemo(
    () => view?.catalog.find((c) => c.id === catalogId) ?? null,
    [view?.catalog, catalogId],
  )

  const filteredEffectTargets = useMemo(() => {
    if (!view) return []
    return effectSlotId ? view.effectTargets.filter((t) => t.slotId === effectSlotId) : view.effectTargets
  }, [view, effectSlotId])

  const slotById = useMemo(
    () => new Map((view?.slots || []).map((s) => [s.id, s])),
    [view?.slots],
  )

  async function runAction(key: string, fn: () => Promise<void>) {
    setBusy(key)
    setError(null)
    setNotice(null)
    try {
      await fn()
    } finally {
      setBusy(null)
    }
  }

  async function createExercise() {
    await runAction("create-exercise", async () => {
      const res = await fetch("/api/exercise", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          rangeId: rangeId.trim() || undefined,
          initialSlotName: initialSlotName.trim() || "Blue Team 1",
          scenarioId: scenarioIdForNew || null,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { exercise?: ExerciseRecord; error?: string }
      if (!res.ok) {
        setError(data.error || "Could not create the exercise.")
        return
      }
      setName("")
      setRangeId("")
      await loadList()
      if (data.exercise) setSelectedId(data.exercise.id)
      setNotice("Exercise created.")
    })
  }

  async function deleteExercise() {
    if (!selectedId || !window.confirm("Delete this exercise and all its slots, effects, and grades?")) return
    await runAction("delete-exercise", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, { method: "DELETE" })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not delete exercise.")
        return
      }
      setSelectedId("")
      await loadList()
      setNotice("Exercise deleted.")
    })
  }

  async function controlClock(clockAction: "start" | "pause" | "resume" | "end" | "reset_clock") {
    if (!selectedId) return
    await runAction(`clock-${clockAction}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clockAction }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not update clock.")
        return
      }
      await loadView(selectedId)
    })
  }

  async function addSlot() {
    if (!selectedId) return
    await runAction("add-slot", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/slots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: slotName,
          rangeId: slotRangeId,
          blueprintId: slotBlueprint,
          calderaUrl: slotCalderaUrl.trim() || null,
          calderaApiKey: slotCalderaKey.trim() || null,
          calderaTransport: slotCalderaTransport,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not add blue-team slot.")
        return
      }
      setSlotName("")
      setSlotRangeId("")
      setSlotCalderaUrl("")
      setSlotCalderaKey("")
      await loadView(selectedId)
      setNotice("Blue team slot added.")
    })
  }

  async function slotLifecycle(slotId: string, action: "sync_vms" | "provision" | "clean_snapshot" | "reset") {
    if (!selectedId) return
    if (action === "reset" && !window.confirm("Roll back all VMs in this slot to the clean baseline snapshot?")) return
    await runAction(`slot-${slotId}-${action}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as { synced?: unknown[]; error?: string }
      if (!res.ok) {
        setError(data.error || `Slot ${action} failed.`)
        return
      }
      await loadView(selectedId)
      setNotice(
        action === "sync_vms"
          ? `Synced ${data.synced?.length ?? 0} VMs from Ludus.`
          : `Slot action "${action}" completed.`,
      )
    })
  }

  async function deleteSlot(slotId: string) {
    if (!selectedId || !window.confirm("Remove this blue-team slot from the exercise?")) return
    await runAction(`del-slot-${slotId}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}`,
        { method: "DELETE" },
      )
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not remove slot.")
        return
      }
      await loadView(selectedId)
    })
  }

  const effectiveMemberSlotId = !view
    ? ""
    : view.memberSlotId
      ? view.memberSlotId
      : memberSlotId && view.slots.some((s) => s.id === memberSlotId)
        ? memberSlotId
        : memberCell === "blue"
          ? (view.slots[0]?.id ?? "")
          : ""

  async function addMember() {
    if (!selectedId) return
    await runAction("add-member", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: memberName,
          cell: memberCell,
          slotId: effectiveMemberSlotId || null,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not assign that user.")
        return
      }
      setMemberName("")
      await loadView(selectedId)
    })
  }

  async function removeMember(username: string) {
    if (!selectedId) return
    await runAction(`rm-member-${username}`, async () => {
      await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/members?username=${encodeURIComponent(username)}`,
        { method: "DELETE" },
      )
      await loadView(selectedId)
    })
  }

  async function addVm() {
    if (!selectedId) return
    await runAction("add-vm", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: vmSlotId || undefined,
          name: vmName,
          proxmoxId: Number(vmId),
          cell: vmCell,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not map that VM.")
        return
      }
      setVmName("")
      setVmId("")
      await loadView(selectedId)
    })
  }

  async function removeVm(proxmoxId: number) {
    if (!selectedId) return
    await runAction(`rm-vm-${proxmoxId}`, async () => {
      await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms?proxmoxId=${proxmoxId}`, { method: "DELETE" })
      await loadView(selectedId)
    })
  }

  async function powerVm(proxmoxId: number, action: "start" | "shutdown" | "reset" | "stop") {
    if (!selectedId) return
    if (action === "stop" && !window.confirm(`Force power off VM ${proxmoxId}?`)) return
    await runAction(`power-${proxmoxId}-${action}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms/${proxmoxId}/power`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "VM power action failed.")
        return
      }
      setNotice(`Power "${action}" sent to VM ${proxmoxId}.`)
    })
  }

  async function chooseEffect() {
    if (!selectedId) return
    await runAction("choose-effect", async () => {
      const firstParamKey = selectedCatalogItem?.defaultParams
        ? Object.keys(selectedCatalogItem.defaultParams)[0]
        : undefined
      const params = firstParamKey && paramValue.trim() ? { [firstParamKey]: paramValue.trim() } : undefined
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/effects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: effectSlotId || null,
          catalogId,
          targetProxmoxId: targetVm ? Number(targetVm) : null,
          params,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not record that effect.")
        return
      }
      setParamValue("")
      await loadView(selectedId)
      setNotice("Effect queued as pending approval.")
    })
  }

  async function decideEffect(effectId: string, action: "approve" | "reject" | "kill") {
    if (!selectedId) return
    await runAction(`effect-${effectId}-${action}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/effects/${encodeURIComponent(effectId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as { error?: string; dispatchedViaCaldera?: boolean }
      if (!res.ok) {
        setError(data.error || "Could not decide that effect.")
        await loadView(selectedId)
        return
      }
      await loadView(selectedId)
      if (action === "approve") {
        setNotice(
          data.dispatchedViaCaldera
            ? "Effect approved and dispatched to Caldera."
            : "Effect approved and recorded as sent.",
        )
      }
    })
  }

  async function calderaAction(
    slotId: string,
    action: "start_manual_operation" | "sync_pending_links" | "kill_all",
  ) {
    if (!selectedId || !slotId) return
    if (action === "kill_all" && !window.confirm("Immediately stop all active Caldera operations in this slot?")) return
    await runAction(`caldera-${action}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/caldera`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            adversaryId: action === "start_manual_operation" ? selectedAdversaryId : undefined,
          }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        imported?: unknown[]
        killed?: string[]
      }
      if (!res.ok) {
        setError(data.error || `Caldera ${action} failed.`)
        return
      }
      await Promise.all([loadView(selectedId), loadCaldera(selectedId, slotId)])
      if (action === "sync_pending_links") {
        setNotice(`Imported ${data.imported?.length ?? 0} paused Caldera step(s) for white-cell approval.`)
      } else if (action === "kill_all") {
        setNotice(`Stopped ${data.killed?.length ?? 0} active Caldera operation(s).`)
      } else {
        setNotice("Manual-mode Caldera operation started (all steps paused for approval).")
      }
    })
  }

  async function createInject() {
    if (!selectedId) return
    await runAction("create-inject", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/injects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: injectSlotId || null,
          title: injectTitle,
          body: injectBody,
          audience: injectAudience,
          deliverImmediately: injectDeliverNow,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not create inject.")
        return
      }
      setInjectTitle("")
      setInjectBody("")
      await loadView(selectedId)
    })
  }

  async function updateInject(injectId: string, action: "deliver" | "cancel" | "acknowledge") {
    if (!selectedId) return
    await runAction(`inject-${injectId}-${action}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/injects`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ injectId, action }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not update inject.")
        return
      }
      await loadView(selectedId)
    })
  }

  async function saveScenarioVersion() {
    await runAction("save-scenario", async () => {
      const res = await fetch("/api/exercise/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yamlContent: scenarioYaml }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; scenario?: ExerciseScenarioRecord }
      if (!res.ok) {
        setError(data.error || "Invalid scenario YAML.")
        return
      }
      await loadScenariosAndGateways()
      setNotice(`Saved scenario ${data.scenario?.slug} v${data.scenario?.version}.`)
    })
  }

  async function seedDefaultScenario() {
    await runAction("seed-scenario", async () => {
      const res = await fetch("/api/exercise/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "seed_default" }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not seed default scenario.")
        return
      }
      await loadScenariosAndGateways()
      setNotice("Default IT + OT training scenario seeded.")
    })
  }

  async function reviewScenario(scenarioId: string, status: ExerciseScenarioStatus) {
    await runAction(`review-${scenarioId}`, async () => {
      const res = await fetch("/api/exercise/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "review", scenarioId, status }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not update scenario status.")
        return
      }
      await loadScenariosAndGateways()
    })
  }

  async function createGateway() {
    await runAction("create-gw", async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", name: newGatewayName }),
      })
      const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string }
      if (!res.ok) {
        setError(data.error || "Could not create gateway.")
        return
      }
      setNewGatewayName("")
      setCreatedGatewayToken(data.token || null)
      await loadScenariosAndGateways()
    })
  }

  async function toggleGatewayPlug(gatewayId: string, unplug: boolean) {
    await runAction(`gw-${gatewayId}`, async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: unplug ? "unplug" : "replug", gatewayId }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not update gateway state.")
        return
      }
      await loadScenariosAndGateways()
    })
  }

  async function decideProposal(proposalId: string, decision: "accept" | "reject") {
    await runAction(`prop-${proposalId}`, async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "decide_proposal", proposalId, decision }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not decide proposal.")
        return
      }
      await loadScenariosAndGateways()
      if (selectedId) await loadView(selectedId)
    })
  }

  const firstParamKey = selectedCatalogItem?.defaultParams
    ? Object.keys(selectedCatalogItem.defaultParams)[0]
    : undefined

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-400">
          {notice}
        </div>
      )}

      {isAdmin && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-semibold">Create exercise</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-5">
            <div className="space-y-2">
              <Label htmlFor="exercise-name">Exercise name</Label>
              <Input id="exercise-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="CPT Spring 2027" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="exercise-slot-name">First blue team</Label>
              <Input
                id="exercise-slot-name"
                value={initialSlotName}
                onChange={(e) => setInitialSlotName(e.target.value)}
                placeholder="Blue Team 1"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="exercise-range">First slot range ID (optional)</Label>
              <Input id="exercise-range" value={rangeId} onChange={(e) => setRangeId(e.target.value)} placeholder="CPT1" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="exercise-scenario">Scenario (optional)</Label>
              <select
                id="exercise-scenario"
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                value={scenarioIdForNew}
                onChange={(e) => setScenarioIdForNew(e.target.value)}
              >
                <option value="">Built-in default effects</option>
                {scenarios
                  .filter((sc) => sc.status === "approved")
                  .map((sc) => (
                    <option key={sc.id} value={sc.id}>
                      {sc.name} v{sc.version}
                    </option>
                  ))}
              </select>
            </div>
            <div className="flex items-end">
              <Button type="button" disabled={busy !== null} onClick={() => void createExercise()}>
                Create exercise
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {exercises.length === 0 ? (
        <p className="text-sm text-muted-foreground">No exercise is assigned to this account.</p>
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-2">
            <Label htmlFor="exercise-exercise">Exercise</Label>
            <select
              id="exercise-exercise"
              className="flex h-10 w-full min-w-[260px] max-w-md rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
            >
              {exercises.map((exercise) => (
                <option key={exercise.id} value={exercise.id}>
                  {exercise.name} ({exercise.status})
                </option>
              ))}
            </select>
          </div>

          {view && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{cellLabel(view.cell)}</Badge>
              <Badge className={statusBadge(view.exercise.status === "running" ? "success" : view.exercise.status === "paused" ? "warning" : "neutral")}>
                {view.exercise.status}
              </Badge>
              <span className="rounded-md border border-border px-2.5 py-1 font-mono text-xs">
                {formatClock(clockDisplayMs)}
              </span>
              {view.canManageClock && (
                <div className="flex items-center gap-1">
                  {view.exercise.status !== "running" && (
                    <Button type="button" size="sm" onClick={() => void controlClock(view.exercise.status === "paused" ? "resume" : "start")}>
                      {view.exercise.status === "paused" ? "Resume" : "Start"}
                    </Button>
                  )}
                  {view.exercise.status === "running" && (
                    <Button type="button" size="sm" variant="outline" onClick={() => void controlClock("pause")}>
                      Pause
                    </Button>
                  )}
                  {view.exercise.status !== "ended" && (
                    <Button type="button" size="sm" variant="outline" onClick={() => void controlClock("end")}>
                      End
                    </Button>
                  )}
                </div>
              )}
              {view.canSeeGrading && (
                <Button asChild variant="outline" size="sm">
                  <Link href="/exercise/grading">Grading &amp; AAR</Link>
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {view && (
        <>
          <div className="flex flex-wrap gap-2 border-b border-border pb-2">
            <Button type="button" size="sm" variant={tab === "vms" ? "default" : "ghost"} onClick={() => setTab("vms")}>
              VMs &amp; Consoles ({view.vms.length})
            </Button>
            {view.canSeeEffects && (
              <Button type="button" size="sm" variant={tab === "effects" ? "default" : "ghost"} onClick={() => setTab("effects")}>
                Red Effects &amp; Caldera ({view.effects.filter((e) => e.status === "pending").length} pending)
              </Button>
            )}
            <Button type="button" size="sm" variant={tab === "injects" ? "default" : "ghost"} onClick={() => setTab("injects")}>
              Injects ({view.injects.length})
            </Button>
            {view.canControl && (
              <Button type="button" size="sm" variant={tab === "setup" ? "default" : "ghost"} onClick={() => setTab("setup")}>
                Slots &amp; Cells ({view.slots.length})
              </Button>
            )}
            {view.canManageScenarios && (
              <Button type="button" size="sm" variant={tab === "scenarios" ? "default" : "ghost"} onClick={() => setTab("scenarios")}>
                Scenarios &amp; Gateway
              </Button>
            )}
          </div>

          {tab === "vms" && (
            <div className="space-y-4">
              {view.slots.length === 0 ? (
                <Card>
                  <CardContent className="pt-6 text-sm text-muted-foreground">
                    No blue-team slots are configured yet. Open <strong>Slots &amp; Cells</strong> to add a slot range.
                  </CardContent>
                </Card>
              ) : (
                view.slots.map((slot) => {
                  const slotVms = view.vms.filter((v) => v.slotId === slot.id)
                  return (
                    <Card key={slot.id}>
                      <CardHeader className="flex flex-row items-center justify-between space-y-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-base font-semibold">{slot.name}</CardTitle>
                          <Badge variant="outline">Range {slot.rangeId}</Badge>
                          <Badge className={statusBadge(slot.status === "ready" || slot.status === "running" ? "success" : slot.status === "error" ? "error" : "warning")}>
                            {slot.status}
                          </Badge>
                        </div>
                        {view.canManage && (
                          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "sync_vms")}>
                            Sync VMs from Ludus
                          </Button>
                        )}
                      </CardHeader>
                      <CardContent>
                        {slotVms.length === 0 ? (
                          <p className="text-sm text-muted-foreground">No VMs are mapped for your cell in this slot.</p>
                        ) : (
                          <ul className="space-y-2">
                            {slotVms.map((vm) => (
                              <li key={vm.proxmoxId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-medium">{vm.name}</span>
                                  <span className="font-mono text-xs text-muted-foreground">VMID {vm.proxmoxId}</span>
                                  {vm.ip && <span className="font-mono text-xs text-muted-foreground">{vm.ip}</span>}
                                  <Badge variant="outline">{vm.zone.toUpperCase()}</Badge>
                                  <Badge variant="outline">{vm.cell}</Badge>
                                  {vm.roleTag && <Badge variant="secondary">{vm.roleTag}</Badge>}
                                  {vm.viewOnly && <Badge className={statusBadge("info")}>View only (server enforced)</Badge>}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Button asChild variant="outline" size="sm">
                                    <a
                                      href={`/novnc-console.html?vmId=${vm.proxmoxId}&vmName=${encodeURIComponent(vm.name)}`}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      {vm.viewOnly ? "View console" : "Open console"}
                                    </a>
                                  </Button>
                                  {vm.canPower && (
                                    <>
                                      <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void powerVm(vm.proxmoxId, "start")}>
                                        Start
                                      </Button>
                                      <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void powerVm(vm.proxmoxId, "reset")}>
                                        Restart
                                      </Button>
                                      <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void powerVm(vm.proxmoxId, "stop")}>
                                        Stop
                                      </Button>
                                    </>
                                  )}
                                  {view.canManage && (
                                    <Button type="button" size="sm" variant="ghost" onClick={() => void removeVm(vm.proxmoxId)}>
                                      Unmap
                                    </Button>
                                  )}
                                </div>
                              </li>
                            ))}
                          </ul>
                        )}
                      </CardContent>
                    </Card>
                  )
                })
              )}
            </div>
          )}

          {tab === "effects" && view.canSeeEffects && (
            <div className="space-y-6">
              {view.canChooseEffect && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-base font-semibold">Propose red effect</CardTitle>
                  </CardHeader>
                  <CardContent className="grid gap-4 md:grid-cols-4">
                    <div className="space-y-2">
                      <Label htmlFor="effect-slot">Target blue team</Label>
                      <select
                        id="effect-slot"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={effectSlotId}
                        onChange={(e) => {
                          setEffectSlotId(e.target.value)
                          setTargetVm("")
                        }}
                      >
                        {view.slots.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.rangeId})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-effect">Effect</Label>
                      <select
                        id="exercise-effect"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={catalogId}
                        onChange={(e) => setCatalogId(e.target.value)}
                      >
                        {view.catalog.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label} {item.mitreTechnique ? `(${item.mitreTechnique})` : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-target">Blue target VM</Label>
                      <select
                        id="exercise-target"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={targetVm}
                        onChange={(e) => setTargetVm(e.target.value)}
                      >
                        <option value="">Select a blue VM</option>
                        {filteredEffectTargets.map((vm) => (
                          <option key={vm.proxmoxId} value={vm.proxmoxId}>
                            {vm.name} ({vm.zone.toUpperCase()})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-param">
                        {firstParamKey ? selectedCatalogItem?.paramLabels?.[firstParamKey] || firstParamKey : "Parameter"}
                      </Label>
                      <Input
                        id="exercise-param"
                        value={paramValue}
                        onChange={(e) => setParamValue(e.target.value)}
                        placeholder={firstParamKey ? selectedCatalogItem?.defaultParams?.[firstParamKey] || "" : "Optional"}
                      />
                    </div>
                    <div className="flex items-center justify-between md:col-span-4">
                      <p className="text-xs text-muted-foreground">
                        Proposing records the effect as <strong>pending</strong>. Nothing executes until White Cell, Control, or Admin approves it.
                      </p>
                      <Button type="button" disabled={busy !== null} onClick={() => void chooseEffect()}>
                        Queue effect for approval
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}

              <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                  <CardTitle className="text-base font-semibold">Per-slot Caldera connector</CardTitle>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                      value={calderaSlotId}
                      onChange={(e) => setCalderaSlotId(e.target.value)}
                    >
                      {view.slots.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.rangeId})
                        </option>
                      ))}
                    </select>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void loadCaldera(selectedId, calderaSlotId)}
                    >
                      Refresh
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy !== null || !caldera?.reachable}
                      onClick={() => void calderaAction(calderaSlotId, "sync_pending_links")}
                    >
                      Sync paused steps
                    </Button>
                    {view.canKillCaldera && (
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={busy !== null || !caldera?.configured}
                        onClick={() => void calderaAction(calderaSlotId, "kill_all")}
                      >
                        Kill all ops
                      </Button>
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  {!caldera || !caldera.configured ? (
                    <p className="text-muted-foreground">
                      Caldera is not configured for this slot yet. Set the slot&apos;s Caldera URL and API key in <strong>Slots &amp; Cells</strong>.
                    </p>
                  ) : !caldera.reachable ? (
                    <p className="text-destructive">Caldera unreachable: {caldera.error || "connection failed"}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                        <span>Agents: <strong>{caldera.agents.length}</strong></span>
                        <span>Adversaries: <strong>{caldera.adversaries.length}</strong></span>
                        <span>Operations: <strong>{caldera.operations.length}</strong></span>
                      </div>
                      {view.canChooseEffect && caldera.adversaries.length > 0 && (
                        <div className="flex flex-wrap items-end gap-2 pt-1">
                          <div className="space-y-1">
                            <Label htmlFor="caldera-adv">Start manual-mode Caldera operation</Label>
                            <select
                              id="caldera-adv"
                              className="flex h-9 rounded-md border border-input bg-background px-3 text-sm"
                              value={selectedAdversaryId}
                              onChange={(e) => setSelectedAdversaryId(e.target.value)}
                            >
                              {caldera.adversaries.map((adv) => (
                                <option key={adv.adversary_id} value={adv.adversary_id}>
                                  {adv.name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => void calderaAction(calderaSlotId, "start_manual_operation")}
                          >
                            Start manual op
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold">Red effects approval queue &amp; log</CardTitle>
                </CardHeader>
                <CardContent>
                  {view.effects.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No red effects have been proposed yet.</p>
                  ) : (
                    <ul className="space-y-3">
                      {view.effects.map((effect) => {
                        const slot = effect.slotId ? slotById.get(effect.slotId) : undefined
                        return (
                          <li key={effect.id} className="rounded-md border border-border p-3 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{effect.label}</span>
                                {slot && <Badge variant="outline">{slot.name}</Badge>}
                                {effect.mitreTechnique && <Badge variant="secondary">{effect.mitreTechnique}</Badge>}
                                <Badge
                                  className={statusBadge(
                                    effect.status === "pending"
                                      ? "warning"
                                      : effect.status === "rejected" || effect.status === "killed"
                                        ? "neutral"
                                        : effect.status === "failed"
                                          ? "error"
                                          : "success",
                                  )}
                                >
                                  {effect.status}
                                </Badge>
                              </div>
                              <div className="flex gap-2">
                                {view.canApproveEffect && effect.status === "pending" && (
                                  <>
                                    <Button type="button" size="sm" disabled={busy !== null} onClick={() => void decideEffect(effect.id, "approve")}>
                                      Approve &amp; send
                                    </Button>
                                    <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void decideEffect(effect.id, "reject")}>
                                      Reject
                                    </Button>
                                  </>
                                )}
                                {view.canKillCaldera && (effect.status === "pending" || effect.status === "sent") && (
                                  <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void decideEffect(effect.id, "kill")}>
                                    Kill
                                  </Button>
                                )}
                              </div>
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              Proposed by {effect.chosenBy}
                              {effect.decidedBy ? ` · Decided by ${effect.decidedBy}` : ""}
                              {effect.targetProxmoxId ? ` · Target VMID ${effect.targetProxmoxId}` : ""}
                              {effect.calderaOperationId ? ` · Caldera op ${effect.calderaOperationId.slice(0, 8)}` : ""}
                            </p>
                            {effect.errorMessage && (
                              <p className="mt-1 text-xs text-destructive">{effect.errorMessage}</p>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>
          )}

          {tab === "injects" && (
            <div className="space-y-6">
              {view.canManageClockAndInjects && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-base font-semibold">Create white-cell inject</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-3">
                      <div className="space-y-2">
                        <Label htmlFor="inj-title">Title</Label>
                        <Input id="inj-title" value={injectTitle} onChange={(e) => setInjectTitle(e.target.value)} />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="inj-audience">Audience</Label>
                        <select
                          id="inj-audience"
                          className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                          value={injectAudience}
                          onChange={(e) => setInjectAudience(e.target.value as ExerciseInjectAudience)}
                        >
                          <option value="blue">Blue cell</option>
                          <option value="red">Red cell</option>
                          <option value="white">White cell</option>
                          <option value="all">All cells</option>
                        </select>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="inj-slot">Target team</Label>
                        <select
                          id="inj-slot"
                          className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                          value={injectSlotId}
                          onChange={(e) => setInjectSlotId(e.target.value)}
                        >
                          <option value="">All blue teams</option>
                          {view.slots.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="inj-body">Message</Label>
                      <textarea
                        id="inj-body"
                        rows={3}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={injectBody}
                        onChange={(e) => setInjectBody(e.target.value)}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={injectDeliverNow}
                          onChange={(e) => setInjectDeliverNow(e.target.checked)}
                        />
                        Deliver immediately
                      </label>
                      <Button type="button" disabled={busy !== null} onClick={() => void createInject()}>
                        Send / schedule inject
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}

              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold">Inject feed</CardTitle>
                </CardHeader>
                <CardContent>
                  {view.injects.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No injects yet.</p>
                  ) : (
                    <ul className="space-y-3">
                      {view.injects.map((inj) => (
                        <li key={inj.id} className="rounded-md border border-border p-3 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">{inj.title}</span>
                              <Badge variant="outline">{inj.audience}</Badge>
                              <Badge className={statusBadge(inj.status === "delivered" ? "success" : inj.status === "cancelled" ? "neutral" : "warning")}>
                                {inj.status}
                              </Badge>
                              {inj.offsetMinutes != null && (
                                <span className="font-mono text-xs text-muted-foreground">T+{inj.offsetMinutes}m</span>
                              )}
                            </div>
                            <div className="flex gap-2">
                              {view.canManageClockAndInjects && inj.status === "scheduled" && (
                                <>
                                  <Button type="button" size="sm" onClick={() => void updateInject(inj.id, "deliver")}>
                                    Deliver now
                                  </Button>
                                  <Button type="button" size="sm" variant="outline" onClick={() => void updateInject(inj.id, "cancel")}>
                                    Cancel
                                  </Button>
                                </>
                              )}
                              {inj.status === "delivered" && !inj.acknowledgedBy && (
                                <Button type="button" size="sm" variant="outline" onClick={() => void updateInject(inj.id, "acknowledge")}>
                                  Acknowledge
                                </Button>
                              )}
                            </div>
                          </div>
                          <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{inj.body}</p>
                          {inj.acknowledgedBy && (
                            <p className="mt-1 text-xs text-emerald-400">Acknowledged by {inj.acknowledgedBy}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>
          )}

          {tab === "setup" && view.canControl && (
            <div className="space-y-6">
              {view.canManage && (
                <Card>
                  <CardHeader className="flex flex-row items-center justify-between space-y-0">
                    <CardTitle className="text-base font-semibold">Blue team slots (1 Ludus range per team)</CardTitle>
                    <Button type="button" size="sm" variant="destructive" onClick={() => void deleteExercise()}>
                      Delete exercise
                    </Button>
                  </CardHeader>
                  <CardContent className="space-y-6">
                    <div className="grid gap-4 md:grid-cols-3">
                      <div className="space-y-2">
                        <Label htmlFor="slot-name">Team name</Label>
                        <Input id="slot-name" value={slotName} onChange={(e) => setSlotName(e.target.value)} placeholder="Blue Team 2" />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="slot-range">Range ID</Label>
                        <Input id="slot-range" value={slotRangeId} onChange={(e) => setSlotRangeId(e.target.value)} placeholder="CPT2" />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="slot-bp">Blueprint ID</Label>
                        <Input id="slot-bp" value={slotBlueprint} onChange={(e) => setSlotBlueprint(e.target.value)} />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="slot-caldera-url">Caldera URL (VLAN 99)</Label>
                        <Input
                          id="slot-caldera-url"
                          value={slotCalderaUrl}
                          onChange={(e) => setSlotCalderaUrl(e.target.value)}
                          placeholder="http://10.2.99.10:8888"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="slot-caldera-key">Caldera red API key</Label>
                        <Input
                          id="slot-caldera-key"
                          type="password"
                          value={slotCalderaKey}
                          onChange={(e) => setSlotCalderaKey(e.target.value)}
                          placeholder="Encrypted at rest"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="slot-caldera-transport">Caldera transport</Label>
                        <select
                          id="slot-caldera-transport"
                          className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                          value={slotCalderaTransport}
                          onChange={(e) => setSlotCalderaTransport(e.target.value as ExerciseCalderaTransport)}
                        >
                          <option value="direct">Direct HTTP(S)</option>
                          <option value="ssh_tunnel">SSH tunnel via Ludus host</option>
                          <option value="guest_agent">QEMU guest-agent relay (air-gapped)</option>
                        </select>
                      </div>
                    </div>
                    <Button type="button" disabled={busy !== null} onClick={() => void addSlot()}>
                      Add blue-team slot
                    </Button>

                    {view.slots.length > 0 && (
                      <ul className="space-y-3 pt-2">
                        {view.slots.map((slot) => (
                          <li key={slot.id} className="rounded-md border border-border p-3 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{slot.name}</span>
                                <Badge variant="outline">{slot.rangeId}</Badge>
                                <Badge variant="secondary">{slot.calderaTransport}</Badge>
                                {slot.calderaUrl && <span className="font-mono text-xs text-muted-foreground">{slot.calderaUrl}</span>}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "provision")}>
                                  Build / deploy
                                </Button>
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "sync_vms")}>
                                  Sync VMs
                                </Button>
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "clean_snapshot")}>
                                  Clean snapshot
                                </Button>
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "reset")}>
                                  Reset slot
                                </Button>
                                <Button type="button" size="sm" variant="ghost" onClick={() => void deleteSlot(slot.id)}>
                                  Remove
                                </Button>
                              </div>
                            </div>
                            {slot.lastError && <p className="mt-1 text-xs text-destructive">{slot.lastError}</p>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </CardContent>
                </Card>
              )}

              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold">Assign users to cells</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid gap-4 md:grid-cols-4">
                    <div className="space-y-2">
                      <Label htmlFor="exercise-user">Username</Label>
                      <Input id="exercise-user" value={memberName} onChange={(e) => setMemberName(e.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-cell">Cell</Label>
                      <select
                        id="exercise-cell"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={memberCell}
                        onChange={(e) => setMemberCell(e.target.value as ExerciseCell)}
                      >
                        <option value="blue">Blue (team analyst)</option>
                        <option value="red">Red (offensive)</option>
                        <option value="white">White (trainer / assessor)</option>
                        <option value="control">Exercise control</option>
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-member-slot">Slot</Label>
                      <select
                        id="exercise-member-slot"
                        disabled={Boolean(view.memberSlotId)}
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm disabled:opacity-50"
                        value={effectiveMemberSlotId}
                        onChange={(e) => setMemberSlotId(e.target.value)}
                      >
                        {memberCell !== "blue" && !view.memberSlotId ? <option value="">All slots</option> : null}
                        {view.slots.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.rangeId})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-end">
                      <Button type="button" disabled={busy !== null} onClick={() => void addMember()}>
                        Assign user
                      </Button>
                    </div>
                  </div>
                  {view.members.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No users are assigned to this exercise.</p>
                  ) : (
                    <ul className="space-y-1.5 text-sm">
                      {view.members.map((member) => (
                        <li key={member.username} className="flex items-center justify-between rounded-md border border-border px-3 py-1.5">
                          <span>
                            <strong>{member.username}</strong> — {member.cell}
                            {member.slotId ? ` (${slotById.get(member.slotId)?.name ?? member.slotId})` : " (all slots)"}
                          </span>
                          <Button type="button" size="sm" variant="ghost" onClick={() => void removeMember(member.username)}>
                            Remove
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>

              {view.canManage && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-base font-semibold">Manual VM mapping override</CardTitle>
                  </CardHeader>
                  <CardContent className="grid gap-4 md:grid-cols-5">
                    <div className="space-y-2">
                      <Label htmlFor="exercise-vm-slot">Slot</Label>
                      <select
                        id="exercise-vm-slot"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={vmSlotId}
                        onChange={(e) => setVmSlotId(e.target.value)}
                      >
                        {view.slots.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-vm-name">VM name</Label>
                      <Input id="exercise-vm-name" value={vmName} onChange={(e) => setVmName(e.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-vm-id">Proxmox VMID</Label>
                      <Input id="exercise-vm-id" value={vmId} onChange={(e) => setVmId(e.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-vm-cell">VM cell</Label>
                      <select
                        id="exercise-vm-cell"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={vmCell}
                        onChange={(e) => setVmCell(e.target.value as "blue" | "red")}
                      >
                        <option value="blue">Blue</option>
                        <option value="red">Red</option>
                      </select>
                    </div>
                    <div className="flex items-end">
                      <Button type="button" disabled={busy !== null} onClick={() => void addVm()}>
                        Map VM
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}
            </div>
          )}

          {tab === "scenarios" && view.canManageScenarios && (
            <div className="space-y-6">
              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0">
                  <CardTitle className="text-base font-semibold">Versioned scenarios (YAML)</CardTitle>
                  {view.canControl && (
                    <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void seedDefaultScenario()}>
                      Seed default IT + OT scenario
                    </Button>
                  )}
                </CardHeader>
                <CardContent className="space-y-4">
                  {scenarios.length > 0 && (
                    <ul className="space-y-2 text-sm">
                      {scenarios.map((sc) => (
                        <li key={sc.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{sc.name}</span>
                            <Badge variant="outline">v{sc.version}</Badge>
                            <Badge className={statusBadge(sc.status === "approved" ? "success" : sc.status === "in_review" ? "warning" : "neutral")}>
                              {sc.status}
                            </Badge>
                          </div>
                          <div className="flex gap-1.5">
                            <Button type="button" size="sm" variant="ghost" onClick={() => setScenarioYaml(sc.yamlContent)}>
                              Load into editor
                            </Button>
                            {sc.status !== "approved" && (
                              <Button type="button" size="sm" variant="outline" onClick={() => void reviewScenario(sc.id, "approved")}>
                                Approve
                              </Button>
                            )}
                            {sc.status !== "archived" && (
                              <Button type="button" size="sm" variant="ghost" onClick={() => void reviewScenario(sc.id, "archived")}>
                                Archive
                              </Button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}

                  {view.canControl && (
                    <div className="space-y-2">
                      <Label htmlFor="scenario-yaml">Author new scenario YAML version</Label>
                      <textarea
                        id="scenario-yaml"
                        rows={10}
                        className="w-full rounded-md border border-input bg-background p-3 font-mono text-xs"
                        value={scenarioYaml}
                        onChange={(e) => setScenarioYaml(e.target.value)}
                      />
                      <Button type="button" disabled={busy !== null} onClick={() => void saveScenarioVersion()}>
                        Validate &amp; save new version
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold">Gateway inbox (air-gap bridge)</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4 text-sm">
                  {view.canManage && (
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="space-y-1">
                        <Label htmlFor="gw-name">Register gateway mini PC</Label>
                        <Input
                          id="gw-name"
                          value={newGatewayName}
                          onChange={(e) => setNewGatewayName(e.target.value)}
                          placeholder="unit-gateway-01"
                        />
                      </div>
                      <Button type="button" disabled={busy !== null} onClick={() => void createGateway()}>
                        Register &amp; issue token
                      </Button>
                    </div>
                  )}
                  {createdGatewayToken && (
                    <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 font-mono text-xs">
                      Gateway token (shown once — copy now): <strong>{createdGatewayToken}</strong>
                    </div>
                  )}

                  {gateways.length > 0 && (
                    <ul className="space-y-2">
                      {gateways.map((gw) => (
                        <li key={gw.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{gw.name}</span>
                            <Badge className={statusBadge(gw.status === "active" ? "success" : "error")}>
                              {gw.status}
                            </Badge>
                            <span className="text-xs text-muted-foreground">
                              Cap: {gw.maxProposalsPerHour}/hr · {Math.round(gw.maxPayloadBytes / 1024)} KiB
                            </span>
                          </div>
                          {view.canManage && (
                            <Button
                              type="button"
                              size="sm"
                              variant={gw.status === "active" ? "destructive" : "outline"}
                              onClick={() => void toggleGatewayPlug(gw.id, gw.status === "active")}
                            >
                              {gw.status === "active" ? "Unplug gateway" : "Replug gateway"}
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="space-y-2">
                    <h4 className="font-medium">Incoming proposals ({gatewayProposals.filter((p) => p.status === "pending").length} pending)</h4>
                    {gatewayProposals.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No proposals in the inbox. ({gatewayWork.length} work items tracked.)</p>
                    ) : (
                      <ul className="space-y-2">
                        {gatewayProposals.map((prop) => (
                          <li key={prop.id} className="rounded-md border border-border p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{prop.title}</span>
                                <Badge variant="outline">{prop.kind}</Badge>
                                <Badge className={statusBadge(prop.status === "pending" ? "warning" : prop.status === "accepted" ? "success" : "neutral")}>
                                  {prop.status}
                                </Badge>
                              </div>
                              {prop.status === "pending" && (
                                <div className="flex gap-1.5">
                                  <Button type="button" size="sm" onClick={() => void decideProposal(prop.id, "accept")}>
                                    Accept
                                  </Button>
                                  <Button type="button" size="sm" variant="outline" onClick={() => void decideProposal(prop.id, "reject")}>
                                    Reject
                                  </Button>
                                </div>
                              )}
                            </div>
                            {prop.summary && <p className="mt-1 text-xs text-muted-foreground">{prop.summary}</p>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </CardContent>
              </Card>
            </div>
          )}
        </>
      )}
    </div>
  )
}
