"use client"

import { useCallback, useEffect, useState } from "react"
import { CheckCircle2, CircleAlert, Loader2, TriangleAlert } from "lucide-react"
import { postExercise } from "@/components/exercise/exercise-client"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { PreflightItem, PreflightResult } from "@/lib/exercise/preflight-types"
import type { ExerciseSlot } from "@/lib/exercise/types"

const ICON = {
  pass: <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-status-success" aria-label="Passed" />,
  warn: <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-status-warning" aria-label="Warning" />,
  fail: <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-status-error" aria-label="Failed" />,
}
const ORDER = { fail: 0, warn: 1, pass: 2 }
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`

/** Check readiness before the start. Failures need an explicit override. */
export function PreflightDialog({
  exerciseId,
  slots,
  open,
  onOpenChange,
  onStart,
}: {
  exerciseId: string
  slots: ExerciseSlot[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onStart: (override?: string) => Promise<PreflightResult | void>
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        {open && <Body exerciseId={exerciseId} slots={slots} onClose={() => onOpenChange(false)} onStart={onStart} />}
      </DialogContent>
    </Dialog>
  )
}

function Body({ exerciseId, slots, onClose, onStart }: { exerciseId: string; slots: ExerciseSlot[]; onClose: () => void; onStart: (override?: string) => Promise<PreflightResult | void> }) {
  const [result, setResult] = useState<PreflightResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [override, setOverride] = useState(false)
  const [starting, setStarting] = useState(false)

  const check = useCallback(async () => {
    setLoading(true)
    setError(null)
    setOverride(false)
    try {
      setResult((await postExercise<{ preflight: PreflightResult }>(exerciseId, "preflight", {})).preflight)
    } catch (err) {
      setResult(null)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [exerciseId])
  useEffect(() => void check(), [check])

  const blocked = !!error || (result?.failures ?? 0) > 0
  const groups: Array<{ key: string; title: string; items: PreflightItem[] }> = [{ id: null as string | null, name: "Exercise" }, ...slots]
    .map((g) => ({ key: g.id ?? "all", title: g.name, items: (result?.items ?? []).filter((i) => i.slotId === g.id).sort((a, b) => ORDER[a.level] - ORDER[b.level]) }))
    .filter((g) => g.items.length > 0)

  return (
    <>
      <DialogHeader>
        <DialogTitle>Ready to start?</DialogTitle>
        <DialogDescription>
          {loading
            ? "Checking teams, isolation, agents, and every grading check."
            : error
              ? "The readiness check could not finish."
              : result!.failures + result!.warnings === 0
                ? "Everything passed."
                : [result!.failures ? plural(result!.failures, "problem") : null, result!.warnings ? plural(result!.warnings, "warning") : null].filter(Boolean).join(" and ") + " found."}
        </DialogDescription>
      </DialogHeader>
      {loading ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> This can take a minute on larger ranges.
        </div>
      ) : error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <div className="max-h-[55vh] space-y-4 overflow-y-auto pr-1">
          {groups.map((g) => (
            <section key={g.key} aria-label={g.title}>
              <h3 className="mb-1.5 text-sm font-semibold">{g.title}</h3>
              <ul className="space-y-1">
                {g.items.map((i, n) => (
                  <li key={n} className="flex gap-2 text-sm">
                    {ICON[i.level]}
                    <span>
                      <span className="font-medium">{i.area}:</span> {i.message}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {!loading && blocked && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4 accent-primary" checked={override} onChange={(e) => setOverride(e.target.checked)} />
          Start anyway. I know about these problems.
        </label>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" variant="outline" disabled={loading || starting} onClick={() => void check()}>
          Check again
        </Button>
        <Button
          type="button"
          variant={blocked ? "destructive" : "default"}
          disabled={loading || starting || (blocked && !override)}
          onClick={async () => {
            setStarting(true)
            const why = error ?? (result?.items ?? []).filter((i) => i.level === "fail").map((i) => `${i.area}: ${i.message}`).join("; ")
            const refused = await onStart(blocked ? why || "Readiness check did not pass" : undefined)
            setStarting(false)
            if (refused) {
              setResult(refused)
              setOverride(false)
            } else onClose()
          }}
        >
          {blocked ? "Start anyway" : "Start exercise"}
        </Button>
      </DialogFooter>
    </>
  )
}
