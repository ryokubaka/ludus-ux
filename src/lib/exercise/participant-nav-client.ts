"use client"
import { FULL_NAV_COOKIE } from "@/lib/exercise/nav-cookie"

import { useSyncExternalStore } from "react"

const KEY = "lux-exercise-only"
const EVENT = "lux-exercise-only-change"

const read = () => {
  try {
    return sessionStorage.getItem(KEY) === "1" && !document.cookie.includes(`${FULL_NAV_COOKIE}=1`)
  } catch {
    return false
  }
}

export function setExerciseOnlyNav(on: boolean): void {
  try {
    if (on) sessionStorage.setItem(KEY, "1")
    else sessionStorage.removeItem(KEY)
  } catch {
    return
  }
  window.dispatchEvent(new Event(EVENT))
}

/** Let a participant open the full LUX navigation for this browser session. */
export function showFullNav(): void {
  document.cookie = `${FULL_NAV_COOKIE}=1; path=/; samesite=lax`
  window.dispatchEvent(new Event(EVENT))
}

function subscribe(fn: () => void) {
  window.addEventListener(EVENT, fn)
  return () => window.removeEventListener(EVENT, fn)
}

/** True for exercise members with no range of their own. */
export function useExerciseOnlyNav(): boolean {
  return useSyncExternalStore(subscribe, read, () => false)
}
