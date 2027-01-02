"use client"

import { useMemo, useState } from "react"
import { Copy, Download } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { downloadTextFile } from "@/lib/core/utils"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import { formatOffset } from "@/lib/exercise/clock-format"
import { ROLE_LABELS } from "@/lib/exercise/vm-labels"
import {
  catalogItemToEffectDraft,
  createEmptyScenarioDraft,
  isCustomScriptCheck,
  scenarioCheckKindInfo,
  scenarioDraftToYaml,
  yamlToScenarioDraft,
  type ScenarioDraft,
  type ScenarioEffectDraft,
} from "@/lib/exercise/scenario-builder"
import type { ExerciseInjectAudience } from "@/lib/exercise/types"
import type { ViewedScenario } from "@/lib/exercise/viewed-scenario"

export { viewedSavedScenario, type ViewedScenario } from "@/lib/exercise/viewed-scenario"

/** The effects an exercise uses when no scenario is attached. */
export function viewedBuiltInCatalog(): ViewedScenario {
  const draft = createEmptyScenarioDraft()
  return {
    name: "Built-in catalog",
    subtitle: "Used when no scenario is attached",
    yamlContent: scenarioDraftToYaml({
      ...draft,
      name: "Built-in catalog",
      effects: EXERCISE_EFFECT_CATALOG.map((item) => catalogItemToEffectDraft(item)),
    }),
    fileName: "built-in-catalog.yml",
  }
}

export { ROLE_LABELS }

export const AUDIENCE_LABEL: Record<ExerciseInjectAudience, string> = {
  blue: "Blue",
  red: "Red",
  white: "White",
  all: "All cells",
}

export function offsetLabel(minutes: number | null, dayMinutes?: number | null): string {
  return minutes === null ? "Sent manually" : formatOffset(minutes, dayMinutes)
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

export function describeCheck(effect: ScenarioEffectDraft): string {
  const info = scenarioCheckKindInfo(effect.checkKind)
  if (!info) return "Graded by hand."
  if (info.kind === "modbus_register_changed") {
    return `${info.label}: register ${effect.checkModbusRegister}, baseline ${effect.checkModbusBaseline}`
  }
  const text = info.paramKey ? `${info.label}: ${effect.checkParamValue || "not set"}` : info.label
  return `${text}${effect.checkGroupName ? ` in ${effect.checkGroupName}` : ""}${effect.checkObjective === "hardening" ? " (hardening)" : ""}`
}

/** Read a scenario without loading it into the builder. Works while the exercise is running. */
export function ScenarioViewerDialog({ scenario, onClose }: { scenario: ViewedScenario | null; onClose: () => void }) {
  return (
    <Dialog open={scenario !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        {scenario && <ScenarioViewer key={scenario.fileName} scenario={scenario} />}
      </DialogContent>
    </Dialog>
  )
}

function ScenarioViewer({ scenario }: { scenario: ViewedScenario }) {
  const parsed = useMemo(() => yamlToScenarioDraft(scenario.yamlContent), [scenario.yamlContent])
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null)

  return (
    <>
      <DialogHeader>
        <DialogTitle>{scenario.name}</DialogTitle>
        <DialogDescription>{scenario.subtitle}</DialogDescription>
      </DialogHeader>
      <Tabs className="min-w-0" defaultValue={parsed.ok ? "content" : "yaml"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList>
            <TabsTrigger value="content" disabled={!parsed.ok}>
              Content
            </TabsTrigger>
            <TabsTrigger value="yaml">YAML</TabsTrigger>
          </TabsList>
          <div className="flex gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(scenario.yamlContent).then(
                  () => setCopied("yes"),
                  () => setCopied("failed"),
                )
              }}
            >
              <Copy /> {copied === "yes" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy YAML"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => downloadTextFile(scenario.fileName, scenario.yamlContent)}
            >
              <Download /> Download
            </Button>
          </div>
        </div>
        <TabsContent value="content">{parsed.ok && <ScenarioContent draft={parsed.draft} />}</TabsContent>
        <TabsContent value="yaml" className="space-y-2">
          {!parsed.ok && <p className="text-sm text-destructive">LUX can no longer read this YAML: {parsed.error}</p>}
          <pre className="max-h-[60dvh] overflow-auto rounded-md border border-border bg-muted/20 p-3 font-mono text-xs">
            {scenario.yamlContent}
          </pre>
        </TabsContent>
      </Tabs>
    </>
  )
}

function ScenarioContent({ draft }: { draft: ScenarioDraft }) {
  const facts: Array<[string, string]> = [
    draft.scoring?.model === "objectives"
      ? ["Scoring", "Objectives, as a percentage"]
      : ["Starting score", `${draft.startingScore} points`],
    ["Automatic checks", `Every ${draft.checkIntervalSeconds} seconds`],
    ["Blueprint", draft.blueprint],
  ]
  return (
    <div className="max-h-[60dvh] space-y-5 overflow-y-auto pr-1">
      {draft.description && <p className="whitespace-pre-line text-sm">{draft.description}</p>}
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        {facts.map(([term, value]) => (
          <div key={term} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{term}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
      </dl>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Attacks ({draft.effects.length})</h3>
        {draft.effects.length === 0 ? (
          <p className="text-sm text-muted-foreground">This scenario has no attacks.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {draft.effects.map((effect) => (
              <EffectRow key={effect.id} effect={effect} draft={draft} />
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Notifications ({draft.notifications.length})</h3>
        {draft.notifications.length === 0 ? (
          <p className="text-sm text-muted-foreground">This scenario has no scheduled notifications.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {draft.notifications.map((item) => (
              <li key={item.id} className="space-y-1 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{item.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {offsetLabel(item.offsetMinutes, draft.dayMinutes)}, {AUDIENCE_LABEL[item.audience]}
                  </span>
                </div>
                {item.body && <p className="whitespace-pre-line text-muted-foreground">{item.body}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

function EffectRow({ effect, draft }: { effect: ScenarioEffectDraft; draft: ScenarioDraft }) {
  const targets = effect.targetRoles.map((role) => ROLE_LABELS[role] ?? role).join(", ")
  return (
    <li className="space-y-1 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{effect.label}</span>
          {effect.mitreTechnique && (
            <Badge variant="outline" className="font-mono" title={effect.mitreTactic || undefined}>
              {effect.mitreTechnique}
            </Badge>
          )}
        </span>
        <span className="text-xs text-muted-foreground">
          {effect.offsetMinutes != null && `${formatOffset(effect.offsetMinutes, draft.dayMinutes)} · `}
          {draft.scoring?.model === "objectives"
            ? `Weight ${effect.weight ?? effect.pointsPenalty}`
            : `−${effect.pointsPenalty} while it works, +${effect.pointsRecovery} once blocked`}
        </span>
      </div>
      {effect.summary && <p className="text-muted-foreground">{effect.summary}</p>}
      <p className="text-xs text-muted-foreground">
        {targets ? `Targets: ${targets}. ` : ""}Check: {describeCheck(effect)}
        {effect.delivery === "manual" ? ". Carried out by hand." : ""}
      </p>
      {isCustomScriptCheck(effect.checkKind) && effect.checkCommand && (
        <pre className="overflow-x-auto rounded-md border border-border bg-muted/20 p-2 font-mono text-xs">
          {effect.checkCommand}
        </pre>
      )}
    </li>
  )
}

/** `null` shows the built-in catalog. */
export function ActiveScenarioViewer({ scenario, onClose }: { scenario: ViewedScenario | null; onClose: () => void }) {
  const shown = useMemo(() => scenario ?? viewedBuiltInCatalog(), [scenario])
  return <ScenarioViewerDialog scenario={shown} onClose={onClose} />
}
