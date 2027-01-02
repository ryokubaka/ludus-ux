"use client"

import { useId, useState, type ReactNode } from "react"
import { ClockInput } from "@/components/exercise/exercise-clock"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { ScenarioDraft, ScenarioEffectDraft } from "@/lib/exercise/scenario-builder"
import { EXERCISE_ROE_RULES } from "@/lib/exercise/roe"
import { DEFAULT_SCORING, defaultRoeScale, roePenalty, type ObjectiveScoring, type ScenarioScoring } from "@/lib/exercise/scoring-model"

function Num({ label, hint, value, min, max, onChange, placeholder }: { label: string; hint?: string; value: number | null; min: number; max: number; onChange: (n: number | null) => void; placeholder?: string }) {
  const id = useId()
  const [text, setText] = useState<string | null>(null)
  return (
    <Row id={id} label={label} hint={hint}>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        placeholder={placeholder}
        value={text ?? (value == null ? "" : String(value))}
        onChange={(e) => {
          setText(e.target.value)
          if (!e.target.value.trim()) {
            if (placeholder) onChange(null)
            return
          }
          const n = Math.round(Number(e.target.value))
          if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)))
        }}
        onBlur={() => setText(null)}
      />
    </Row>
  )
}

function Row({ id, label, hint, children }: { id?: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

const pct = (n: number) => Math.round(n * 100)

export function OptionalClock({ label, hint, empty, value, dayMinutes, onChange }: { label: string; hint?: string; empty: string; value: number | null | undefined; dayMinutes?: number | null; onChange: (n: number | null) => void }) {
  const id = useId()
  return (
    <Row id={id} label={label} hint={hint}>
      {value == null ? (
        <div>
          <Button id={id} type="button" variant="outline" onClick={() => onChange(0)}>
            {empty}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1">
          <ClockInput id={id} label={label} minutes={value} dayMinutes={dayMinutes} onChange={onChange} />
          <Button type="button" size="sm" variant="ghost" onClick={() => onChange(null)}>
            Clear
          </Button>
        </div>
      )}
    </Row>
  )
}

export function ScenarioPlanFields({ draft, onUpdate }: { draft: ScenarioDraft; onUpdate: (fn: (d: ScenarioDraft) => ScenarioDraft) => void }) {
  const id = useId()
  const scoring = draft.scoring ?? DEFAULT_SCORING
  const set = (patch: Partial<ScenarioScoring>) => onUpdate((d) => ({ ...d, scoring: { ...(d.scoring ?? DEFAULT_SCORING), ...patch } }))
  const obj = (patch: Partial<ObjectiveScoring>) => set({ objectives: { ...scoring.objectives, ...patch } })
  const o = scoring.objectives
  return (
    <div className="grid gap-4 md:col-span-2 md:grid-cols-2">
      <Row id={`${id}-model`} label="Scoring" hint={scoring.model === "objectives" ? "Each attack is an objective. Prevention earns full credit and slower recovery earns less." : "Each attack takes points and recovery gives some back."}>
        <select
          id={`${id}-model`}
          className={SELECT_CLASS}
          value={scoring.model}
          onChange={(e) => {
            const model = e.target.value === "objectives" ? "objectives" : "points"
            set({ model, adhocPoints: model === "objectives" ? { penalty: 0, recovery: 0 } : undefined })
          }}
        >
          <option value="points">Points</option>
          <option value="objectives">Objectives, as a percentage</option>
        </select>
      </Row>
      <Num label="Minutes in an exercise day (optional)" hint="Shows times as Day 2 T+01:30." value={draft.dayMinutes ?? null} min={15} max={1440} placeholder="One continuous clock" onChange={(n) => onUpdate((d) => ({ ...d, dayMinutes: n }))} />
      {scoring.model === "objectives" ? (
        <div className="grid gap-4 md:col-span-2 md:grid-cols-4">
          <Num label="Credit for recovery (%)" value={pct(o.recoveryCredit)} min={0} max={100} onChange={(n) => n != null && obj({ recoveryCredit: n / 100 })} />
          <Num label="Full credit within (min)" value={o.fullCreditMinutes} min={0} max={10080} onChange={(n) => n != null && obj({ fullCreditMinutes: n, decayMinutes: Math.max(n, o.decayMinutes) })} />
          <Num label="Falls until (min)" value={o.decayMinutes} min={0} max={10080} onChange={(n) => n != null && obj({ decayMinutes: Math.max(n, o.fullCreditMinutes) })} />
          <Num label="Credit left then (%)" value={pct(o.lateCredit)} min={0} max={100} onChange={(n) => n != null && obj({ lateCredit: n / 100 })} />
        </div>
      ) : (
        <Num
          label="Points for ad hoc Caldera steps"
          hint="Cost of an ability red picks outside this scenario. Half comes back on recovery."
          value={scoring.adhocPoints?.penalty ?? null}
          min={0}
          max={1000}
          placeholder="10"
          onChange={(n) => set({ adhocPoints: n == null ? undefined : { penalty: n, recovery: Math.round(n / 2) } })}
        />
      )}
      <Num label="Rubric share of combined score (%)" hint="0 keeps the assessment rubric separate." value={pct(scoring.rubricWeight)} min={0} max={100} onChange={(n) => n != null && set({ rubricWeight: n / 100 })} />
      <details className="md:col-span-2">
        <summary className="cursor-pointer text-sm font-medium">Rules of engagement deductions</summary>
        <p className="mt-2 text-xs text-muted-foreground">Points a confirmed violation costs. Reviewers can change the amount each time. Clear a field to use the default.</p>
        <div className="mt-3 grid gap-4 md:grid-cols-2">
          <Num
            label="Scale of default deductions (%)"
            hint="Applies to every rule left blank below."
            value={scoring.roeScale == null ? null : pct(scoring.roeScale)}
            min={0}
            max={1000}
            placeholder={String(pct(defaultRoeScale(scoring.model)))}
            onChange={(n) => set({ roeScale: n == null ? undefined : n / 100 })}
          />
          {EXERCISE_ROE_RULES.map((r) => (
            <Num
              key={r.id}
              label={r.label}
              value={scoring.roePenalties?.[r.id] ?? null}
              min={0}
              max={500}
              placeholder={String(roePenalty({ ...scoring, roePenalties: undefined }, r.id))}
              onChange={(n) => {
                const next = { ...scoring.roePenalties }
                if (n == null) delete next[r.id]
                else next[r.id] = n
                set({ roePenalties: Object.keys(next).length ? next : undefined })
              }}
            />
          ))}
        </div>
      </details>
    </div>
  )
}

export function EffectPlanFields({ effect, draft, patch }: { effect: ScenarioEffectDraft; draft: ScenarioDraft; patch: (fields: Partial<ScenarioEffectDraft>) => void }) {
  const id = useId()
  const hasCaldera = !!(effect.calderaAbilityId.trim() || effect.calderaAdversaryId.trim())
  return (
    <>
      {draft.scoring?.model === "objectives" && (
        <Num label="Weight" hint="How much this objective counts against the others. 0 leaves it unscored." value={effect.weight ?? effect.pointsPenalty} min={0} max={1000} onChange={(n) => n != null && patch({ weight: n })} />
      )}
      <OptionalClock label="Planned time (optional)" empty="Set a time" value={effect.offsetMinutes} dayMinutes={draft.dayMinutes} onChange={(n) => patch({ offsetMinutes: n })} />
      {hasCaldera && (
        <Row id={`${id}-delivery`} label="Carried out by">
          <select id={`${id}-delivery`} className={SELECT_CLASS} value={effect.delivery ?? "caldera"} onChange={(e) => patch({ delivery: e.target.value === "manual" ? "manual" : undefined })}>
            <option value="caldera">Caldera</option>
            <option value="manual">Red, by hand</option>
          </select>
        </Row>
      )}
    </>
  )
}
