"use client"

import { useEffect, useState, type ReactNode } from "react"
import { Input } from "@/components/ui/input"
import { formatClock, splitClock } from "@/lib/exercise/clock-format"

export interface ClockAnchor {
  serverMs: number
  /** `performance.now()` when the server time arrived. */
  at: number
  running: boolean
}

export const clockNow = (a: ClockAnchor) => (a.running ? a.serverMs + (performance.now() - a.at) : a.serverMs)

/** The exercise clock, counted from the server's time. Only the caller re-renders as it ticks. */
export function useClockMs(anchor: ClockAnchor, stepMs = 500): number {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!anchor.running) return
    const timer = setInterval(() => tick((n) => n + 1), stepMs)
    return () => clearInterval(timer)
  }, [anchor, stepMs])
  return clockNow(anchor)
}

export function ExerciseClock({ anchor, dayMinutes }: { anchor: ClockAnchor; dayMinutes?: number | null }) {
  return (
    <span className="font-mono text-sm" title="Exercise clock">
      {formatClock(useClockMs(anchor), dayMinutes)}
    </span>
  )
}

/** Hands the clock to a panel without re-rendering the page around it. */
export function WithClock({ anchor, stepMs = 5_000, children }: { anchor: ClockAnchor; stepMs?: number; children: (ms: number) => ReactNode }) {
  return <>{children(useClockMs(anchor, stepMs))}</>
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`

/** Enter a clock time as hours and minutes, with a day when the scenario has days. */
export function ClockInput({
  id,
  minutes,
  dayMinutes,
  onChange,
  label = "Clock time",
}: {
  id?: string
  minutes: number
  dayMinutes?: number | null
  onChange: (minutes: number) => void
  label?: string
}) {
  const { day, minutes: inDay } = splitClock(minutes, dayMinutes)
  const [text, setText] = useState(hhmm(inDay))
  const base = day && dayMinutes ? (day - 1) * dayMinutes : 0
  const parse = (value: string) => {
    const m = /^(\d{1,3}):([0-5]\d)$/.exec(value.trim())
    if (m) return Number(m[1]) * 60 + Number(m[2])
    return /^\d{1,5}$/.test(value.trim()) ? Number(value) : null
  }
  const parsed = parse(text)
  const invalid = parsed == null || (dayMinutes != null && parsed >= dayMinutes)
  useEffect(() => {
    setText((cur) => (parse(cur) === inDay ? cur : hhmm(inDay)))
  }, [inDay])
  return (
    <div className="flex items-center gap-1.5 text-sm">
      {day != null && dayMinutes && (
        <>
          <span className="text-muted-foreground">Day</span>
          <Input
            type="number"
            min={1}
            max={Math.ceil(10080 / dayMinutes)}
            aria-label={`${label}, day`}
            className="h-8 w-16"
            value={day}
            onChange={(e) => {
              const next = Math.max(1, Math.round(Number(e.target.value) || 1))
              onChange(Math.min(10080, (next - 1) * dayMinutes + inDay))
            }}
          />
        </>
      )}
      <span className="font-mono text-muted-foreground">T+</span>
      <Input
        id={id}
        aria-label={label}
        aria-invalid={invalid}
        placeholder="hh:mm"
        className="h-8 w-20 font-mono aria-[invalid=true]:border-destructive"
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          const next = parse(e.target.value)
          if (next != null && (dayMinutes == null || next < dayMinutes)) onChange(Math.min(10080, base + next))
        }}
        onBlur={() => setText(hhmm(inDay))}
      />
    </div>
  )
}
