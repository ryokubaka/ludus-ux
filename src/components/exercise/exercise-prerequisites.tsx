"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { Check, Loader2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/core/utils"
import type {
  ExercisePrerequisites as Status,
  PrerequisiteStep,
  PrerequisiteTemplate,
} from "@/lib/exercise/prerequisites"
import { statusSurface, statusText } from "@/lib/ui/status-colors"

interface ExercisePrerequisitesProps {
  /** Blueprint chosen for team ranges. Defaults to the installed `training-range`. */
  blueprintId?: string
  /** That blueprint is what the teams will deploy, not just the one preselected. */
  exact?: boolean
  /** Also check the shared Caldera server blueprint. */
  controlZone?: boolean
  /** Show nothing unless something is missing. */
  hideWhenReady?: boolean
  /** Blueprints, roles or templates changed on Ludus. */
  onChanged?: () => void
}

type Response = Status & { installing?: boolean }

const BUILD_POLL_MS = 30_000

function templateNote(t: PrerequisiteTemplate) {
  if (t.state === "building") return "building"
  if (t.state === "unbuilt") return "added, not built"
  return t.sourceId ? `not on Ludus, available from ${t.sourceId}` : "not on Ludus, and no registered source has it"
}

/**
 * What exercise ranges still need on Ludus, with one button that adds it.
 * Only LUX admins can read or install this, so others see nothing.
 */
export function ExercisePrerequisites({
  blueprintId,
  exact = false,
  controlZone = false,
  hideWhenReady = false,
  onChanged,
}: ExercisePrerequisitesProps) {
  const [status, setStatus] = useState<Response | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [installing, setInstalling] = useState(false)
  const [steps, setSteps] = useState<PrerequisiteStep[]>([])
  const [sourceUrl, setSourceUrl] = useState("")
  const [sourceRef, setSourceRef] = useState("")
  const request = useRef(0)
  const wasReady = useRef<boolean | null>(null)
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged

  const apply = useCallback((next: Response) => {
    // A template build that finishes on its own also changes what can be deployed.
    if (wasReady.current === false && next.ready) onChangedRef.current?.()
    wasReady.current = next.ready
    setStatus(next)
    setError(null)
  }, [])

  const check = useCallback(async () => {
    const seq = ++request.current
    const query = new URLSearchParams()
    if (blueprintId) query.set("blueprintId", blueprintId)
    if (exact) query.set("exact", "1")
    if (controlZone) query.set("controlZone", "1")
    try {
      const res = await fetch(`/api/exercise/prerequisites?${query}`)
      const body = await res.json().catch(() => ({}))
      if (seq !== request.current) return
      if (res.ok) apply(body as Response)
      else if (res.status === 401 || res.status === 403 || res.status === 404) setStatus(null)
      else setError(body.error || `HTTP ${res.status}`)
    } catch (err) {
      if (seq === request.current) setError((err as Error).message)
    } finally {
      if (seq === request.current) setLoading(false)
    }
  }, [apply, blueprintId, exact, controlZone])

  useEffect(() => {
    setLoading(true)
    void check()
  }, [check])

  const building = status?.missingTemplates.some((t) => t.state === "building") ?? false
  const runningElsewhere = Boolean(status?.installing) && !installing
  useEffect(() => {
    if (!building && !runningElsewhere) return
    const timer = setInterval(() => void check(), BUILD_POLL_MS)
    return () => clearInterval(timer)
  }, [building, runningElsewhere, check])

  const install = async () => {
    setInstalling(true)
    setSteps([])
    setError(null)
    try {
      const res = await fetch("/api/exercise/prerequisites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blueprintId, exact, controlZone, sourceUrl, sourceRef }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      // The answer is newer than any check still on its way.
      request.current += 1
      setSteps(body.steps ?? [])
      apply(body.status as Response)
      onChangedRef.current?.()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setInstalling(false)
    }
  }

  if (loading && !status) {
    if (hideWhenReady) return null
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Checking what the ranges need on Ludus…
      </p>
    )
  }

  if (!status) {
    if (!error) return null
    return (
      <div className={cn("flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs", statusSurface("error"), "text-foreground")}>
        <span className="min-w-0 break-words">Could not check what the ranges need: {error}</span>
        <Button type="button" size="sm" variant="outline" onClick={() => void check()}>
          Retry
        </Button>
      </div>
    )
  }

  const stepList = steps.length > 0 && (
    <ul className="space-y-1" aria-label="Setup results">
      {steps.map((step, i) => (
        <li key={i} className="flex items-start gap-1.5">
          {step.ok ? (
            <Check className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", statusText("success"))} aria-label="Done" />
          ) : (
            <X className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", statusText("error"))} aria-label="Failed" />
          )}
          <span className="min-w-0 break-words">
            {step.label}
            {step.detail && <span className="text-muted-foreground">: {step.detail}</span>}
          </span>
        </li>
      ))}
    </ul>
  )

  if (status.ready) {
    if (hideWhenReady && steps.length === 0) return null
    return (
      <div className={cn("space-y-1 rounded-md border px-3 py-2 text-xs", statusSurface("success"), "text-foreground")}>
        <p>Ludus has the blueprint, roles and templates these ranges need.</p>
        {stepList}
      </div>
    )
  }

  const absentBlueprints = status.blueprints.filter((b) => !b.id)
  const needsSource = absentBlueprints.some((b) => !b.sourceId)
  const templates = status.missingTemplates
  const canInstall =
    absentBlueprints.length > 0 ||
    status.missingRoles.length > 0 ||
    templates.some((t) => t.state === "unbuilt" || (t.state === "missing" && t.sourceId))
  const unsourced = templates.filter((t) => t.state === "missing" && !t.sourceId)
  const busy = installing || runningElsewhere

  return (
    <section
      aria-label="Range prerequisites"
      className={cn("space-y-2 rounded-md border px-3 py-2 text-xs", statusSurface("warning"), "text-foreground")}
    >
      <p className="text-sm font-medium">Ranges cannot deploy yet</p>
      <ul className="space-y-1.5">
        {absentBlueprints.map((bp) => (
          <li key={bp.name}>
            Blueprint <span className="font-mono">{bp.name}</span> is not installed.{" "}
            <span className="text-muted-foreground">
              {bp.sourceId ? `Available from ${bp.sourceId}.` : "No registered source has it, so LUX adds one."}
            </span>
          </li>
        ))}
        {status.missingRoles.length > 0 && (
          <li>
            {status.missingRoles.length === 1
              ? "1 Ansible role or collection is missing:"
              : `${status.missingRoles.length} Ansible roles or collections are missing:`}{" "}
            <span className="break-all font-mono text-muted-foreground">{status.missingRoles.join(", ")}</span>
          </li>
        )}
        {templates.map((t) => (
          <li key={t.name}>
            Template <span className="break-all font-mono">{t.name}</span>{" "}
            <span className="text-muted-foreground">{templateNote(t)}</span>
          </li>
        ))}
      </ul>
      {absentBlueprints.length > 0 && (
        <p className="text-muted-foreground">
          Roles and templates that only that blueprint names are checked after it is installed.
        </p>
      )}

      {needsSource && (
        <div className="grid gap-2 sm:grid-cols-[2fr_1fr]">
          <div className="space-y-1">
            <Label htmlFor="prereq-source-url" className="text-xs">
              Source repository
            </Label>
            <Input
              id="prereq-source-url"
              value={sourceUrl}
              placeholder={status.sourceUrl}
              onChange={(e) => setSourceUrl(e.target.value)}
              disabled={busy}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="prereq-source-ref" className="text-xs">
              Branch or tag
            </Label>
            <Input
              id="prereq-source-ref"
              value={sourceRef}
              placeholder="Found automatically"
              onChange={(e) => setSourceRef(e.target.value)}
              disabled={busy}
            />
          </div>
        </div>
      )}

      {stepList}
      {error && <p className={statusText("error")}>{error}</p>}
      {unsourced.length > 0 && (
        <p>
          Add {unsourced.length === 1 ? "that template" : "those templates"} on{" "}
          <Link href={`/templates?add=${encodeURIComponent(unsourced[0]!.name)}`} className="text-primary underline">
            Templates
          </Link>
          .
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {canInstall && (
          <Button type="button" size="sm" disabled={busy} onClick={() => void install()}>
            {busy && <Loader2 className="animate-spin" />}
            {busy ? "Setting up…" : "Set up prerequisites"}
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void check()}>
          Check again
        </Button>
        <span className="text-muted-foreground">
          {building
            ? "Template builds are running and can take more than an hour. You can leave this page."
            : canInstall
              ? "Adds what is listed and starts any template builds."
              : ""}
        </span>
      </div>
    </section>
  )
}
