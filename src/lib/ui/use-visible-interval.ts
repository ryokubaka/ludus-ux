"use client"

import { useEffect, useRef } from "react"

/**
 * Run `fn` every `ms` while the tab is visible, and once when it becomes visible
 * again. A tick is skipped while the previous one is still in flight. Pass null
 * to stop. Set `runWhenHidden` for work that must be followed in the background.
 */
export function useVisibleInterval(
  fn: () => void | Promise<unknown>,
  ms: number | null,
  { runWhenHidden = false }: { runWhenHidden?: boolean } = {},
): void {
  const fnRef = useRef(fn)
  useEffect(() => {
    fnRef.current = fn
  }, [fn])

  useEffect(() => {
    if (ms == null) return
    return startVisibleInterval(() => fnRef.current(), ms, runWhenHidden)
  }, [ms, runWhenHidden])
}

/** Timer behind `useVisibleInterval`. Returns the cleanup. */
export function startVisibleInterval(
  fn: () => void | Promise<unknown>,
  ms: number,
  runWhenHidden = false,
): () => void {
  let inFlight = false
  const run = () => {
    if (inFlight) return
    const result = fn()
    if (!result) return
    inFlight = true
    void result.catch(() => {}).finally(() => {
      inFlight = false
    })
  }
  const isVisible = () => document.visibilityState === "visible"
  const id = setInterval(() => {
    if (runWhenHidden || isVisible()) run()
  }, ms)
  const onVisibility = () => {
    if (isVisible()) run()
  }
  document.addEventListener("visibilitychange", onVisibility)
  return () => {
    clearInterval(id)
    document.removeEventListener("visibilitychange", onVisibility)
  }
}
