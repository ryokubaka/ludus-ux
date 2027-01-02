"use client"

import { useCallback, useRef, useState } from "react"
import { replaceEqualDeep } from "@tanstack/react-query"
import { useToast } from "@/hooks/use-toast"
import type { BulkOutcome } from "@/lib/exercise/flow-types"

export async function postExercise<T = Record<string, unknown>>(exerciseId: string, path: string, body: unknown): Promise<T & { warning?: string }> {
  const res = await fetch(`/api/exercise/${encodeURIComponent(exerciseId)}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null)
  const data = ((await res?.json().catch(() => ({}))) ?? {}) as T & { error?: string; warning?: string }
  if (!res?.ok) throw new Error(data.error || "That did not work. Try again.")
  return data
}

/** One line per failed item. */
export function bulkProblems(results: readonly BulkOutcome[], nameOf: (id: string) => string): string {
  return results.filter((r) => !r.ok).map((r) => `${nameOf(r.id)}: ${r.error ?? "failed"}`).join(" ")
}

/** Run a request, refresh, and say how it went. Resolves to whether it worked. */
export function useExerciseAction(exerciseId: string, refresh: () => Promise<unknown>) {
  const { toast } = useToast()
  const [busy, setBusy] = useState(false)
  const run = useCallback(
    async <T = Record<string, unknown>>(path: string, body: unknown, done?: string | ((data: T) => { title: string; problem?: string })): Promise<boolean> => {
      setBusy(true)
      try {
        const data = await postExercise<T>(exerciseId, path, body)
        await refresh()
        const said = typeof done === "function" ? done(data) : done ? { title: done } : null
        if (data.warning) toast({ title: "Check Caldera", description: data.warning, variant: "destructive" })
        if (said?.problem) toast({ title: said.title, description: said.problem, variant: "destructive" })
        else if (said) toast({ title: said.title })
        return true
      } catch (err) {
        toast({ title: "Action failed", description: err instanceof Error ? err.message : String(err), variant: "destructive" })
        await refresh()
        return false
      } finally {
        setBusy(false)
      }
    },
    [exerciseId, refresh, toast],
  )
  return { busy, run }
}

type Loaded<T> = { ok: true; view: T; changed: boolean } | { ok: false; status: number; error?: string }

/** Reads an exercise view, reusing what is unchanged since the last read. */
export function useViewLoader<T extends { catalog: readonly unknown[] }>() {
  const held = useRef<{ id: string; etag: string | null; version: string | null; view: T } | null>(null)
  const load = useCallback(async (id: string, signal?: AbortSignal): Promise<Loaded<T>> => {
    const prev = held.current?.id === id ? held.current : null
    const query = prev?.version ? `?poll=1&catalog=${encodeURIComponent(prev.version)}` : "?poll=1"
    const res = await fetch(`/api/exercise/${encodeURIComponent(id)}${query}`, {
      signal,
      cache: "no-store",
      headers: prev?.etag ? { "If-None-Match": prev.etag } : undefined,
    })
    if (res.status === 304 && prev) return { ok: true, view: prev.view, changed: false }
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; catalogVersion?: string }
    if (!res.ok) {
      if (res.status === 404) held.current = null
      return { ok: false, status: res.status, error: data.error }
    }
    const view = replaceEqualDeep(prev?.view ?? null, { ...data, catalog: data.catalog ?? prev?.view.catalog ?? [] } as T)
    if (!signal?.aborted) held.current = { id, etag: res.headers.get("ETag"), version: data.catalogVersion ?? null, view }
    return { ok: true, view, changed: true }
  }, [])
  return load
}

/** How often to re-read. Overnight pauses and finished exercises change rarely. */
export function viewPollMs(status: string | undefined): number {
  if (status === "running") return 5_000
  if (status === "paused") return 10_000
  return status === "ended" ? 30_000 : 15_000
}
