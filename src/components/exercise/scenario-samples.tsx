"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { BundledScenario } from "@/lib/exercise/bundled-scenarios"
import type { ExerciseScenarioRecord } from "@/lib/exercise/types"

async function post(url: string, body: unknown): Promise<ExerciseScenarioRecord> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null)
  const data = ((await res?.json().catch(() => ({}))) ?? {}) as { scenario?: ExerciseScenarioRecord; error?: string }
  if (!res?.ok || !data.scenario) throw new Error(data.error || "Could not add that scenario.")
  return data.scenario
}

/** Sample scenarios that ship with LUX, and optionally an import of your own file. */
export function ScenarioSamples({ onAdded, allowImport = false, hide }: { onAdded: (scenario: ExerciseScenarioRecord) => void | Promise<void>; allowImport?: boolean; hide?: string }) {
  const [samples, setSamples] = useState<BundledScenario[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const file = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    const res = await fetch("/api/exercise/scenarios/samples").catch(() => null)
    if (res?.ok) setSamples(((await res.json()) as { samples: BundledScenario[] }).samples)
  }, [])
  useEffect(() => void load(), [load])

  async function add(key: string, work: () => Promise<ExerciseScenarioRecord>) {
    setBusy(key)
    setError(null)
    try {
      await onAdded(await work())
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const offered = samples.filter((s) => !s.scenarioId && s.id !== hide)
  if (offered.length === 0 && !allowImport) return null
  return (
    <div className="space-y-2">
      {offered.length > 0 && (
        <>
          <p className="text-xs font-medium text-muted-foreground">Sample scenarios</p>
          <ul className="divide-y divide-border rounded-md border border-border" aria-label="Sample scenarios">
            {offered.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{s.name}</div>
                  <p className="line-clamp-2 text-xs text-muted-foreground">{s.description}</p>
                  <p className="text-xs text-muted-foreground">
                    {s.effectCount} attacks · {s.injectCount} notifications · {s.blueprint.split("/").pop()}
                    {s.scoringModel === "objectives" ? " · objective scoring" : ""}
                  </p>
                </div>
                <Button type="button" size="sm" variant="outline" disabled={busy !== null} aria-label={`Use ${s.name}`} onClick={() => void add(s.id, () => post("/api/exercise/scenarios/samples", { id: s.id }))}>
                  {busy === s.id ? "Adding…" : allowImport ? "Use" : "Add"}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      {allowImport && (
        <>
          <input
            ref={file}
            type="file"
            accept=".yml,.yaml"
            className="hidden"
            aria-label="Scenario file"
            onChange={(e) => {
              const picked = e.target.files?.[0]
              e.target.value = ""
              if (picked) void add("file", async () => post("/api/exercise/scenarios", { yamlContent: await picked.text(), status: "approved" }))
            }}
          />
          <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => file.current?.click()}>
            <Upload /> Import a scenario file
          </Button>
        </>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  )
}
