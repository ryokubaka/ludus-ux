"use client"

import { useCallback, useRef, useState } from "react"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"

export interface ScopeGeneration {
  tag: string
  id: number
}

/** A new id for a new identity. `keep` accepts a switch the page made itself. */
export function nextScopeGeneration(
  current: ScopeGeneration,
  tag: string,
  keep?: (tag: string) => boolean,
): ScopeGeneration {
  if (current.tag === tag) return current
  return { tag, id: keep?.(tag) ? current.id : current.id + 1 }
}

/**
 * Key for a page that holds one identity's data in component state. Clearing
 * the query cache does not reach that state, so the page must remount when the
 * effective user changes, including from another tab. `isCurrent(id)` is false
 * once the page with that id was replaced, for responses that arrive late.
 */
export function useScopeGeneration(keep?: (tag: string) => boolean): {
  id: number
  isCurrent: (id: number) => boolean
} {
  const tag = useEffectiveScopeTag()
  const [generation, setGeneration] = useState<ScopeGeneration>({ tag, id: 0 })
  const next = nextScopeGeneration(generation, tag, keep)
  if (next !== generation) setGeneration(next)
  const latest = useRef(next.id)
  latest.current = next.id
  const isCurrent = useCallback((id: number) => latest.current === id, [])
  return { id: next.id, isCurrent }
}
