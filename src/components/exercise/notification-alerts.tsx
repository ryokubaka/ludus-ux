"use client"

import { useCallback, useEffect, useState } from "react"
import { Bell, BellOff } from "lucide-react"
import { Button } from "@/components/ui/button"

const KEY = "lux-exercise-alerts"

/** Opt-in desktop notifications. */
export function useDesktopAlerts() {
  const [supported, setSupported] = useState(false)
  const [on, setOn] = useState(false)
  const [denied, setDenied] = useState(false)
  useEffect(() => {
    if (typeof Notification === "undefined") return
    setSupported(true)
    setDenied(Notification.permission === "denied")
    setOn(Notification.permission === "granted" && localStorage.getItem(KEY) === "1")
  }, [])
  const toggle = useCallback(async () => {
    if (on) {
      localStorage.removeItem(KEY)
      setOn(false)
      return
    }
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission()
    setDenied(permission === "denied")
    if (permission !== "granted") return
    localStorage.setItem(KEY, "1")
    setOn(true)
  }, [on])
  const notify = useCallback(
    (tag: string, title: string, body?: string) => {
      if (!on || (document.visibilityState === "visible" && document.hasFocus())) return
      try {
        const n = new Notification(title, { body, tag })
        n.onclick = () => {
          window.focus()
          n.close()
        }
      } catch {
        // Some mobile browsers only allow notifications from a service worker.
      }
    },
    [on],
  )
  return { supported, on, denied, toggle, notify }
}

export function DesktopAlertsToggle({ alerts }: { alerts: ReturnType<typeof useDesktopAlerts> }) {
  if (!alerts.supported) return null
  return (
    <Button
      type="button"
      size="sm"
      variant={alerts.on ? "secondary" : "ghost"}
      aria-pressed={alerts.on}
      disabled={alerts.denied}
      title={alerts.denied ? "Notifications are blocked in your browser settings." : "Get a desktop notification while this tab is in the background."}
      onClick={() => void alerts.toggle()}
    >
      {alerts.on ? <Bell /> : <BellOff />} {alerts.denied ? "Alerts blocked" : alerts.on ? "Desktop alerts on" : "Desktop alerts"}
    </Button>
  )
}

/** Prefix the tab title with a count. */
export function useTitleCount(count: number) {
  useEffect(() => {
    const strip = (t: string) => t.replace(/^\(\d+\) /, "")
    const apply = () => {
      const base = strip(document.title)
      const want = count > 0 ? `(${count}) ${base}` : base
      if (document.title !== want) document.title = want
    }
    apply()
    // The app sets the title again on navigation.
    const observer = new MutationObserver(apply)
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    return () => {
      observer.disconnect()
      document.title = strip(document.title)
    }
  }, [count])
}
