"use client"

import { useEffect, useRef } from "react"

/**
 * Run `callback` every `intervalMs`, skipping ticks while the tab is hidden.
 * Becoming visible again runs it at once. Set `runWhenHidden` while work is in
 * progress and must still be followed. `null` turns polling off.
 */
export function useVisiblePolling(
  callback: () => void,
  intervalMs: number | null,
  { runWhenHidden = false }: { runWhenHidden?: boolean } = {},
): void {
  const callbackRef = useRef(callback)
  useEffect(() => {
    callbackRef.current = callback
  }, [callback])

  useEffect(() => {
    if (intervalMs === null) return
    return startVisiblePolling(() => callbackRef.current(), intervalMs, runWhenHidden)
  }, [intervalMs, runWhenHidden])
}

/** Timer behind `useVisiblePolling`. Returns the cleanup. */
export function startVisiblePolling(
  callback: () => void,
  intervalMs: number,
  runWhenHidden = false,
): () => void {
  const timer = setInterval(() => {
    if (document.hidden && !runWhenHidden) return
    callback()
  }, intervalMs)
  const onVisibility = () => {
    if (!document.hidden) callback()
  }
  document.addEventListener("visibilitychange", onVisibility)
  return () => {
    clearInterval(timer)
    document.removeEventListener("visibilitychange", onVisibility)
  }
}
