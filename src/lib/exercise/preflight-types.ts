export type PreflightLevel = "pass" | "warn" | "fail"

export interface PreflightItem {
  /** Null for the whole exercise. */
  slotId: string | null
  area: "Staffing" | "Range" | "Isolation" | "Snapshot" | "Caldera" | "Guest agents" | "Checks" | "Telemetry"
  level: PreflightLevel
  message: string
}

export interface PreflightResult {
  checkedAt: number
  items: PreflightItem[]
  failures: number
  warnings: number
}
