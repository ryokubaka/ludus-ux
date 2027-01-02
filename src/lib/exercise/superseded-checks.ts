import type { ExerciseCheckSpec, ExerciseEffect, ExerciseGrade } from "@/lib/exercise/types"

type Checked = Pick<ExerciseEffect, "id" | "slotId" | "targetProxmoxId" | "checkSpec" | "sentAt" | "chosenAt">

/** What a check watches, so two effects on the same thing compare equal. */
export function checkSubject(spec: ExerciseCheckSpec, targetProxmoxId: number | null): string {
  if (spec.kind === "modbus_register_changed") {
    const host = (spec.modbusHost || "127.0.0.1").toLowerCase()
    const where = host === "127.0.0.1" || host === "localhost" ? `vm${targetProxmoxId}` : host
    return `modbus|${where}|${spec.modbusPort ?? 502}|${spec.modbusRegister ?? 2}`
  }
  const what = spec.filePath ?? spec.taskName ?? spec.serviceName ?? spec.username ?? spec.command ?? ""
  return `${spec.kind}|${targetProxmoxId}|${spec.os === "windows" ? what.toLowerCase() : what}`
}

/**
 * Effects that a later effect on the same team and subject has taken over. A recovered or unseen
 * effect keeps its result, so a second change to one register does not reopen the first. An effect
 * still in force stays checked and recovers together with the later one.
 */
export function supersededEffectIds(effects: readonly Checked[], grades: ReadonlyMap<string, Pick<ExerciseGrade, "status">>): Set<string> {
  const latest = new Map<string, number>()
  const rows = effects.flatMap((fx) =>
    fx.checkSpec && fx.targetProxmoxId != null
      ? [{ fx, key: `${fx.slotId}|${checkSubject(fx.checkSpec, fx.targetProxmoxId)}`, at: fx.sentAt ?? fx.chosenAt }]
      : [],
  )
  for (const r of rows) latest.set(r.key, Math.max(latest.get(r.key) ?? 0, r.at))
  const out = new Set<string>()
  for (const r of rows) {
    const status = grades.get(r.fx.id)?.status
    if (r.at < latest.get(r.key)! && (status === "blocked" || status === "awaiting")) out.add(r.fx.id)
  }
  return out
}
