"use client"

import { useEffect, useRef, useState } from "react"
import { BASE_POLL_MS, createIdlePollTracker } from "@/lib/ui/idle-poll-backoff"

/**
 * Backoff for a polled query. A click or key press while backed off returns it
 * to the base rate and calls `refresh`, which also replaces the pending timer.
 */
export function useIdlePollBackoff(key: string, refresh: () => void) {
  const [tracker] = useState(() => createIdlePollTracker())
  const refreshRef = useRef(refresh)
  useEffect(() => {
    refreshRef.current = refresh
  }, [refresh])

  useEffect(() => {
    const wake = () => {
      if (tracker.intervalMs(key) === BASE_POLL_MS) return
      tracker.reset()
      refreshRef.current()
    }
    window.addEventListener("pointerdown", wake, true)
    window.addEventListener("keydown", wake, true)
    return () => {
      window.removeEventListener("pointerdown", wake, true)
      window.removeEventListener("keydown", wake, true)
    }
  }, [key, tracker])

  return tracker
}
