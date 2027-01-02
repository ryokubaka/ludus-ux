"use client"

import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react"
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileUp,
  Loader2,
  Plus,
  Trash2,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useConfirm } from "@/hooks/use-confirm"
import { cn, downloadTextFile } from "@/lib/core/utils"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import { EXERCISE_INJECT_TEMPLATES } from "@/lib/exercise/options-helpers"
import { parseScenarioYaml, slugifyScenarioName } from "@/lib/exercise/scenario"
import {
  DEFAULT_SCENARIO_BLUEPRINT,
  SCENARIO_CHECK_KINDS,
  SCENARIO_LIMITS,
  SCENARIO_TARGET_ROLES,
  catalogItemToEffectDraft,
  createCustomEffectDraft,
  createEmptyScenarioDraft,
  effectWithCheckKind,
  isCustomScriptCheck,
  scenarioCatalogCategory,
  scenarioCheckKindInfo,
  scenarioDraftIssues,
  scenarioDraftToYaml,
  uniqueScenarioId,
  yamlToScenarioDraft,
  type ScenarioCatalogCategory,
  type ScenarioDraft,
  type ScenarioDraftIssue,
  type ScenarioEffectDraft,
  type ScenarioNotificationDraft,
} from "@/lib/exercise/scenario-builder"
import {
  EXERCISE_INJECT_AUDIENCES,
  type ExerciseCatalogItem,
  type ExerciseCheckKind,
  type ExerciseInjectAudience,
  type ExerciseScenarioRecord,
  type ExerciseScenarioStatus,
} from "@/lib/exercise/types"
import {
  AUDIENCE_LABEL,
  ROLE_LABELS,
  ScenarioViewerDialog,
  describeCheck,
  offsetLabel,
  plural,
  viewedBuiltInCatalog,
  viewedSavedScenario,
  type ViewedScenario,
} from "@/components/exercise/scenario-viewer-dialog"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { EffectPlanFields, OptionalClock, ScenarioPlanFields } from "@/components/exercise/scenario-plan-fields"
import { ScenarioSamples } from "@/components/exercise/scenario-samples"
import { SELECT_CLASS } from "@/components/exercise/select-class"

export interface ScenarioBuilderWizardProps {
  scenarios: ExerciseScenarioRecord[]
  activeScenarioId: string | null
  exerciseStatus?: "draft" | "running" | "paused" | "ended"
  defaultTemplateYaml: string
  blueprints: Array<{ id: string; name: string; recommended?: boolean }>
  canManageScenarios: boolean
  isAdmin: boolean
  busy: string | null
  onSaveScenario: (yamlContent: string, opts?: { status?: "draft" | "in_review" | "approved" }) => Promise<void>
  onSampleAdded: (scenario: ExerciseScenarioRecord) => Promise<void>
  onReviewScenario: (scenarioId: string, status: ExerciseScenarioStatus) => Promise<void>
  onAttachScenario: (scenarioId: string | null) => Promise<void>
}

const STEPS = ["Details", "Attacks", "Notifications", "Review"] as const

const CATALOG_FILTERS: ReadonlyArray<{ id: ScenarioCatalogCategory | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "windows", label: "Windows IT" },
  { id: "linux", label: "Linux IT" },
  { id: "ot", label: "OT & ICS" },
]

const MITRE_TACTICS = [
  "initial-access",
  "execution",
  "persistence",
  "privilege-escalation",
  "defense-evasion",
  "credential-access",
  "discovery",
  "lateral-movement",
  "collection",
  "command-and-control",
  "exfiltration",
  "impact",
  "inhibit-response-function",
  "impair-process-control",
]

function effectPoints(effect: ScenarioEffectDraft, draft: ScenarioDraft): string {
  return draft.scoring?.model === "objectives" ? `weight ${effect.weight ?? effect.pointsPenalty}` : `−${effect.pointsPenalty} / +${effect.pointsRecovery} pts`
}

function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (to < 0 || to >= items.length) return items
  const next = [...items]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  return next
}

/** Number field that lets the person clear it and type before the value is clamped. */
function NumberInput({
  value,
  onChange,
  min,
  max,
  nullable = false,
  ...props
}: {
  value: number | null
  onChange: (value: number | null) => void
  min?: number
  max?: number
  nullable?: boolean
  id?: string
  className?: string
  placeholder?: string
  "aria-label"?: string
}) {
  const [text, setText] = useState<string | null>(null)
  return (
    <Input
      {...props}
      type="number"
      min={min}
      max={max}
      value={text ?? (value === null ? "" : String(value))}
      onChange={(e) => {
        const raw = e.target.value
        setText(raw)
        if (!raw.trim()) {
          if (nullable) onChange(null)
          return
        }
        const n = Number(raw)
        if (!Number.isFinite(n)) return
        onChange(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, Math.round(n))))
      }}
      onBlur={() => setText(null)}
    />
  )
}

function Field({
  label,
  htmlFor,
  hint,
  className,
  children,
}: {
  label: string
  htmlFor?: string
  hint?: string
  className?: string
  children: ReactNode
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

function RowButtons({
  name,
  index,
  count,
  onMove,
  onRemove,
}: {
  name: string
  index: number
  count: number
  onMove: (to: number) => void
  onRemove: () => void
}) {
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${name} up`} disabled={index === 0} onClick={() => onMove(index - 1)}>
        <ArrowUp />
      </Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${name} down`} disabled={index === count - 1} onClick={() => onMove(index + 1)}>
        <ArrowDown />
      </Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${name}`} onClick={onRemove}>
        <Trash2 className="text-destructive" />
      </Button>
    </div>
  )
}

type DraftUpdate = (update: (draft: ScenarioDraft) => ScenarioDraft) => void

export function ScenarioBuilderWizard({
  scenarios,
  activeScenarioId,
  exerciseStatus,
  defaultTemplateYaml,
  blueprints,
  canManageScenarios,
  isAdmin,
  busy,
  onSaveScenario,
  onSampleAdded,
  onReviewScenario,
  onAttachScenario,
}: ScenarioBuilderWizardProps) {
  const [step, setStep] = useState(0)
  const [draft, setDraft] = useState<ScenarioDraft>(() =>
    createEmptyScenarioDraft((blueprints.find((b) => b.recommended) ?? blueprints[0])?.id),
  )
  // Text typed or loaded as YAML. Null means the YAML is generated from the form.
  const [yamlEdit, setYamlEdit] = useState<string | null>(null)
  // YAML at the last load, so an untouched draft can be replaced without asking.
  const [baselineYaml, setBaselineYaml] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const topRef = useRef<HTMLDivElement>(null)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  const [viewed, setViewed] = useState<ViewedScenario | null>(null)

  const activeScenario = scenarios.find((s) => s.id === activeScenarioId) ?? null
  const initialYaml = activeScenario?.yamlContent || defaultTemplateYaml

  // Scenarios and the template arrive after the first render. Follow them until the person edits.
  useEffect(() => {
    if (touched || !initialYaml) return
    const result = yamlToScenarioDraft(initialYaml)
    if (!result.ok) return
    setDraft(result.draft)
    setYamlEdit(initialYaml)
    setBaselineYaml(initialYaml)
  }, [touched, initialYaml])

  const generatedYaml = useMemo(() => scenarioDraftToYaml(draft), [draft])
  const currentYaml = yamlEdit ?? generatedYaml
  const yamlError = useMemo(() => {
    if (yamlEdit === null) return null
    const result = yamlToScenarioDraft(yamlEdit)
    return result.ok ? null : result.error
  }, [yamlEdit])
  const issues = useMemo(() => scenarioDraftIssues(draft), [draft])
  const savedMatch = scenarios.find((s) => s.yamlContent.trim() === currentYaml.trim()) ?? null
  const hasUnsavedEdits = touched && !savedMatch && currentYaml !== baselineYaml

  const slug = slugifyScenarioName(draft.name)
  const nextVersion = Math.max(0, ...scenarios.filter((s) => s.slug === slug).map((s) => s.version)) + 1

  const updateDraft: DraftUpdate = (update) => {
    setDraft(update)
    setYamlEdit(null)
    setTouched(true)
    setMessage(null)
  }

  function replaceDraft(next: ScenarioDraft, yamlText: string | null, note: string) {
    setDraft(next)
    setYamlEdit(yamlText)
    setBaselineYaml(yamlText ?? scenarioDraftToYaml(next))
    setTouched(true)
    setStep(0)
    setMessage({ tone: "success", text: note })
    topRef.current?.scrollIntoView({ block: "start" })
  }

  /** Ask before a load drops edits that are not saved anywhere. */
  function guardUnsaved(run: () => void, key?: string) {
    if (!hasUnsavedEdits) run()
    else confirm("The builder has unsaved changes. Replace them?", run, key)
  }

  function loadYaml(yamlText: string, source: string) {
    const result = yamlToScenarioDraft(yamlText)
    if (!result.ok) {
      setMessage({ tone: "error", text: `Could not load ${source}. ${result.error}` })
      topRef.current?.scrollIntoView({ block: "start" })
      return
    }
    const { effects, notifications } = result.draft
    replaceDraft(
      result.draft,
      yamlText,
      `Loaded ${source}: ${plural(effects.length, "attack")}, ${plural(notifications.length, "notification")}. Nothing is saved until you save it in the last step.`,
    )
  }

  async function handleImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    // Clear the input so choosing the same file again fires a change.
    event.target.value = ""
    if (!file) return
    if (file.size > SCENARIO_LIMITS.yamlBytes) {
      setMessage({ tone: "error", text: `${file.name} is larger than the 256 KiB scenario limit.` })
      return
    }
    try {
      const text = await file.text()
      guardUnsaved(() => loadYaml(text, file.name))
    } catch {
      setMessage({ tone: "error", text: `Could not read ${file.name}.` })
    }
  }

  function handleYamlChange(text: string) {
    setYamlEdit(text)
    setTouched(true)
    setMessage(null)
    const result = yamlToScenarioDraft(text)
    if (result.ok) setDraft(result.draft)
  }

  function exportDraft() {
    downloadTextFile(`${slug}-v${savedMatch?.version ?? nextVersion}.yml`, currentYaml)
  }

  async function run(action: () => Promise<void>) {
    setMessage(null)
    try {
      await action()
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error ? err.message : "That action failed." })
    }
  }

  const cannotExport = yamlError !== null || issues.some((i) => i.blocksSave)
  const isLiveRunning = exerciseStatus === "running"
  const builderRef = useRef<HTMLDivElement>(null)

  return (
    <div ref={topRef} className="space-y-6">
      <ScenarioViewerDialog scenario={viewed} onClose={() => setViewed(null)} />
      <ActiveScenarioCallout
        onView={
          activeScenario
            ? () => setViewed(viewedSavedScenario(activeScenario))
            : activeScenarioId
              ? undefined
              : () => setViewed(viewedBuiltInCatalog())
        }
        activeScenarioId={activeScenarioId}
        activeScenario={activeScenario}
        isLiveRunning={isLiveRunning}
        canManage={canManageScenarios}
        busy={busy}
        onUseBuiltIn={() =>
          confirm(
            "Use the built-in catalog instead? It replaces this scenario's attacks and checks and removes its unsent notifications.",
            () => void run(() => onAttachScenario(null)),
            "active-callout",
          )
        }
        confirmBar={
          <ConfirmBar
            pending={pendingAction}
            onConfirm={commitConfirm}
            onCancel={cancelConfirm}
            scope="active-callout"
          />
        }
      />

      <ScenarioLibrary
        scenarios={scenarios}
        activeScenarioId={activeScenarioId}
        isLiveRunning={isLiveRunning}
        canManage={canManageScenarios}
        busy={busy}
        onSampleAdded={onSampleAdded}
        onView={(sc) => setViewed(viewedSavedScenario(sc))}
        onLoad={(sc) =>
          guardUnsaved(() => {
            loadYaml(sc.yamlContent, `${sc.name} v${sc.version}`)
            builderRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })
          }, `row-${sc.id}`)
        }
        onReview={(sc, status) => {
          const apply = () => void run(() => onReviewScenario(sc.id, status))
          if (sc.id === activeScenarioId && status === "archived") {
            confirm("This exercise uses this version. Archiving it returns the exercise to the built-in catalog.", apply, `row-${sc.id}`)
          } else apply()
        }}
        onAttach={(sc) =>
          confirm(
            `Use "${sc.name} v${sc.version}"? ${attachPreview(sc.yamlContent)}`,
            () => void run(() => onAttachScenario(sc.id)),
            `row-${sc.id}`,
          )
        }
        renderConfirm={(sc) => (
          <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} scope={`row-${sc.id}`} />
        )}
      />

      <div ref={builderRef}>
      <Card>
        <CardHeader className="space-y-4 border-b border-border pb-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base font-semibold">Scenario builder</CardTitle>
                <span className="max-w-full truncate text-sm text-muted-foreground">
                  {draft.name.trim() || "Untitled scenario"}
                </span>
                {savedMatch ? (
                  <Badge className={statusBadge("success")}>Saved as v{savedMatch.version}</Badge>
                ) : hasUnsavedEdits ? (
                  <Badge className={statusBadge("warning")}>Unsaved changes</Badge>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                Each save is a new version. Saved versions never change.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => guardUnsaved(() => replaceDraft(createEmptyScenarioDraft(draft.blueprint), null, "Started a blank scenario."))}
              >
                <Plus /> New blank
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!defaultTemplateYaml}
                onClick={() => guardUnsaved(() => loadYaml(defaultTemplateYaml, "the built-in IT + OT template"))}
              >
                Load built-in template
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".yml,.yaml"
                className="hidden"
                aria-label="Scenario YAML file"
                onChange={(e) => void handleImport(e)}
              />
              <Button type="button" size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
                <FileUp /> Import .yml
              </Button>
            </div>
          </div>

          <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />

          <nav aria-label="Scenario builder steps" className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            {STEPS.map((label, idx) => {
              const isCurrent = step === idx
              const issueCount = issues.filter((i) => i.step === idx).length
              return (
                <button
                  key={label}
                  type="button"
                  aria-current={isCurrent ? "step" : undefined}
                  onClick={() => setStep(idx)}
                  className={cn(
                    "flex items-center gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isCurrent
                      ? "border-primary bg-accent font-medium text-foreground"
                      : "border-border bg-card text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold",
                      isCurrent ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
                    )}
                  >
                    {idx + 1}
                  </span>
                  <span className="truncate">{label}</span>
                  {issueCount > 0 && (
                    <AlertTriangle
                      aria-label={`${plural(issueCount, "field")} to fix`}
                      className={cn("ml-auto h-3.5 w-3.5 shrink-0", statusText("warning"))}
                    />
                  )}
                </button>
              )
            })}
          </nav>
        </CardHeader>

        <CardContent className="space-y-6 pt-6">
          {message && (
            <div
              role={message.tone === "error" ? "alert" : "status"}
              className={cn("rounded-md border px-3 py-2 text-sm", statusSurface(message.tone), "text-foreground")}
            >
              {message.text}
            </div>
          )}
          {yamlError && (
            <div
              role="alert"
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm",
                statusSurface("error"),
                "text-foreground",
              )}
            >
              <span className="min-w-0 break-words">
                The edited YAML is not valid. {yamlError} The form shows the last valid version, and changing the form replaces the YAML.
              </span>
              <Button type="button" size="sm" variant="outline" onClick={() => setYamlEdit(null)}>
                Discard YAML edits
              </Button>
            </div>
          )}

          {step === 0 && <DetailsStep draft={draft} blueprints={blueprints} issues={issues} onUpdate={updateDraft} />}
          {step === 1 && <EffectsStep draft={draft} issues={issues} isAdmin={isAdmin} onUpdate={updateDraft} />}
          {step === 2 && <NotificationsStep draft={draft} issues={issues} onUpdate={updateDraft} />}
          {step === 3 && (
            <ReviewStep draft={draft} issues={issues} yamlText={currentYaml} onYamlChange={handleYamlChange} onGoToStep={setStep} />
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <Button type="button" variant="outline" disabled={step === 0} onClick={() => setStep((s) => s - 1)}>
              <ChevronLeft /> Back
            </Button>
            {step < STEPS.length - 1 ? (
              <Button key="next" type="button" onClick={() => setStep((s) => s + 1)}>
                Next <ChevronRight />
              </Button>
            ) : (
              <div key="save" className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" disabled={cannotExport} onClick={exportDraft}>
                  <Download /> Export .yml
                </Button>
                {canManageScenarios ? (
                  <Button
                    type="button"
                    disabled={busy !== null || cannotExport || issues.length > 0}
                    onClick={() => void run(() => onSaveScenario(currentYaml, { status: "approved" }))}
                  >
                    {busy === "save-scenario" && <Loader2 className="animate-spin" />}
                    Save scenario (v{nextVersion})
                  </Button>
                ) : (
                  <span className="text-xs text-muted-foreground">Exercise control or a LUX admin can save scenarios.</span>
                )}
              </div>
            )}
          </div>
        </CardContent>
      </Card>
      </div>
    </div>
  )
}

function ActiveScenarioCallout({
  onView,
  activeScenarioId,
  activeScenario,
  isLiveRunning,
  canManage,
  busy,
  onUseBuiltIn,
  confirmBar,
}: {
  activeScenarioId: string | null
  activeScenario: ExerciseScenarioRecord | null
  isLiveRunning: boolean
  canManage: boolean
  busy: string | null
  onUseBuiltIn: () => void
  onView?: () => void
  confirmBar: ReactNode
}) {
  const isArchived = activeScenario?.status === "archived"
  return (
    <div className="space-y-2 rounded-md border border-border p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">This exercise uses</p>
          <p className="flex flex-wrap items-center gap-2 font-semibold">
            {activeScenario
              ? `${activeScenario.name} v${activeScenario.version}`
              : activeScenarioId
                ? "A scenario that is not in this list"
                : "Built-in catalog"}
            {isArchived && <Badge className={statusBadge("warning")}>Archived</Badge>}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {onView && (
            <Button type="button" size="sm" variant="outline" onClick={onView}>
              <Eye /> View
            </Button>
          )}
          {activeScenarioId && canManage && !isLiveRunning && (
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={onUseBuiltIn}>
              Use built-in catalog
            </Button>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {isLiveRunning
          ? "Pause the exercise to switch scenarios. You can still write the next one."
          : "A scenario sets the attacks, how they are graded, and the notifications an exercise starts with."}
      </p>
      {confirmBar}
    </div>
  )
}

function DetailsStep({
  draft,
  blueprints,
  issues,
  onUpdate,
}: {
  draft: ScenarioDraft
  blueprints: ScenarioBuilderWizardProps["blueprints"]
  issues: ScenarioDraftIssue[]
  onUpdate: DraftUpdate
}) {
  const id = useId()
  const nameIssue = issues.find((i) => i.step === 0)
  const extraBlueprints = [...new Set([draft.blueprint, DEFAULT_SCENARIO_BLUEPRINT])].filter(
    (bp) => bp && !blueprints.some((b) => b.id === bp),
  )
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="space-y-2">
        <Label htmlFor={`${id}-name`}>Scenario name</Label>
        <Input
          id={`${id}-name`}
          value={draft.name}
          aria-invalid={!!nameIssue}
          onChange={(e) => onUpdate((d) => ({ ...d, name: e.target.value }))}
        />
        {nameIssue && <p className="text-sm text-destructive">{nameIssue.message}</p>}
      </div>
      <Field label="Range blueprint" htmlFor={`${id}-blueprint`} hint="The Ludus blueprint this scenario is written for.">
        <select
          id={`${id}-blueprint`}
          className={SELECT_CLASS}
          value={draft.blueprint}
          onChange={(e) => onUpdate((d) => ({ ...d, blueprint: e.target.value }))}
        >
          {blueprints.map((bp) => (
            <option key={bp.id} value={bp.id}>
              {bp.name} ({bp.id}){bp.recommended ? ", recommended" : ""}
            </option>
          ))}
          {extraBlueprints.map((bp) => (
            <option key={bp} value={bp}>
              {bp}
              {blueprints.length > 0 ? " (not installed here)" : ""}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Description" htmlFor={`${id}-description`} className="md:col-span-2">
        <Textarea
          id={`${id}-description`}
          rows={3}
          value={draft.description}
          onChange={(e) => onUpdate((d) => ({ ...d, description: e.target.value }))}
        />
      </Field>
      <ScenarioPlanFields draft={draft} onUpdate={onUpdate} />
      {draft.scoring?.model !== "objectives" && <Field label="Starting score" htmlFor={`${id}-score`} hint="Points each blue team starts with, from 10 to 10000.">
        <NumberInput
          id={`${id}-score`}
          {...SCENARIO_LIMITS.startingScore}
          value={draft.startingScore}
          onChange={(n) => n !== null && onUpdate((d) => ({ ...d, startingScore: n }))}
        />
      </Field>}
      <Field
        label="Automated check interval (seconds)"
        htmlFor={`${id}-interval`}
        hint="How often LUX checks whether each attack still works, from 15 to 3600."
      >
        <NumberInput
          id={`${id}-interval`}
          {...SCENARIO_LIMITS.checkIntervalSeconds}
          value={draft.checkIntervalSeconds}
          onChange={(n) => n !== null && onUpdate((d) => ({ ...d, checkIntervalSeconds: n }))}
        />
      </Field>
    </div>
  )
}

function EffectsStep({
  draft,
  issues,
  isAdmin,
  onUpdate,
}: {
  draft: ScenarioDraft
  issues: ScenarioDraftIssue[]
  isAdmin: boolean
  onUpdate: DraftUpdate
}) {
  const [filter, setFilter] = useState<ScenarioCatalogCategory | "all">("all")
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set())
  const items = EXERCISE_EFFECT_CATALOG.filter((item) => filter === "all" || scenarioCatalogCategory(item) === filter)

  function setOpen(id: string, open: boolean) {
    setOpenIds((prev) => {
      const next = new Set(prev)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function addEffect(item: ExerciseCatalogItem | null) {
    const ids = new Set(draft.effects.map((e) => e.id))
    const effect = item ? catalogItemToEffectDraft(item, ids) : createCustomEffectDraft(ids)
    onUpdate((d) => ({ ...d, effects: [...d.effects, effect] }))
    setOpen(effect.id, true)
  }

  function replaceEffect(effect: ScenarioEffectDraft) {
    onUpdate((d) => ({ ...d, effects: d.effects.map((e) => (e.id === effect.id ? effect : e)) }))
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
      <section aria-label="Action catalog" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Attack catalog</h3>
          <Button type="button" size="sm" variant="outline" onClick={() => addEffect(null)}>
            <Plus /> Custom attack
          </Button>
        </div>
        <div role="group" aria-label="Filter actions" className="flex flex-wrap gap-1.5">
          {CATALOG_FILTERS.map((f) => (
            <Button
              key={f.id}
              type="button"
              size="sm"
              variant={filter === f.id ? "secondary" : "ghost"}
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </Button>
          ))}
        </div>
        <ul className="space-y-2">
          {items.map((item) => (
            <li key={item.id} className="flex items-start justify-between gap-2 rounded-md border border-border p-2.5">
              <div className="min-w-0">
                <p className="text-sm font-medium">{item.label}</p>
                <p className="text-xs text-muted-foreground">
                  {item.mitreTechnique} · −{item.pointsPenalty} / +{item.pointsRecovery} pts
                </p>
              </div>
              <Button type="button" size="sm" variant="outline" aria-label={`Add ${item.label}`} onClick={() => addEffect(item)}>
                <Plus /> Add
              </Button>
            </li>
          ))}
        </ul>
      </section>

      <section aria-label="Scenario attacks" className="space-y-3">
        <h3 className="text-sm font-semibold">Attacks in this scenario ({draft.effects.length})</h3>
        {draft.effects.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No attacks yet. Add one from the catalog. Without any, an exercise uses the built-in catalog.
          </p>
        ) : (
          <ul className="space-y-3">
            {draft.effects.map((effect, idx) => (
              <li key={effect.id}>
                <EffectCard
                  effect={effect}
                  draft={draft}
                  index={idx}
                  count={draft.effects.length}
                  open={openIds.has(effect.id)}
                  isAdmin={isAdmin}
                  issues={issues.filter((i) => i.step === 1 && i.itemId === effect.id)}
                  onOpenChange={(open) => setOpen(effect.id, open)}
                  onChange={replaceEffect}
                  onMove={(to) => onUpdate((d) => ({ ...d, effects: moveItem(d.effects, idx, to) }))}
                  onRemove={() => onUpdate((d) => ({ ...d, effects: d.effects.filter((e) => e.id !== effect.id) }))}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

function EffectCard({
  effect,
  draft,
  index,
  count,
  open,
  isAdmin,
  issues,
  onOpenChange,
  onChange,
  onMove,
  onRemove,
}: {
  effect: ScenarioEffectDraft
  draft: ScenarioDraft
  index: number
  count: number
  open: boolean
  isAdmin: boolean
  issues: ScenarioDraftIssue[]
  onOpenChange: (open: boolean) => void
  onChange: (effect: ScenarioEffectDraft) => void
  onMove: (to: number) => void
  onRemove: () => void
}) {
  const id = useId()
  const patch = (fields: Partial<ScenarioEffectDraft>) => onChange({ ...effect, ...fields })
  const info = scenarioCheckKindInfo(effect.checkKind)
  const isCustom = isCustomScriptCheck(effect.checkKind)
  const roles = [...new Set<string>([...SCENARIO_TARGET_ROLES, ...effect.targetRoles])]
  const name = effect.label.trim() || effect.id

  return (
    <div className="rounded-md border border-border bg-card">
      <div className="flex items-center gap-2 p-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
          className="flex min-w-0 flex-1 items-start gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDown className={cn("mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")} />
          <span className="min-w-0 space-y-0.5">
            <span className="block truncate text-sm font-medium">
              {index + 1}. {name}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {effect.offsetMinutes != null && `${offsetLabel(effect.offsetMinutes, draft.dayMinutes)} · `}{describeCheck(effect)} · {effectPoints(effect, draft)}
            </span>
          </span>
        </button>
        <RowButtons name={name} index={index} count={count} onMove={onMove} onRemove={onRemove} />
      </div>
      {issues.length > 0 && (
        <ul className="px-3 pb-2 text-sm text-destructive">
          {issues.map((i) => (
            <li key={i.message}>{i.message}</li>
          ))}
        </ul>
      )}
      {open && (
        <div className="space-y-4 border-t border-border p-3">
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Label" htmlFor={`${id}-label`} hint={`ID: ${effect.id}`} className="md:col-span-2">
              <Input id={`${id}-label`} value={effect.label} onChange={(e) => patch({ label: e.target.value })} />
            </Field>
            <Field label="Summary" htmlFor={`${id}-summary`} className="md:col-span-2">
              <Input id={`${id}-summary`} value={effect.summary} onChange={(e) => patch({ summary: e.target.value })} />
            </Field>
            <Field label="MITRE tactic" htmlFor={`${id}-tactic`}>
              <Input
                id={`${id}-tactic`}
                list={`${id}-tactics`}
                value={effect.mitreTactic}
                placeholder="persistence"
                onChange={(e) => patch({ mitreTactic: e.target.value })}
              />
              <datalist id={`${id}-tactics`}>
                {MITRE_TACTICS.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Field>
            <Field label="MITRE technique" htmlFor={`${id}-technique`}>
              <Input
                id={`${id}-technique`}
                value={effect.mitreTechnique}
                placeholder="T1136.001"
                onChange={(e) => patch({ mitreTechnique: e.target.value })}
              />
            </Field>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Target roles</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {roles.map((role) => (
                <label key={role} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={effect.targetRoles.includes(role)}
                    onCheckedChange={(checked) =>
                      patch({
                        targetRoles:
                          checked === true
                            ? [...effect.targetRoles, role]
                            : effect.targetRoles.filter((r) => r !== role),
                      })
                    }
                  />
                  {ROLE_LABELS[role] ?? role}
                </label>
              ))}
            </div>
          </fieldset>

          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Specific host (optional)" htmlFor={`${id}-target-host`} hint="Limits the attack to one host, such as ws02.">
              <Input
                id={`${id}-target-host`}
                className="font-mono"
                value={effect.targetHost ?? ""}
                onChange={(e) => patch({ targetHost: e.target.value })}
              />
            </Field>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <Field
              label="Automated check"
              htmlFor={`${id}-check`}
              hint="LUX runs this on the target VM to see whether the attack still works."
            >
              <select
                id={`${id}-check`}
                className={SELECT_CLASS}
                value={effect.checkKind}
                onChange={(e) => onChange(effectWithCheckKind(effect, e.target.value as ExerciseCheckKind | ""))}
              >
                <option value="">None, graded by hand</option>
                {SCENARIO_CHECK_KINDS.map((k) => (
                  <option key={k.kind} value={k.kind}>
                    {k.label}
                  </option>
                ))}
              </select>
            </Field>
            {info?.paramKey && (
              <Field label={info.paramLabel} htmlFor={`${id}-param`}>
                <Input
                  id={`${id}-param`}
                  className="font-mono"
                  value={effect.checkParamValue}
                  placeholder={info.placeholder}
                  onChange={(e) => patch({ checkParamValue: e.target.value })}
                />
              </Field>
            )}
            {info?.paramKey === "username" && (
              <Field label="Group (optional)" htmlFor={`${id}-group`} hint="Removing the account from this group also counts as fixed.">
                <Input
                  id={`${id}-group`}
                  className="font-mono"
                  value={effect.checkGroupName ?? ""}
                  onChange={(e) => patch({ checkGroupName: e.target.value })}
                />
              </Field>
            )}
            {effect.checkKind && (
              <Field
                label="Objective"
                htmlFor={`${id}-objective`}
                hint="Choose hardening for a weakness that exists before play. A team that fixed it early earns the recovery points."
              >
                <select
                  id={`${id}-objective`}
                  className={SELECT_CLASS}
                  value={effect.checkObjective ?? "response"}
                  onChange={(e) => patch({ checkObjective: e.target.value === "hardening" ? "hardening" : undefined })}
                >
                  <option value="response">Response: fix it after it happens</option>
                  <option value="hardening">Hardening: fix a weakness seeded earlier</option>
                </select>
              </Field>
            )}
            {effect.checkKind === "modbus_register_changed" && (
              <>
                <Field label="Holding register" htmlFor={`${id}-register`}>
                  <NumberInput
                    id={`${id}-register`}
                    {...SCENARIO_LIMITS.modbusValue}
                    value={effect.checkModbusRegister}
                    onChange={(n) => n !== null && patch({ checkModbusRegister: n })}
                  />
                </Field>
                <Field label="Expected baseline value" htmlFor={`${id}-baseline`} hint="Any other value counts as active.">
                  <NumberInput
                    id={`${id}-baseline`}
                    {...SCENARIO_LIMITS.modbusValue}
                    value={effect.checkModbusBaseline}
                    onChange={(n) => n !== null && patch({ checkModbusBaseline: n })}
                  />
                </Field>
                <Field label="Modbus host" htmlFor={`${id}-host`} hint="An address or a host name such as sim. LUX fills in each team's address.">
                  <Input
                    id={`${id}-host`}
                    className="font-mono"
                    value={effect.checkModbusHost}
                    onChange={(e) => patch({ checkModbusHost: e.target.value })}
                  />
                </Field>
                <Field label="Modbus port" htmlFor={`${id}-port`}>
                  <NumberInput
                    id={`${id}-port`}
                    min={1}
                    max={65535}
                    value={effect.checkModbusPort}
                    onChange={(n) => n !== null && patch({ checkModbusPort: n })}
                  />
                </Field>
              </>
            )}
            {isCustom && (
              <>
                <Field label="Exit code when still active" htmlFor={`${id}-exit`} hint="Usually 0, and then 1 means the blue team fixed it. Enter 1 to swap them. Any other result is a failed check.">
                  <NumberInput
                    id={`${id}-exit`}
                    min={0}
                    max={255}
                    value={effect.checkInEffectExitCode ?? 0}
                    onChange={(n) => n !== null && patch({ checkInEffectExitCode: n })}
                  />
                </Field>
                <Field
                  label={info?.paramLabel ?? "Script"}
                  htmlFor={`${id}-command`}
                  className="md:col-span-2"
                  hint={isAdmin ? undefined : "Only a LUX admin can approve a scenario with a custom script."}
                >
                  <Textarea
                    id={`${id}-command`}
                    rows={4}
                    spellCheck={false}
                    className="font-mono text-xs"
                    value={effect.checkCommand}
                    placeholder={info?.placeholder}
                    onChange={(e) => patch({ checkCommand: e.target.value })}
                  />
                </Field>
              </>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <EffectPlanFields effect={effect} draft={draft} patch={patch} />
            {draft.scoring?.model !== "objectives" && (<>
            <Field label="Penalty points" htmlFor={`${id}-penalty`} hint="Taken once from the blue team when the attack takes effect.">
              <NumberInput
                id={`${id}-penalty`}
                {...SCENARIO_LIMITS.points}
                value={effect.pointsPenalty}
                onChange={(n) => n !== null && patch({ pointsPenalty: n })}
              />
            </Field>
            <Field label="Recovery points" htmlFor={`${id}-recovery`} hint="Given back when the blue team fixes it.">
              <NumberInput
                id={`${id}-recovery`}
                {...SCENARIO_LIMITS.points}
                value={effect.pointsRecovery}
                onChange={(n) => n !== null && patch({ pointsRecovery: n })}
              />
            </Field>
            </>)}
            <Field label="Caldera adversary ID (optional)" htmlFor={`${id}-adversary`}>
              <Input
                id={`${id}-adversary`}
                className="font-mono"
                value={effect.calderaAdversaryId}
                onChange={(e) => patch({ calderaAdversaryId: e.target.value })}
              />
            </Field>
            <Field label="Caldera ability ID (optional)" htmlFor={`${id}-ability`} hint="Without one, red carries the attack out by hand.">
              <Input
                id={`${id}-ability`}
                className="font-mono"
                value={effect.calderaAbilityId}
                onChange={(e) => patch({ calderaAbilityId: e.target.value })}
              />
            </Field>
            {effect.calderaAbilityId.trim() && (
              <Field label="Run from host (optional)" htmlFor={`${id}-run-host`} hint="Only when another host runs the ability, such as hmi.">
                <Input
                  id={`${id}-run-host`}
                  className="font-mono"
                  value={effect.calderaHost ?? ""}
                  onChange={(e) => patch({ calderaHost: e.target.value })}
                />
              </Field>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function attachPreview(yamlContent: string): string {
  const base = "It replaces the current attacks and checks"
  try {
    const next = parseScenarioYaml(yamlContent)
    return `${base}, ${next.scoring.model === "objectives" ? "scores objectives as a percentage" : `sets the starting score to ${next.startingScore}`} and checks every ${next.checkIntervalSeconds} seconds, and swaps unsent scenario notifications for its ${plural(next.injects.length, "notification")}.`
  } catch {
    return `${base}.`
  }
}

function NotificationsStep({
  draft,
  issues,
  onUpdate,
}: {
  draft: ScenarioDraft
  issues: ScenarioDraftIssue[]
  onUpdate: DraftUpdate
}) {
  const id = useId()
  const items = draft.notifications

  function add(preset?: (typeof EXERCISE_INJECT_TEMPLATES)[number]) {
    onUpdate((d) => {
      const offsets = d.notifications.map((n) => n.offsetMinutes ?? 0)
      const last = offsets.length > 0 ? Math.max(...offsets) + 15 : 0
      const item: ScenarioNotificationDraft = {
        id: uniqueScenarioId(preset ? `inj-${preset.id}` : "inj-custom", new Set(d.notifications.map((n) => n.id))),
        title: preset?.title ?? "",
        body: preset?.body ?? "",
        audience: preset?.audience ?? "blue",
        offsetMinutes: Math.min(SCENARIO_LIMITS.offsetMinutes.max, last),
      }
      return { ...d, notifications: [...d.notifications, item] }
    })
  }

  function patch(itemId: string, fields: Partial<ScenarioNotificationDraft>) {
    onUpdate((d) => ({
      ...d,
      notifications: d.notifications.map((n) => (n.id === itemId ? { ...n, ...fields } : n)),
    }))
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Add a notification</h3>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" onClick={() => add()}>
            <Plus /> Blank notification
          </Button>
          {EXERCISE_INJECT_TEMPLATES.map((tpl) => (
            <Button key={tpl.id} type="button" size="sm" variant="outline" onClick={() => add(tpl)}>
              <Plus /> {tpl.label}
            </Button>
          ))}
        </div>
      </div>

      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">No scheduled notifications yet.</p>
      ) : (
        <ul className="space-y-3">
          {items.map((item, idx) => (
            <li key={item.id} className="space-y-4 rounded-md border border-border p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Badge variant="outline" className="shrink-0 font-mono">
                    {offsetLabel(item.offsetMinutes, draft.dayMinutes)}
                  </Badge>
                  <span className="truncate text-sm font-medium">{item.title.trim() || "Untitled notification"}</span>
                </div>
                <RowButtons
                  name={item.title.trim() || "notification"}
                  index={idx}
                  count={items.length}
                  onMove={(to) => onUpdate((d) => ({ ...d, notifications: moveItem(d.notifications, idx, to) }))}
                  onRemove={() => onUpdate((d) => ({ ...d, notifications: d.notifications.filter((n) => n.id !== item.id) }))}
                />
              </div>
              <div className="grid gap-4 md:grid-cols-4">
                <OptionalClock label="Planned time" hint="Without one it is sent manually." empty="Set a time" value={item.offsetMinutes} dayMinutes={draft.dayMinutes} onChange={(n) => patch(item.id, { offsetMinutes: n })} />
                <Field label="Audience" htmlFor={`${id}-${idx}-audience`}>
                  <select
                    id={`${id}-${idx}-audience`}
                    className={SELECT_CLASS}
                    value={item.audience}
                    onChange={(e) => patch(item.id, { audience: e.target.value as ExerciseInjectAudience })}
                  >
                    {EXERCISE_INJECT_AUDIENCES.map((a) => (
                      <option key={a} value={a}>
                        {AUDIENCE_LABEL[a]}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor={`${id}-${idx}-title`}>Title</Label>
                  <Input id={`${id}-${idx}-title`} value={item.title} onChange={(e) => patch(item.id, { title: e.target.value })} />
                  {issues
                    .filter((i) => i.step === 2 && i.itemId === item.id)
                    .map((i) => (
                      <p key={i.message} className="text-sm text-destructive">
                        {i.message}
                      </p>
                    ))}
                </div>
                <Field label="Message" htmlFor={`${id}-${idx}-body`} className="md:col-span-4">
                  <Textarea
                    id={`${id}-${idx}-body`}
                    rows={3}
                    value={item.body}
                    onChange={(e) => patch(item.id, { body: e.target.value })}
                  />
                </Field>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ReviewStep({
  draft,
  issues,
  yamlText,
  onYamlChange,
  onGoToStep,
}: {
  draft: ScenarioDraft
  issues: ScenarioDraftIssue[]
  yamlText: string
  onYamlChange: (text: string) => void
  onGoToStep: (step: number) => void
}) {
  const id = useId()
  const [showYaml, setShowYaml] = useState(false)
  const byTime = [...draft.notifications].sort(
    (a, b) => (a.offsetMinutes ?? Infinity) - (b.offsetMinutes ?? Infinity) || 0,
  )
  const nameOf = (itemId?: string) =>
    draft.effects.find((e) => e.id === itemId)?.label.trim() ||
    draft.notifications.find((n) => n.id === itemId)?.title.trim() ||
    itemId

  return (
    <div className="space-y-5">
      {issues.length > 0 && (
        <div className={cn("space-y-2 rounded-md border p-3 text-sm", statusSurface("warning"), "text-foreground")}>
          <p className="font-medium">
            {issues.some((i) => i.blocksSave) ? "Fix these fields before saving." : "Fix these checks before submitting for review. You can save a draft now."}
          </p>
          <ul className="space-y-1">
            {issues.map((issue) => (
              <li key={`${issue.step}-${issue.itemId}-${issue.message}`}>
                <button type="button" className="text-left underline-offset-4 hover:underline" onClick={() => onGoToStep(issue.step)}>
                  {issue.itemId ? `${nameOf(issue.itemId)}: ` : ""}
                  {issue.message}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <dl className="grid gap-3 rounded-md border border-border p-4 text-sm sm:grid-cols-2">
        <div className="sm:col-span-2">
          <dt className="text-xs text-muted-foreground">Scenario</dt>
          <dd className="font-medium">{draft.name.trim() || "Untitled scenario"}</dd>
          {draft.description.trim() && <dd className="whitespace-pre-line text-muted-foreground">{draft.description.trim()}</dd>}
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Range blueprint</dt>
          <dd className="break-all font-mono text-xs">{draft.blueprint}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Scoring</dt>
          <dd>
            {draft.scoring?.model === "objectives" ? "Objectives scored as a percentage" : `Starts at ${draft.startingScore} points`}, checked every {draft.checkIntervalSeconds} seconds
          </dd>
        </div>
      </dl>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Attacks ({draft.effects.length})</h3>
        {draft.effects.length === 0 ? (
          <p className="text-sm text-muted-foreground">No effects. An exercise using this scenario keeps the built-in default catalog.</p>
        ) : (
          <ol className="divide-y divide-border rounded-md border border-border text-sm">
            {draft.effects.map((effect) => (
              <li key={effect.id} className="space-y-1 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{effect.label.trim() || effect.id}</span>
                  {effect.mitreTechnique && (
                    <Badge variant="outline" className="font-mono">
                      {effect.mitreTechnique}
                    </Badge>
                  )}
                  <span className="text-xs text-muted-foreground">
                    {effectPoints(effect, draft)}
                  </span>
                </div>
                <p className="break-words text-xs text-muted-foreground">
                  {describeCheck(effect)}
                  {effect.targetRoles.length > 0 && ` · Targets ${effect.targetRoles.map((r) => ROLE_LABELS[r] ?? r).join(", ")}`}
                </p>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Notifications ({draft.notifications.length})</h3>
        {byTime.length === 0 ? (
          <p className="text-sm text-muted-foreground">No scheduled notifications.</p>
        ) : (
          <ol className="divide-y divide-border rounded-md border border-border text-sm">
            {byTime.map((item) => (
              <li key={item.id} className="space-y-1 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="font-mono">
                    {offsetLabel(item.offsetMinutes, draft.dayMinutes)}
                  </Badge>
                  <span className="font-medium">{item.title.trim() || "Untitled notification"}</span>
                  <span className="text-xs text-muted-foreground">To {AUDIENCE_LABEL[item.audience]}</span>
                </div>
                {item.body.trim() && <p className="whitespace-pre-line text-xs text-muted-foreground">{item.body.trim()}</p>}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="space-y-2">
        <Button type="button" size="sm" variant="ghost" aria-expanded={showYaml} onClick={() => setShowYaml((v) => !v)}>
          <ChevronDown className={cn("transition-transform", !showYaml && "-rotate-90")} /> Advanced: YAML
        </Button>
        {showYaml && (
          <Field label="Scenario YAML" htmlFor={`${id}-yaml`} hint="Valid edits here update the other steps as you type.">
            <Textarea
              id={`${id}-yaml`}
              rows={20}
              spellCheck={false}
              className="font-mono text-xs"
              value={yamlText}
              onChange={(e) => onYamlChange(e.target.value)}
            />
          </Field>
        )}
      </section>
    </div>
  )
}

function ScenarioLibrary({
  scenarios,
  activeScenarioId,
  isLiveRunning,
  canManage,
  busy,
  onSampleAdded,
  onView,
  onLoad,
  onReview,
  onAttach,
  renderConfirm,
}: {
  scenarios: ExerciseScenarioRecord[]
  activeScenarioId: string | null
  isLiveRunning: boolean
  canManage: boolean
  busy: string | null
  onSampleAdded: (scenario: ExerciseScenarioRecord) => Promise<void>
  onView: (scenario: ExerciseScenarioRecord) => void
  onLoad: (scenario: ExerciseScenarioRecord) => void
  onReview: (scenario: ExerciseScenarioRecord, status: ExerciseScenarioStatus) => void
  onAttach: (scenario: ExerciseScenarioRecord) => void
  renderConfirm: (scenario: ExerciseScenarioRecord) => ReactNode
}) {
  const groups = useMemo(() => {
    const bySlug = new Map<string, Array<{ scenario: ExerciseScenarioRecord; parsed: ReturnType<typeof yamlToScenarioDraft> }>>()
    for (const scenario of [...scenarios].sort((a, b) => b.version - a.version)) {
      const rows = bySlug.get(scenario.slug) ?? []
      rows.push({ scenario, parsed: yamlToScenarioDraft(scenario.yamlContent) })
      bySlug.set(scenario.slug, rows)
    }
    return [...bySlug.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [scenarios])

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base font-semibold">Saved scenarios</CardTitle>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {groups.length === 0 && (
          <p className="text-sm text-muted-foreground">No saved scenarios yet. Add a sample or save one from the builder.</p>
        )}
        {groups.map(([slug, rows]) => (
          <section key={slug} className="space-y-2">
            <h3 className="text-sm font-semibold">{rows[0]!.scenario.name}</h3>
            <ul className="divide-y divide-border rounded-md border border-border">
              {rows.map(({ scenario: sc, parsed }) => {
                const isActive = sc.id === activeScenarioId
                const isArchived = sc.status === "archived"
                return (
                  <li key={sc.id} className={cn("space-y-2 p-3", isActive && "bg-accent/50")}>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="font-medium">Version {sc.version}</span>
                          {isArchived && <Badge className={statusBadge("aborted")}>Archived</Badge>}
                          {isActive && (
                            <Badge className={statusBadge("info")}>
                              <CheckCircle2 className="mr-1 h-3 w-3" /> In use
                            </Badge>
                          )}
                          <span className="text-xs text-muted-foreground">
                            {parsed.ok
                              ? `${plural(parsed.draft.effects.length, "attack")}, ${plural(parsed.draft.notifications.length, "notification")}`
                              : "This YAML can no longer be read."}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Created {formatActionDateTime(sc.createdAt)} by {sc.createdBy}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          aria-label={`View ${sc.name} v${sc.version}`}
                          onClick={() => onView(sc)}
                        >
                          <Eye /> View
                        </Button>
                        {canManage && !isArchived && !isActive && !isLiveRunning && (
                          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAttach(sc)}>
                            Use on this exercise
                          </Button>
                        )}
                        <Button type="button" size="sm" variant="outline" onClick={() => onLoad(sc)}>
                          Edit in builder
                        </Button>
                        {canManage && isArchived && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy !== null || (isLiveRunning && isActive)}
                            onClick={() => onReview(sc, "approved")}
                          >
                            Restore
                          </Button>
                        )}
                        {canManage && !isArchived && !(isLiveRunning && isActive) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy !== null}
                            onClick={() => onReview(sc, "archived")}
                          >
                            <Archive /> Archive
                          </Button>
                        )}
                      </div>
                    </div>
                    {renderConfirm(sc)}
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
        {canManage && <ScenarioSamples onAdded={onSampleAdded} />}
      </CardContent>
    </Card>
  )
}
