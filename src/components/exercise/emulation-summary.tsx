"use client"

import { useExerciseFlow } from "@/components/exercise/flow-context"
import { useCallback, useEffect, useRef, useState } from "react"
import { RefreshCw } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { isSlotDeployed } from "@/components/exercise/exercise-status"
import type { EmulationSummary } from "@/lib/exercise/emulation"
import type { ExerciseSlot } from "@/lib/exercise/types"

export function emulationSummaryLines(summary: EmulationSummary): string[] {
  const inet = summary.fakeInternet
  const sites =
    inet?.siteCount == null
      ? ""
      : `, ${inet.siteCount} sites${inet.customSiteCount ? ` (${inet.customSiteCount} added for this exercise)` : ""}`
  return [
    inet ? `Fake Internet: ${inet.running ? "running" : "not running"}${sites}` : "Fake Internet: none in this range",
    summary.workstations === 0
      ? "Simulated users: none in this range"
      : `Simulated users: ${summary.activeUsers} of ${summary.workstations} workstations active`,
  ]
}

/** Read-only view of the cover traffic for red cell. */
export function EmulationSummaryPanel({
  exerciseId,
  slots,
  selectedSlotId,
  onSelectSlot,
}: {
  exerciseId: string
  slots: Array<Pick<ExerciseSlot, "id" | "name" | "status">>
  selectedSlotId: string
  onSelectSlot: (slotId: string) => void
}) {
  const [summary, setSummary] = useState<EmulationSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const seqRef = useRef(0)
  const flow = useExerciseFlow()
  const slot = slots.find((s) => s.id === selectedSlotId)
  const deployed = !!slot && isSlotDeployed(slot, 0)

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    const res = await fetch(
      `/api/exercise/${encodeURIComponent(exerciseId)}/slots/${encodeURIComponent(selectedSlotId)}/emulation`,
    ).catch(() => null)
    const data = (await res?.json().catch(() => null)) as { summary?: EmulationSummary; error?: string } | null
    if (seq !== seqRef.current) return
    if (res?.ok && data?.summary) setSummary(data.summary)
    else setError(data?.error || "Could not read the range.")
    setLoading(false)
  }, [exerciseId, selectedSlotId])

  useEffect(() => {
    seqRef.current++
    setSummary(null)
    setError(null)
    setLoading(false)
    if (deployed) void load()
  }, [deployed, load])

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
        <CardTitle className="text-base font-semibold">Cover traffic</CardTitle>
        {deployed && (
          <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void load()}>
            <RefreshCw className={loading ? "animate-spin" : undefined} /> Refresh
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {slots.length > 1 && !flow && (
          <div className="flex items-center gap-2">
            <Label htmlFor="emulation-summary-team">Team</Label>
            <select
              id="emulation-summary-team"
              className={`${SELECT_CLASS} max-w-64`}
              value={selectedSlotId}
              onChange={(e) => onSelectSlot(e.target.value)}
            >
              {slots.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {!deployed ? (
          <p className="text-muted-foreground">This range is not deployed yet.</p>
        ) : error ? (
          <p className="text-destructive">{error}</p>
        ) : !summary ? (
          <p className="text-muted-foreground">Reading the range…</p>
        ) : (
          emulationSummaryLines(summary).map((line) => <p key={line}>{line}</p>)
        )}
      </CardContent>
    </Card>
  )
}
