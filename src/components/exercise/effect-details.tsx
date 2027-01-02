"use client"

import { useState } from "react"
import { EffectFlowNotes } from "@/components/exercise/effect-flow-actions"
import { useScoringText } from "@/components/exercise/flow-context"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { vmMatchesHost } from "@/lib/exercise/effect-targets"
import {
  effectExecutes,
  effectHasAutoCheck,
  effectIsDelivery,
  effectUsesCaldera,
  type ExerciseCatalogItem,
  type ExerciseEffect,
} from "@/lib/exercise/types"

export type EffectAction = (effectId: string, action: "approve" | "reject" | "send" | "kill", note?: string) => Promise<void>

/** "filePath" to "File path". */
export function readableKey(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function sendLabel(effect: ExerciseEffect): string {
  return effectExecutes(effect) ? "Run" : "Mark as done"
}

function executionText(effect: ExerciseEffect): string {
  if (effectIsDelivery(effect)) return "LUX delivers this file to the target."
  if (!effectUsesCaldera(effect)) return "Recorded only. Red carries it out by hand."
  if (effect.calderaAdversaryId && !effect.calderaLinkId) return "LUX starts a Caldera operation. Each step still needs approval."
  return "LUX runs this through Caldera."
}

const HIDDEN_PARAMS = new Set(["objectiveNote", "artifactId"])

/** What an approver needs to judge an effect, and the notes left on it. */
export function EffectDetails({
  effect,
  targetName,
  catalogItem,
  showError,
}: {
  effect: ExerciseEffect
  targetName: string | null
  catalogItem?: ExerciseCatalogItem
  showError?: boolean
}) {
  const scoringText = useScoringText()
  const notes = <EffectFlowNotes effect={effect} showError={showError} />
  const open = effect.status === "pending" || effect.status === "approved" || effect.status === "sending"
  const params = Object.entries(effect.params ?? {}).filter(([key]) => !HIDDEN_PARAMS.has(key))
  const note = effect.params?.objectiveNote
  const runner =
    effect.calderaHost && targetName && !vmMatchesHost({ name: targetName }, effect.calderaHost) ? effect.calderaHost : null
  if (!open && !note && !effect.decisionNote) return notes
  return (
    <>
    <div className="mt-2 space-y-1.5 text-xs text-muted-foreground">
      {open && (
        <>
          <p>
            <span className="font-medium text-foreground">{executionText(effect)}</span>{" "}
            Target: {targetName ?? "the whole team"}.{runner ? ` Runs from ${runner}.` : ""}
          </p>
          {!effectExecutes(effect) && catalogItem?.summary && catalogItem.summary !== catalogItem.label && (
            <p className="whitespace-pre-wrap text-foreground">{catalogItem.summary}</p>
          )}
          {params.length > 0 && (
            <dl className="flex flex-wrap gap-x-4 gap-y-1">
              {params.map(([key, value]) => {
                const original = catalogItem?.defaultParams?.[key]
                const changed = original !== undefined && original !== value
                return (
                  <div key={key} className="flex flex-wrap gap-1">
                    <dt>{catalogItem?.paramLabels?.[key] ?? readableKey(key)}:</dt>
                    <dd className="break-all font-mono text-foreground">
                      {value}
                      {changed && <span className="font-sans text-muted-foreground"> (changed from {original})</span>}
                    </dd>
                  </div>
                )
              })}
            </dl>
          )}
          {effect.calderaCommand && (
            <pre
              aria-label="Command to run"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-border bg-background p-2 font-mono text-[11px] text-foreground"
            >
              {effect.calderaCommand}
            </pre>
          )}
          <p>
            {scoringText({
              catalogId: effect.catalogId,
              pointsPenalty: effect.pointsPenalty,
              pointsRecovery: effect.pointsRecovery,
              autoChecked: effectHasAutoCheck(effect),
              hardening: effect.checkSpec?.objective === "hardening",
            })}
            {!effectHasAutoCheck(effect) && " White cell grades it by hand."}
          </p>
        </>
      )}
      {note && <p>Note from red: {note}</p>}
      {effect.decisionNote && (
        <p className="text-foreground">
          {effect.status === "rejected" ? "Reason" : "Approver note"}: {effect.decisionNote}
        </p>
      )}
    </div>
    {notes}
    </>
  )
}

/** Reject with an optional reason. */
export function RejectEffect({
  effectId,
  disabled,
  onEffectAction,
}: {
  effectId: string
  disabled: boolean
  onEffectAction: EffectAction
}) {
  const [asking, setAsking] = useState(false)
  const [reason, setReason] = useState("")
  if (!asking) {
    return (
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setAsking(true)}>
        Reject
      </Button>
    )
  }
  return (
    <form
      className="flex flex-wrap items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        void onEffectAction(effectId, "reject", reason.trim() || undefined)
      }}
    >
      <Input
        autoFocus
        aria-label="Reason for rejecting"
        placeholder="Reason (optional)"
        className="h-8 w-56 text-xs"
        maxLength={500}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <Button type="submit" size="sm" variant="destructive" disabled={disabled}>
        Confirm reject
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(false)}>
        Cancel
      </Button>
    </form>
  )
}
