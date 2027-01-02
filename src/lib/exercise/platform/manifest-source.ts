import "server-only"
import { logWarn } from "@/lib/logs/log-safe"

import { parseExerciseManifest, summarizeManifest, type ExerciseManifest } from "@/lib/exercise/platform/manifest"
import { cachedManifest, storeManifest, type CachedManifest } from "@/lib/exercise/platform/manifest-cache"
import type { ManifestLookup } from "@/lib/exercise/platform/types"
import { EXERCISE_CONTROL_BLUEPRINT, exerciseSourceUrl, resolveExerciseSourceRef } from "@/lib/exercise/prerequisites"
import { listSources, sourceRowId } from "@/lib/sources/ludus-source-client"
import { ludusSourceGitRef } from "@/lib/sources/ludus-source-ref"
import { fetchRepoRawFile, gitUrlToRepoApiBase } from "@/lib/templates/template-repo-client"

const TTL_MS = 30 * 60_000
const RETRY_MS = 2 * 60_000
const FETCH_TIMEOUT_MS = 15_000

type Fetcher = (blueprintId: string, apiKey: string) => Promise<string | null>
let fetcherOverride: Fetcher | null = null
const inflight = new Map<string, Promise<CachedManifest>>()
const retryAt = new Map<string, number>()

export function setManifestFetcherForTests(fetcher: Fetcher | null): void {
  fetcherOverride = fetcher
  retryAt.clear()
}

function split(blueprintId: string): { source: string; short: string } {
  const i = blueprintId.lastIndexOf("/")
  return { source: i > 0 ? blueprintId.slice(0, i) : "", short: blueprintId.slice(i + 1) }
}

async function fetchFromSource(blueprintId: string, apiKey: string): Promise<string | null> {
  const { source, short } = split(blueprintId)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(short)) return null
  const registered = source && apiKey ? (await listSources(apiKey).catch(() => [])).find((s) => sourceRowId(s) === source) : undefined
  let url: string
  let ref: string
  if (registered) {
    if (!registered.url) return null
    url = registered.url
    ref = ludusSourceGitRef(registered)
  } else {
    // Only blueprints from the exercise source are looked up there.
    const repo = exerciseSourceUrl().replace(/\.git$/, "").split("/").pop()!.toLowerCase()
    if (source && !source.toLowerCase().includes(repo)) return null
    url = exerciseSourceUrl()
    ref = await resolveExerciseSourceRef(url)
  }
  const apiBase = gitUrlToRepoApiBase(url)
  if (!apiBase) return null
  try {
    return await fetchRepoRawFile(apiBase, `blueprints/${short}/exercise-manifest.yml`, ref)
  } catch (err) {
    if (err instanceof Error && /HTTP 404/.test(err.message)) return null
    throw err
  }
}

async function refresh(blueprintId: string, apiKey: string): Promise<CachedManifest> {
  const fetcher = fetcherOverride ?? (process.env.VITEST ? null : fetchFromSource)
  const previous = cachedManifest(blueprintId)
  if (!fetcher) return previous ?? { manifest: null, problem: null, fetchedAt: 0 }
  let text: string | null
  try {
    let timer: ReturnType<typeof setTimeout> | undefined
    text = await Promise.race([
      fetcher(blueprintId, apiKey),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), FETCH_TIMEOUT_MS)
      }),
    ]).finally(() => clearTimeout(timer))
  } catch (err) {
    // Keep the last good copy while the source is unreachable.
    retryAt.set(blueprintId, Date.now() + RETRY_MS)
    logWarn(`[exercise] could not read the manifest of ${blueprintId}: ${err instanceof Error ? err.message : String(err)}`)
    return previous ?? { manifest: null, problem: null, fetchedAt: 0 }
  }
  let manifest: ExerciseManifest | null = null
  let problem: string | null = null
  if (text != null) {
    try {
      manifest = parseExerciseManifest(text)
      if (manifest.blueprint !== split(blueprintId).short) throw new Error(`Exercise manifest describes ${manifest.blueprint}.`)
    } catch (err) {
      manifest = null
      problem = err instanceof Error ? err.message : String(err)
    }
  }
  storeManifest(blueprintId, manifest, problem)
  return { manifest, problem, fetchedAt: Date.now() }
}

/** The manifest beside a blueprint. No manifest and no problem means the blueprint has none. */
export async function loadManifest(blueprintId: string, apiKey = "", fresh = false): Promise<CachedManifest> {
  const id = blueprintId.trim()
  if (!id) return { manifest: null, problem: null, fetchedAt: 0 }
  const hit = cachedManifest(id)
  if (!fresh && hit && Date.now() - hit.fetchedAt < TTL_MS) return hit
  if (!fresh && Date.now() < (retryAt.get(id) ?? 0)) return hit ?? { manifest: null, problem: null, fetchedAt: 0 }
  let work = inflight.get(id)
  if (!work) {
    work = refresh(id, apiKey).finally(() => inflight.delete(id))
    inflight.set(id, work)
  }
  return work
}

/** The Control Zone manifest from the same source as a team blueprint. */
export async function loadControlManifest(teamBlueprintId: string | undefined, apiKey = ""): Promise<ExerciseManifest | null> {
  const source = teamBlueprintId ? split(teamBlueprintId).source : ""
  return (await loadManifest(source ? `${source}/${EXERCISE_CONTROL_BLUEPRINT}` : EXERCISE_CONTROL_BLUEPRINT, apiKey)).manifest
}

export async function lookupManifest(blueprintId: string, apiKey = "", fresh = false): Promise<ManifestLookup> {
  const { manifest, problem } = await loadManifest(blueprintId, apiKey, fresh)
  return {
    blueprintId,
    manifest: manifest ? summarizeManifest(blueprintId, manifest) : null,
    problem: problem ?? (manifest?.drift.length ? `Some values differ from what LUX expects: ${manifest.drift.join(" ")}` : null),
  }
}
