"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import type { ExerciseCheckRun, SlotScoreSummary } from "@/lib/exercise/types"

const COLORS = ["#60a5fa", "#f59e0b", "#34d399", "#f472b6", "#a78bfa", "#f87171", "#22d3ee", "#a3e635"]
const W = 800
const H = 200
const PAD = { l: 40, r: 12, t: 10, b: 24 }

/** Keep the first of each run of identical results per effect. Input and output are newest first. */
export function checkChanges(runs: readonly ExerciseCheckRun[]): ExerciseCheckRun[] {
  const last = new Map<string, string>()
  const kept: ExerciseCheckRun[] = []
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!
    if (last.get(run.effectId) !== run.status) kept.push(run)
    last.set(run.effectId, run.status)
  }
  return kept.reverse()
}

export function ScoreChart({ teams, all }: { teams: SlotScoreSummary[]; all: SlotScoreSummary[] }) {
  const [list, setList] = useState(false)
  const events = teams.flatMap((t) => t.timeline.map((e) => ({ ...e, team: t.slotName }))).sort((a, b) => a.timestamp - b.timestamp)
  if (events.length === 0) return null
  const percent = teams[0]?.scoringModel === "objectives"
  const fmt = (n: number) => (percent ? `${n}%` : String(n))
  const color = (id: string) => COLORS[Math.max(0, all.findIndex((t) => t.slotId === id)) % COLORS.length]!
  const span = Math.max(60_000, events[events.length - 1]!.timestamp - events[0]!.timestamp)
  const from = events[0]!.timestamp - span * 0.05
  const to = events[events.length - 1]!.timestamp + span * 0.05
  const max = Math.max(1, ...teams.map((t) => t.startingScore), ...events.map((e) => e.score))
  const x = (t: number) => PAD.l + ((t - from) / (to - from)) * (W - PAD.l - PAD.r)
  const y = (s: number) => PAD.t + (1 - s / max) * (H - PAD.t - PAD.b)
  const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="text-base font-semibold">Score over time</CardTitle>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {teams.map((t) => (
            <span key={t.slotId} className="flex items-center gap-1.5">
              <span className="h-2 w-3 rounded-sm" style={{ background: color(t.slotId) }} />
              {t.slotName}
            </span>
          ))}
          <Button type="button" size="sm" variant="ghost" aria-pressed={list} onClick={() => setList(!list)}>
            {list ? "Show chart" : "Show events"}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {list ? (
          <ol className="max-h-72 space-y-1 overflow-y-auto text-xs">
            {[...events].reverse().map((e, i) => (
              <li key={i} className="flex flex-wrap gap-x-3">
                <span className="text-muted-foreground">{formatActionDateTime(e.timestamp)}</span>
                <span className="font-medium">{e.team}</span>
                <span className="flex-1">{e.event}</span>
                <span className="tabular-nums">{fmt(e.score)}</span>
              </li>
            ))}
          </ol>
        ) : (
          <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`Score over time. ${teams.map((t) => `${t.slotName} ${fmt(t.currentScore)}`).join(", ")}`}>
            {[0, 0.5, 1].map((f) => (
              <g key={f}>
                <line x1={PAD.l} x2={W - PAD.r} y1={y(max * f)} y2={y(max * f)} stroke="currentColor" strokeOpacity={0.12} />
                <text x={PAD.l - 6} y={y(max * f) + 4} textAnchor="end" fontSize={11} fill="currentColor" fillOpacity={0.6}>
                  {fmt(Math.round(max * f))}
                </text>
              </g>
            ))}
            <text x={PAD.l} y={H - 6} fontSize={11} fill="currentColor" fillOpacity={0.6}>{time(from)}</text>
            <text x={W - PAD.r} y={H - 6} textAnchor="end" fontSize={11} fill="currentColor" fillOpacity={0.6}>{time(to)}</text>
            {teams.map((t) => {
              let d = `M${x(from)},${y(t.startingScore)}`
              for (const e of t.timeline) d += ` H${x(e.timestamp)} V${y(e.score)}`
              d += ` H${x(to)}`
              return (
                <g key={t.slotId}>
                  <path d={d} fill="none" stroke={color(t.slotId)} strokeWidth={2} />
                  {t.timeline.map((e, i) => (
                    <circle key={i} cx={x(e.timestamp)} cy={y(e.score)} r={3.5} fill={color(t.slotId)}>
                      <title>{`${t.slotName}, ${formatActionDateTime(e.timestamp)}: ${e.event} (${fmt(e.score)})`}</title>
                    </circle>
                  ))}
                </g>
              )
            })}
          </svg>
        )}
      </CardContent>
    </Card>
  )
}
