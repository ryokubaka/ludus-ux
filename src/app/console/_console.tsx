"use client"

import { Suspense, useEffect, useRef, useState, useCallback, useMemo } from "react"
import { useSearchParams } from "next/navigation"
import Link from "next/link"
import { ludusApi } from "@/lib/ui/api"
import {
  clearVmPartialListStreak,
  dedupeVMs,
  resolveVmListForRangeQuery,
} from "@/lib/ui/dashboard-vm-merge"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useRange } from "@/lib/range/range-context"
import type { RangeObject, VMObject } from "@/lib/core/types"
import {
  Monitor,
  ChevronDown,
  LayoutDashboard,
  RefreshCw,
  Circle,
  Layers,
  Download,
  ExternalLink,
  Power,
  PowerOff,
  RotateCw,
  Loader2,
} from "lucide-react"
import { cn } from "@/lib/core/utils"
import { vmIsRunning } from "@/lib/ui/dashboard-vm-merge"
import { vmDisplayName as powerVmName, restartRangeVms, waitForVmPowerConfirmation } from "@/lib/proxmox/wait-for-vm-power-state"
import { isLudusAwaitResponseTimeoutMessage, tryToastLudusSlowHttpError } from "@/lib/ludus/ludus-timeout-ui"
import { useToast } from "@/hooks/use-toast"
import { useConfirm } from "@/hooks/use-confirm"
import { ConfirmBar } from "@/components/ui/confirm-bar"

interface FlatVM extends Omit<VMObject, "poweredOn"> {
  poweredOn?: boolean
  rangeID: string
  exerciseId?: string
  canPower?: boolean
}

function vmDisplayName(vm: Pick<VMObject, "name" | "vmName" | "ID">) {
  return vm.name || vm.vmName || `vm-${vm.ID}`
}

export function ConsolePageClient() {
  return (
    <Suspense fallback={null}>
      <ConsolePageInner />
    </Suspense>
  )
}

function ConsolePageInner() {
  const searchParams = useSearchParams()
  const { ranges: accessibleRanges, selectedRangeId, selectRange } = useRange()
  const scopeTag = useEffectiveScopeTag()

  useEffect(() => {
    clearVmPartialListStreak()
  }, [selectedRangeId, scopeTag])

  // All VMs keyed by rangeID — fetched once per range on selection
  const [allVms, setAllVms] = useState<FlatVM[]>([])
  const [loading, setLoading] = useState(false)
  const [consoleViewOnly, setConsoleViewOnly] = useState(false)

  // Range picker dropdown
  const [rangePickerOpen, setRangePickerOpen] = useState(false)
  const rangePickerRef = useRef<HTMLDivElement>(null)

  // Currently displayed VM
  const [activeVm, setActiveVm] = useState<FlatVM | null>(null)

  // Iframe src — changing it reloads the iframe
  const [iframeSrc, setIframeSrc] = useState<string>("")

  /** Brief spin on reconnect so the toolbar icon visibly reacts. */
  const [reconnectingConsole, setReconnectingConsole] = useState(false)

  // Whether the VM picker dropdown is open
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerRef = useRef<HTMLDivElement>(null)

  // .vv download state
  const [downloadingVv, setDownloadingVv] = useState(false)
  const [powerPending, setPowerPending] = useState<"on" | "off" | "restart" | null>(null)
  const { toast } = useToast()
  const { pendingAction: pendingConfirm, confirm, cancelConfirm, commitConfirm } = useConfirm()

  // VMs visible in the picker — filtered to the selected range, deduplicated by proxmoxID.
  // Brokered exercise VMs are always kept visible when the user has no personal range selected
  // or when the selected range matches their exercise slot.
  const vms = useMemo<FlatVM[]>(() => {
    const list = selectedRangeId
      ? allVms.filter((v) => v.rangeID === selectedRangeId || v.rangeID.startsWith("exercise:"))
      : allVms
    const seen = new Set<number | string>()
    const deduped = list.filter((v) => {
      const key = v.proxmoxID ?? v.ID
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return [...deduped].sort((a, b) =>
      vmDisplayName(a).localeCompare(vmDisplayName(b), undefined, { sensitivity: "base" })
    )
  }, [allVms, selectedRangeId])

  // Fetch VMs for the currently selected range (or all ranges if none selected)
  const fetchVms = useCallback(async (rangeId?: string) => {
    setLoading(true)
    try {
      const res = await ludusApi.getRangeStatus(rangeId)
      if (res.data) {
        const ranges = Array.isArray(res.data) ? res.data : [res.data]
        let mergedFlat: FlatVM[] = []
        setAllVms((prev) => {
          const flat: FlatVM[] = []
          for (const range of ranges) {
            const rid = range.rangeID || range.name || "range"
            const rawVMs = range.VMs || (range as RangeObject & { vms?: VMObject[] }).vms || []
            const newVMs = dedupeVMs(rawVMs)
            const prevVMs = prev.filter((v): v is FlatVM & VMObject => v.rangeID === rid && v.poweredOn !== undefined)
            const stateUpper = (range.rangeState || "").toString().toUpperCase()
            const vmList = resolveVmListForRangeQuery({
              data: range as RangeObject,
              newVMs,
              prevVMs,
              stateUpper,
              scopeTag,
              rangeId: rid,
            }).vms
            for (const vm of vmList) {
              flat.push({ ...vm, rangeID: rid })
            }
          }
          mergedFlat = flat
          const freshKeys = new Set(ranges.map((r) => r.rangeID || r.name || "range"))
          const other = prev.filter((v) => !freshKeys.has(v.rangeID))
          return [...other, ...flat]
        })

        // Pre-select VM from URL query param
        const paramId = searchParams.get("vmId")
        const paramName = searchParams.get("vmName")
        if (paramId && !activeVm) {
          const found = mergedFlat.find((v) => String(v.proxmoxID) === paramId)
          const vm = found || ({
            proxmoxID: parseInt(paramId),
            name: paramName || `vm-${paramId}`,
            rangeID: rangeId || "",
          } as FlatVM)
          activateVm(vm)
        }
      }
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, scopeTag])

  // Fetch VMs whenever the selected range changes.
  // Skip the fetch until we have a real rangeId — avoids a noisy "fetch all"
  // call while the range context is still hydrating from sessionStorage.
  useEffect(() => {
    if (!selectedRangeId) return
    fetchVms(selectedRangeId)
  }, [fetchVms, selectedRangeId])

  // Also load brokered exercise VMs visible to the signed-in cell so cell users
  // who have no direct Ludus range permissions can still open consoles from /console.
  useEffect(() => {
    let cancelled = false
    fetch("/api/exercise/console")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: {
        vms?: Array<{
          proxmoxId: number
          name: string
          ip?: string | null
          rangeId: string
          slotName: string
          exerciseId: string
          canPower: boolean
        }>
      } | null) => {
        if (cancelled || !data?.vms?.length) return
        const exerciseFlat: FlatVM[] = data.vms.map((vm) => ({
          ID: vm.proxmoxId,
          proxmoxID: vm.proxmoxId,
          rangeNumber: 0,
          name: `${vm.name} (${vm.slotName})`,
          ip: vm.ip || "",
          rangeID: `exercise:${vm.rangeId}`,
          exerciseId: vm.exerciseId,
          canPower: vm.canPower,
        }))
        setAllVms((prev) => {
          const existingIds = new Set(prev.map((v) => v.proxmoxID))
          const added = exerciseFlat.filter((v) => !existingIds.has(v.proxmoxID))
          return added.length > 0 ? [...prev, ...added] : prev
        })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [scopeTag])

  // A URL-opened console can start from a stub VM. Replace it once the range list has power state.
  useEffect(() => {
    setActiveVm((current) => {
      if (!current?.proxmoxID) return current
      const fresh = allVms.find((v) => v.proxmoxID === current.proxmoxID)
      if (!fresh) return current
      if (
        fresh.poweredOn === current.poweredOn &&
        fresh.powerState === current.powerState &&
        fresh.name === current.name &&
        fresh.rangeID === current.rangeID
      ) return current
      return { ...current, ...fresh }
    })
  }, [allVms])

  // Close VM picker when clicking outside
  useEffect(() => {
    function handler(e: MouseEvent) {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false)
      }
      if (rangePickerRef.current && !rangePickerRef.current.contains(e.target as Node)) {
        setRangePickerOpen(false)
      }
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [])

  function activateVm(vm: FlatVM) {
    setActiveVm(vm)
    const vmid = String(vm.proxmoxID)
    const name = encodeURIComponent(vm.name)
    setIframeSrc(`/novnc-console.html?vmId=${vmid}&vmName=${name}`)
    setPickerOpen(false)
    void fetch(`/api/exercise/console?vmId=${encodeURIComponent(vmid)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { viewOnly?: boolean } | null) => setConsoleViewOnly(!!data?.viewOnly))
      .catch(() => setConsoleViewOnly(false))
  }

  async function downloadVv() {
    if (!activeVm) return
    const vmid = String(activeVm.proxmoxID)
    const name = encodeURIComponent(activeVm.name)
    setDownloadingVv(true)
    try {
      const res = await fetch(`/api/console/spice?vmId=${vmid}&vmName=${name}`)
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string }
        console.error("SPICE download failed:", d.error || `HTTP ${res.status}`)
        return
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `${activeVm.name.replace(/[^a-zA-Z0-9._-]/g, "_")}.vv`
      document.body.appendChild(a); a.click(); document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } finally {
      setDownloadingVv(false)
    }
  }

  function reloadConsole() {
    if (!activeVm) return
    setReconnectingConsole(true)
    // Force reload by briefly clearing then restoring src
    setIframeSrc("")
    setTimeout(() => {
      const vmid = String(activeVm.proxmoxID)
      const name = encodeURIComponent(activeVm.name)
      setIframeSrc(`/novnc-console.html?vmId=${vmid}&vmName=${name}`)
    }, 50)
    window.setTimeout(() => setReconnectingConsole(false), 600)
  }

  const vmRunning = activeVm ? vmIsRunning(activeVm) : false
  const powerKnown = activeVm ? activeVm.poweredOn !== undefined || activeVm.powerState !== undefined : false

  function rememberPower(proxmoxID: number, on: boolean) {
    const powerState = on ? "running" : "stopped"
    setActiveVm((vm) => (vm && vm.proxmoxID === proxmoxID ? { ...vm, poweredOn: on, powerState } : vm))
    setAllVms((prev) => prev.map((v) => (v.proxmoxID === proxmoxID ? { ...v, poweredOn: on, powerState } : v)))
  }

  async function runPower(action: "on" | "off" | "restart") {
    if (!activeVm) return
    const name = powerVmName(activeVm)
    const rangeId = activeVm.rangeID || selectedRangeId || undefined
    const proxmoxID = activeVm.proxmoxID
    if (activeVm.exerciseId) {
      setPowerPending(action)
      try {
        const res = await fetch(
          `/api/exercise/${encodeURIComponent(activeVm.exerciseId)}/vms/${proxmoxID}/power`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: action === "on" ? "start" : action === "off" ? "stop" : "reset" }),
          },
        )
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        if (!res.ok) {
          toast({ variant: "destructive", title: "Power action failed", description: data.error || name })
          return
        }
        rememberPower(proxmoxID, action !== "off")
        toast({
          title: action === "on" ? "Powered on" : action === "off" ? "Powered off" : "Restarted",
          description: name,
        })
        if (action !== "off") reloadConsole()
      } finally {
        setPowerPending(null)
      }
      return
    }
    if (!rangeId) {
      toast({ variant: "destructive", title: "No range", description: "Select a range before changing power." })
      return
    }
    setPowerPending(action)
    const noteSlow = (error: string) => {
      if (!isLudusAwaitResponseTimeoutMessage(error)) return false
      return tryToastLudusSlowHttpError({
        toast,
        error,
        slowTitle: "Slow response from Ludus",
        onSlow: () => { void fetchVms(rangeId) },
      })
    }
    try {
      if (action === "restart") {
        toast({ title: "Restarting", description: `${name} will power off, then power back on.` })
        const restarted = await restartRangeVms({
          rangeId,
          vmNames: [name],
          continueAfterError: isLudusAwaitResponseTimeoutMessage,
          powerOff: async () => {
            const result = await ludusApi.powerOff([name], rangeId)
            if (result.error) noteSlow(result.error)
            return result
          },
          powerOn: async () => {
            const result = await ludusApi.powerOn([name], rangeId)
            if (result.error) noteSlow(result.error)
            return result
          },
          fetchStatus: () => ludusApi.getRangeStatus(rangeId),
        })
        void fetchVms(rangeId)
        if (restarted.ok) {
          rememberPower(proxmoxID, true)
          toast({ title: "Restart confirmed", description: `${name} is running` })
          reloadConsole()
        } else if ("error" in restarted) {
          toast({ variant: "destructive", title: "Restart failed", description: restarted.error })
        } else if (restarted.via === "timeout") {
          toast({
            variant: "destructive",
            title: "Restart not confirmed yet",
            description: `${name} may still be ${restarted.phase === "off" ? "stopping" : "starting"}.`,
          })
        }
        return
      }

      const result = action === "on"
        ? await ludusApi.powerOn([name], rangeId)
        : await ludusApi.powerOff([name], rangeId)
      if (result.error && !noteSlow(result.error)) {
        toast({ variant: "destructive", title: "Error", description: result.error })
        return
      }
      if (!result.error) {
        toast({
          title: action === "on" ? "Powering on" : "Powering off",
          description: `${name} — waiting for confirmation…`,
        })
      }
      void fetchVms(rangeId)
      const wait = await waitForVmPowerConfirmation({
        rangeId,
        vmNames: [name],
        action,
        fetchStatus: () => ludusApi.getRangeStatus(rangeId),
      })
      void fetchVms(rangeId)
      if (wait.ok) {
        rememberPower(proxmoxID, action === "on")
        toast({
          title: action === "on" ? "Power on confirmed" : "Power off confirmed",
          description: name,
        })
        if (action === "on") reloadConsole()
      } else if (wait.via === "timeout") {
        toast({
          variant: "destructive",
          title: "Power state not confirmed yet",
          description: `${name} may still be ${action === "on" ? "starting" : "stopping"}.`,
        })
      }
    } finally {
      setPowerPending(null)
    }
  }

  function askPower(action: "on" | "off" | "restart") {
    if (!activeVm || powerPending) return
    const name = powerVmName(activeVm)
    const label = action === "restart"
      ? `Restart ${name}? It powers off, then back on.`
      : action === "on"
        ? `Power on ${name}?`
        : `Power off ${name}?`
    confirm(label, () => { void runPower(action) })
  }

  return (
    <div className="flex flex-col bg-black" style={{ height: "100vh", overflow: "hidden" }}>
      {/* ── Top toolbar ───────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-3 px-4 py-2 bg-zinc-900 border-b border-zinc-800 shrink-0 min-h-11">
        {/* Back to dashboard */}
        <Link
          href="/"
          className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200 transition-colors mr-2"
        >
          <LayoutDashboard className="h-3.5 w-3.5" />
          <span>Dashboard</span>
        </Link>

        <div className="h-4 w-px bg-zinc-700" />

        <Monitor className="h-3.5 w-3.5 text-purple-400 shrink-0" />
        <span className="text-xs text-zinc-400 shrink-0">Console</span>

        {/* Range picker — always rendered so the active range is always visible */}
        <div ref={rangePickerRef} className="relative ml-2">
          <button
            onClick={() => setRangePickerOpen((o) => !o)}
            disabled={accessibleRanges.length === 0}
            className="flex items-center gap-2 px-3 py-1 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 disabled:cursor-default text-xs text-zinc-200 transition-colors"
          >
            <Layers className="h-3 w-3 text-purple-400 shrink-0" />
            <span className="max-w-[160px] truncate">
              {selectedRangeId ?? (accessibleRanges.length === 0 ? "Loading…" : "Select range…")}
            </span>
            <ChevronDown className="h-3 w-3 text-zinc-400 ml-1" />
          </button>
          {rangePickerOpen && accessibleRanges.length > 0 && (
            <div className="absolute left-0 top-full mt-1 min-w-full w-max max-w-[32rem] bg-zinc-900 border border-zinc-700 rounded shadow-xl z-50 max-h-64 overflow-y-auto">
              {accessibleRanges.map((r) => (
                <button
                  key={r.rangeID}
                  onClick={() => { selectRange(r.rangeID); setRangePickerOpen(false) }}
                  className={`w-full flex items-center gap-2 px-4 py-2 text-left hover:bg-zinc-800 transition-colors text-xs ${
                    selectedRangeId === r.rangeID ? "text-purple-400 bg-zinc-800/80" : "text-zinc-200"
                  }`}
                >
                  <span className="font-mono whitespace-nowrap">{r.rangeID}</span>
                  {selectedRangeId === r.rangeID && <span className="ml-4 text-[10px] text-purple-400 shrink-0">active</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* VM picker */}
        <div ref={pickerRef} className="relative ml-2">
          <button
            onClick={() => setPickerOpen((o) => !o)}
            className="flex items-center gap-2 px-3 py-1 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 transition-colors"
          >
            {activeVm ? (
              <>
                <Circle
                  className={`h-2 w-2 shrink-0 ${activeVm.poweredOn === undefined ? "text-zinc-500" : activeVm.poweredOn ? "fill-status-success text-status-success" : "fill-zinc-500 text-zinc-500"}`}
                />
                <span className="max-w-[220px] truncate">{activeVm.name}</span>
              </>
            ) : (
              <span className="text-zinc-500">Select a VM…</span>
            )}
            <ChevronDown className="h-3 w-3 text-zinc-400 ml-1" />
          </button>

          {pickerOpen && (
            <div className="absolute left-0 top-full mt-1 min-w-full w-max max-w-[min(90vw,_48rem)] bg-zinc-900 border border-zinc-700 rounded shadow-xl z-50 max-h-80 overflow-y-auto">
              {loading ? (
                <div className="px-4 py-3 text-xs text-zinc-500 whitespace-nowrap">Loading VMs…</div>
              ) : !selectedRangeId ? (
                <div className="px-4 py-3 text-xs text-zinc-500 whitespace-nowrap">Select a range first using the range picker.</div>
              ) : vms.length === 0 ? (
                <div className="px-4 py-3 text-xs text-zinc-500 whitespace-nowrap">No VMs in <span className="font-mono text-zinc-400">{selectedRangeId}</span>. Deploy first.</div>
              ) : (
                vms.map((vm) => (
                  <div
                    key={`${vm.rangeID}-${vm.proxmoxID}`}
                    className={`flex items-center group hover:bg-zinc-800 transition-colors ${
                      activeVm?.proxmoxID === vm.proxmoxID ? "bg-zinc-800/80" : ""
                    }`}
                  >
                    <button
                      onClick={() => activateVm(vm)}
                      className="flex-1 flex items-center gap-2.5 px-4 py-2 text-left"
                    >
                      <Circle
                        className={`h-2 w-2 shrink-0 ${vm.poweredOn === undefined ? "text-zinc-600" : vm.poweredOn ? "fill-status-success text-status-success" : "fill-zinc-600 text-zinc-600"}`}
                      />
                      <div className="flex-1">
                        <div className="text-xs text-zinc-200 whitespace-nowrap">{vm.name}</div>
                        <div className="text-[10px] text-zinc-500 whitespace-nowrap">
                          {vm.rangeID} · ID {vm.proxmoxID} · {vm.ip || "—"}
                        </div>
                      </div>
                      {activeVm?.proxmoxID === vm.proxmoxID && (
                        <span className="ml-4 text-[10px] text-purple-400 shrink-0">active</span>
                      )}
                    </button>
                    {/* Open in new window */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        const vmid = String(vm.proxmoxID)
                        const name = encodeURIComponent(vm.name)
                        window.open(`/console?vmId=${vmid}&vmName=${name}`, "_blank", "noopener,noreferrer")
                      }}
                      title="Open in new window"
                      className="opacity-0 group-hover:opacity-100 px-2 py-2 text-zinc-500 hover:text-zinc-200 transition-all"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        {/* Reconnect button */}
        {activeVm && (
          <button
            onClick={reloadConsole}
            title="Reconnect console"
            className="ml-1 p-1 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", reconnectingConsole && "animate-spin")} />
          </button>
        )}

        {/* Pop-out button — opens active VM console in a new window */}
        {activeVm && (
          <button
            onClick={() => {
              const vmid = String(activeVm.proxmoxID)
              const name = encodeURIComponent(activeVm.name)
              window.open(`/console?vmId=${vmid}&vmName=${name}`, "_blank", "noopener,noreferrer")
            }}
            title="Open this console in a new window"
            className="p-1 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Download .vv + virt-viewer hint */}
        {activeVm && !consoleViewOnly && (
          <>
            <div className="h-4 w-px bg-zinc-700 mx-1" />
            <button
              onClick={downloadVv}
              disabled={downloadingVv}
              title="Download SPICE .vv file — open with virt-viewer for a native console"
              className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300 hover:text-zinc-100 disabled:opacity-50 transition-colors"
            >
              <Download className="h-3 w-3" />
              {downloadingVv ? "…" : ".vv"}
            </button>
            <a
              href="https://virt-manager.org/download.html"
              target="_blank"
              rel="noopener noreferrer"
              title="Download virt-viewer to open .vv files natively"
              className="flex items-center gap-1 text-[10px] text-zinc-600 hover:text-zinc-400 transition-colors whitespace-nowrap"
            >
              <ExternalLink className="h-2.5 w-2.5" />
              virt-viewer
            </a>
          </>
        )}

        <div className="flex-1" />

        {activeVm && !consoleViewOnly && activeVm.canPower !== false && (
          <div className="flex items-center gap-1.5" role="group" aria-label="Power">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">Power</span>
            <button
              type="button"
              onClick={() => askPower("on")}
              disabled={!!powerPending || !!pendingConfirm || (powerKnown && vmRunning)}
              title="Power on this VM"
              className="flex items-center gap-1 rounded-md border border-status-success/40 bg-zinc-900 px-2 py-1 text-xs text-status-success hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {powerPending === "on"
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                : <Power className="h-3.5 w-3.5" />}
              On
            </button>
            <button
              type="button"
              onClick={() => askPower("restart")}
              disabled={!!powerPending || !!pendingConfirm || (powerKnown && !vmRunning)}
              title="Restart this VM. It powers off, then back on."
              className="flex items-center gap-1 rounded-md border border-status-info/40 bg-zinc-900 px-2 py-1 text-xs text-status-info hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {powerPending === "restart"
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                : <RotateCw className="h-3.5 w-3.5" />}
              Restart
            </button>
            <button
              type="button"
              onClick={() => askPower("off")}
              disabled={!!powerPending || !!pendingConfirm || (powerKnown && !vmRunning)}
              title="Power off this VM"
              className="flex items-center gap-1 rounded-md border border-status-error/40 bg-status-error/15 px-2 py-1 text-xs text-status-error hover:bg-status-error/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {powerPending === "off"
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                : <PowerOff className="h-3.5 w-3.5" />}
              Off
            </button>
          </div>
        )}

        {/* Hint when no VM selected */}
        {!activeVm && !loading && (
          <span className="text-xs text-zinc-600 italic">
            Select a VM from the dropdown to open its console
          </span>
        )}
      </div>

      {pendingConfirm && (
        <div className="shrink-0 border-b border-zinc-800 bg-zinc-950 px-4 py-2">
          <ConfirmBar pending={pendingConfirm} onConfirm={commitConfirm} onCancel={cancelConfirm} />
        </div>
      )}

      {/* ── Console iframe ────────────────────────────────────────────────── */}
      <div className="flex-1 relative min-h-0">
        {!activeVm ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="text-center space-y-3">
              <Monitor className="h-12 w-12 text-zinc-700 mx-auto" />
              <p className="text-sm text-zinc-500">No VM selected</p>
              <p className="text-xs text-zinc-600">
                Use the dropdown above to pick a VM and open its browser console.
              </p>
              <p className="text-xs text-zinc-700">
                For a native desktop experience, download the{" "}
                <span className="text-zinc-500">.vv</span> file and open it with{" "}
                <a
                  href="https://virt-manager.org/download/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-zinc-500 hover:text-zinc-300 underline underline-offset-2 transition-colors"
                >
                  virt-viewer
                </a>
                .
              </p>
            </div>
          </div>
        ) : iframeSrc ? (
          <iframe
            key={iframeSrc}
            src={iframeSrc}
            className="w-full h-full border-0 block"
            style={{ height: "100%", minHeight: 0 }}
            title={`Console: ${activeVm.name}`}
          />
        ) : null}
      </div>
    </div>
  )
}
