"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge } from "@/lib/ui/status-colors"
import type { ExerciseCatalogItem, ExerciseCell, ExerciseEffect, ExerciseRecord, ExerciseMember, ExerciseVm } from "@/lib/exercise/types"

type ExerciseListItem = ExerciseRecord

type VmView = ExerciseVm & { viewOnly: boolean; canPower: boolean }

type ExerciseView = {
  exercise: ExerciseRecord
  cell: ExerciseCell | "admin"
  canManage: boolean
  canChooseEffect: boolean
  canApproveEffect: boolean
  canSeeEffects: boolean
  canSeeGrading: boolean
  members: ExerciseMember[]
  vms: VmView[]
  catalog: readonly ExerciseCatalogItem[]
  effectTargets: { proxmoxId: number; name: string }[]
  effects: ExerciseEffect[]
}

function cellLabel(cell: ExerciseCell | "admin"): string {
  switch (cell) {
    case "admin":
      return "LUX admin"
    case "blue":
      return "Blue cell"
    case "red":
      return "Red cell"
    case "white":
      return "White cell"
    default: {
      const exhaustive: never = cell
      return exhaustive
    }
  }
}

export function ExercisePageClient() {
  const [exercises, setExercises] = useState<ExerciseListItem[]>([])
  const [selectedId, setSelectedId] = useState<string>("")
  const [view, setView] = useState<ExerciseView | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [rangeId, setRangeId] = useState("")
  const [memberName, setMemberName] = useState("")
  const [memberCell, setMemberCell] = useState<ExerciseCell>("blue")
  const [vmName, setVmName] = useState("")
  const [vmId, setVmId] = useState("")
  const [vmCell, setVmCell] = useState<"blue" | "red">("blue")
  const [catalogId, setCatalogId] = useState("disable-blue-service")
  const [targetVm, setTargetVm] = useState("")

  const loadList = useCallback(async () => {
    const res = await fetch("/api/exercise")
    const data = (await res.json().catch(() => ({}))) as { exercises?: ExerciseListItem[]; isAdmin?: boolean; error?: string }
    if (!res.ok) {
      setError(data.error || "Could not load exercises.")
      return
    }
    setIsAdmin(!!data.isAdmin)
    const list = data.exercises || []
    setExercises(list)
    setSelectedId((current) => current || list[0]?.id || "")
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
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    void loadView(selectedId)
  }, [loadView, selectedId])

  async function createExercise() {
    const res = await fetch("/api/exercise", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, rangeId }),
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
  }

  async function addMember() {
    if (!selectedId) return
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: memberName, cell: memberCell }),
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not assign that user.")
      return
    }
    setMemberName("")
    await loadView(selectedId)
  }

  async function addVm() {
    if (!selectedId) return
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: vmName, proxmoxId: Number(vmId), cell: vmCell }),
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not map that VM.")
      return
    }
    setVmName("")
    setVmId("")
    await loadView(selectedId)
  }

  async function chooseEffect() {
    if (!selectedId) return
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/effects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        catalogId,
        targetProxmoxId: targetVm ? Number(targetVm) : null,
      }),
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not record that effect.")
      return
    }
    await loadView(selectedId)
  }

  async function decideEffect(effectId: string, action: "approve" | "reject") {
    if (!selectedId) return
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/effects/${encodeURIComponent(effectId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not decide that effect.")
      return
    }
    await loadView(selectedId)
  }

  return (
    <div className="space-y-6">
      {error && <p className="text-sm text-destructive">{error}</p>}

      {isAdmin && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-semibold">Create exercise</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-3">
            <div className="space-y-2">
              <Label htmlFor="exercise-name">Exercise name</Label>
              <Input id="exercise-name" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="exercise-range">Range id</Label>
              <Input id="exercise-range" value={rangeId} onChange={(e) => setRangeId(e.target.value)} />
            </div>
            <div className="flex items-end">
              <Button type="button" onClick={() => void createExercise()}>Create exercise</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {exercises.length === 0 ? (
        <p className="text-sm text-muted-foreground">No exercise is assigned to this account.</p>
      ) : (
        <div className="space-y-2">
          <Label htmlFor="exercise-exercise">Exercise</Label>
          <select
            id="exercise-exercise"
            className="flex h-10 w-full max-w-md rounded-md border border-input bg-background px-3 py-2 text-sm"
            value={selectedId}
            onChange={(e) => setSelectedId(e.target.value)}
          >
            {exercises.map((exercise) => (
              <option key={exercise.id} value={exercise.id}>
                {exercise.name} ({exercise.rangeId})
              </option>
            ))}
          </select>
        </div>
      )}

      {view && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{cellLabel(view.cell)}</Badge>
            <span className="text-xs text-muted-foreground">Range {view.exercise.rangeId}</span>
            {view.canSeeGrading && (
              <Button asChild variant="outline" size="sm">
                <Link href="/exercise/grading">Open grading</Link>
              </Button>
            )}
          </div>

          {view.canManage && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base font-semibold">Assign cells and VMs</CardTitle>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="grid gap-4 md:grid-cols-3">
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
                      <option value="blue">Blue</option>
                      <option value="red">Red</option>
                      <option value="white">White</option>
                    </select>
                  </div>
                  <div className="flex items-end">
                    <Button type="button" onClick={() => void addMember()}>Assign user</Button>
                  </div>
                </div>
                {view.members.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No users are assigned to this exercise.</p>
                ) : (
                  <ul className="space-y-1 text-sm">
                    {view.members.map((member) => (
                      <li key={member.username}>{member.username} — {member.cell}</li>
                    ))}
                  </ul>
                )}
                <div className="grid gap-4 md:grid-cols-4">
                  <div className="space-y-2">
                    <Label htmlFor="exercise-vm-name">VM name</Label>
                    <Input id="exercise-vm-name" value={vmName} onChange={(e) => setVmName(e.target.value)} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="exercise-vm-id">Proxmox VM id</Label>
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
                    <Button type="button" onClick={() => void addVm()}>Map VM</Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold">VMs</CardTitle>
            </CardHeader>
            <CardContent>
              {view.vms.length === 0 ? (
                <p className="text-sm text-muted-foreground">No VMs are mapped for this cell.</p>
              ) : (
                <ul className="space-y-2">
                  {view.vms.map((vm) => (
                    <li key={vm.proxmoxId} className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium">{vm.name}</span>
                      <span className="text-xs text-muted-foreground">VMID {vm.proxmoxId}</span>
                      <Badge variant="outline">{vm.cell}</Badge>
                      {vm.viewOnly && <Badge className={statusBadge("info")}>View only</Badge>}
                      <Button asChild variant="outline" size="sm">
                        <a href={`/novnc-console.html?vmId=${vm.proxmoxId}&vmName=${encodeURIComponent(vm.name)}`}>
                          {vm.viewOnly ? "View console" : "Open console"}
                        </a>
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {view.canSeeEffects && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base font-semibold">Red effects</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {view.canChooseEffect && (
                  <div className="grid gap-4 md:grid-cols-3">
                    <div className="space-y-2">
                      <Label htmlFor="exercise-effect">Effect</Label>
                      <select
                        id="exercise-effect"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={catalogId}
                        onChange={(e) => setCatalogId(e.target.value)}
                      >
                        {view.catalog.map((item) => (
                          <option key={item.id} value={item.id}>{item.label}</option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-target">Blue VM</Label>
                      <select
                        id="exercise-target"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={targetVm}
                        onChange={(e) => setTargetVm(e.target.value)}
                      >
                        <option value="">Select a blue VM</option>
                        {view.effectTargets.map((vm) => (
                          <option key={vm.proxmoxId} value={vm.proxmoxId}>{vm.name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-end">
                      <Button type="button" onClick={() => void chooseEffect()}>Choose effect</Button>
                    </div>
                    <p className="md:col-span-3 text-xs text-muted-foreground">
                      Choose records the effect as pending. Nothing is sent until white cell or a LUX admin approves it.
                    </p>
                  </div>
                )}
                {view.effects.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No red effects have been chosen.</p>
                ) : (
                  <ul className="space-y-3">
                    {view.effects.map((effect) => (
                      <li key={effect.id} className="rounded-md border border-border p-3 text-sm">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{effect.label}</span>
                          <Badge className={statusBadge(effect.status === "pending" ? "warning" : effect.status === "rejected" ? "neutral" : "success")}>
                            {effect.status}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">Chosen by {effect.chosenBy}</p>
                        {view.canApproveEffect && effect.status === "pending" && (
                          <div className="mt-2 flex gap-2">
                            <Button type="button" size="sm" onClick={() => void decideEffect(effect.id, "approve")}>
                              Approve
                            </Button>
                            <Button type="button" size="sm" variant="outline" onClick={() => void decideEffect(effect.id, "reject")}>
                              Reject
                            </Button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
