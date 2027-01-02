/** One way to write exercise clock times: `T+02:15`, or `Day 2 T+02:15` when the scenario has days. */

const MAX_OFFSET = 10080

export function parseDayMinutes(raw: unknown): number | null {
  if (raw == null || raw === "") return null
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 15 || n > 1440) throw new Error("clock.day_minutes must be between 15 and 1440.")
  return n
}

/** Reads `offset_minutes`, or `day` with `at: "HH:MM"` into that day. */
export function parseClockOffset(item: Record<string, unknown>, dayMinutes: number | null, where: string): number | null {
  if (item.day != null || item.at != null) {
    if (dayMinutes == null) throw new Error(`${where}: day and at need clock.day_minutes.`)
    const day = Number(item.day ?? 1)
    if (!Number.isInteger(day) || day < 1) throw new Error(`${where}.day must be 1 or more.`)
    const at = item.at ?? 0
    const m = typeof at === "string" ? /^(\d{1,2}):([0-5]\d)$/.exec(at.trim()) : null
    const minutes = m ? Number(m[1]) * 60 + Number(m[2]) : Number(at)
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > dayMinutes) {
      throw new Error(`${where}.at must be a time within the ${dayMinutes}-minute day, such as "01:30".`)
    }
    return Math.min(MAX_OFFSET, (day - 1) * dayMinutes + Math.round(minutes))
  }
  const raw = item.offset_minutes ?? item.offsetMinutes
  if (raw == null || raw === "") return null
  const n = Number(raw)
  return Number.isFinite(n) ? Math.min(MAX_OFFSET, Math.max(0, Math.round(n))) : 0
}

const pad = (n: number) => String(n).padStart(2, "0")

export function splitClock(totalMinutes: number, dayMinutes?: number | null): { day: number | null; minutes: number } {
  const total = Math.max(0, totalMinutes)
  if (!dayMinutes) return { day: null, minutes: total }
  return { day: Math.floor(total / dayMinutes) + 1, minutes: total % dayMinutes }
}

/** `T+02:15` or `Day 2 T+02:15`. */
export function formatOffset(totalMinutes: number, dayMinutes?: number | null): string {
  const { day, minutes } = splitClock(Math.floor(totalMinutes), dayMinutes)
  const time = `T+${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
  return day ? `Day ${day} ${time}` : time
}

export function formatClock(ms: number, dayMinutes?: number | null): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${formatOffset(Math.floor(seconds / 60), dayMinutes)}:${pad(seconds % 60)}`
}

export function offsetToYaml(totalMinutes: number, dayMinutes?: number | null): Record<string, unknown> {
  const { day, minutes } = splitClock(totalMinutes, dayMinutes)
  return day ? { day, at: `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}` } : { offset_minutes: totalMinutes }
}

export function isQueuedNotificationDue(
  inj: { status: string; offsetMinutes: number | null },
  elapsedClockMs: number,
  exerciseStatus: string,
): boolean {
  if (inj.status !== "scheduled" || inj.offsetMinutes == null) return false
  if (exerciseStatus === "draft") return false
  return elapsedClockMs / 60_000 >= inj.offsetMinutes
}
