"use client"

import { useCallback, useEffect, useState } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge } from "@/lib/ui/status-colors"
import type { ExerciseEffect, ExerciseRecord, ExerciseGrade, ExerciseGradeStatus } from "@/lib/exercise/types"

type ExerciseView = {
  exercise: ExerciseRecord
  canSeeGrading: boolean
  effects: ExerciseEffect[]
  grades: ExerciseGrade[]
}

export function ExerciseGradingPageClient() {
  const [exercises, setExercises] = useState<ExerciseRecord[]>([])
  const [selectedId, setSelectedId] = useState("")
  const [view, setView] = useState<ExerciseView | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    const res = await fetch("/api/exercise")
    const data = (await res.json().catch(() => ({}))) as { exercises?: ExerciseRecord[]; error?: string }
    if (!res.ok) {
      setError(data.error || "Could not load exercises.")
      return
    }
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
    if (!res.ok || !data.canSeeGrading) {
      setError(data.error || "Grading is not available to this cell.")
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

  async function setGrade(effectId: string, status: ExerciseGradeStatus) {
    if (!selectedId) return
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/grades`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ effectId, status }),
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not record that grade.")
      return
    }
    await loadView(selectedId)
  }

  const gradeByEffect = new Map((view?.grades || []).map((grade) => [grade.effectId, grade]))

  return (
    <div className="space-y-6">
      {error && <p className="text-sm text-destructive">{error}</p>}
      {exercises.length === 0 ? (
        <p className="text-sm text-muted-foreground">No exercise is assigned to this account.</p>
      ) : (
        <div className="space-y-2">
          <Label htmlFor="exercise-grade-exercise">Exercise</Label>
          <select
            id="exercise-grade-exercise"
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
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-semibold">Sent red effects</CardTitle>
          </CardHeader>
          <CardContent>
            {view.effects.filter((effect) => effect.status === "sent").length === 0 ? (
              <p className="text-sm text-muted-foreground">No approved effect has been sent.</p>
            ) : (
              <ul className="space-y-3">
                {view.effects.filter((effect) => effect.status === "sent").map((effect) => {
                  const grade = gradeByEffect.get(effect.id)
                  return (
                    <li key={effect.id} className="rounded-md border border-border p-3 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{effect.label}</span>
                        <Badge className={statusBadge(grade?.status === "blocked" ? "success" : "warning")}>
                          {grade?.status === "blocked" ? "Blocked" : "Still in effect"}
                        </Badge>
                      </div>
                      <div className="mt-2 flex gap-2">
                        <Button type="button" size="sm" variant="outline" onClick={() => void setGrade(effect.id, "in_effect")}>
                          Mark still in effect
                        </Button>
                        <Button type="button" size="sm" onClick={() => void setGrade(effect.id, "blocked")}>
                          Mark blocked
                        </Button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
