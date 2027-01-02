import "server-only"

import { computeSlotScore } from "@/lib/exercise/grading-engine"
import {
  getExerciseRecord,
  listExerciseCandidateAlerts,
  listExerciseCheckRuns,
  listExerciseEffects,
  listExerciseGrades,
  listExerciseInjects,
  listExerciseMembers,
  listExercisePauses,
  listExerciseRoeViolations,
  listExerciseSlots,
  listExerciseVmHistory,
  listExerciseVms,
} from "@/lib/exercise/store"
import { computeExerciseElapsedMs, injectForTeam, notificationAckLatencyMs } from "@/lib/exercise/types"

function formatDuration(ms: number | null): string {
  if (ms == null) return "—"
  const sec = Math.round(ms / 1000)
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  if (h > 0) return `${h}h ${m}m ${s}s`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

function gradeLabel(status: string | undefined): string {
  return status === "awaiting" ? "awaiting confirmation" : (status ?? "in_effect")
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export function buildExerciseReportData(exerciseId: string) {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) return null
  const slots = listExerciseSlots(exerciseId)
  const vms = listExerciseVms(exerciseId)
  const effects = listExerciseEffects(exerciseId)
  const grades = listExerciseGrades(exerciseId)
  const checkRuns = listExerciseCheckRuns(exerciseId, 250)
  const injects = listExerciseInjects(exerciseId)
  const members = listExerciseMembers(exerciseId)
  const candidateAlerts = listExerciseCandidateAlerts(exerciseId, undefined, 250)
  // Compute scoreboard from the complete ROE violation set so AAR scores match
  // live grading even when an exercise exceeds 250 ROE records; cap only the
  // displayed history slice below.
  const allRoeViolations = listExerciseRoeViolations(exerciseId, undefined, null)
  const roeViolations = allRoeViolations.slice(0, 250)
  const pauses = listExercisePauses(exerciseId)
  const clock = { pauses, now: Date.now() }
  const scoreboard = slots.map((slot) =>
    computeSlotScore(exercise, slot, effects, grades, injects, members, allRoeViolations, clock),
  )
  const elapsedMs = computeExerciseElapsedMs(exercise)

  return {
    generatedAt: new Date().toISOString(),
    exercise: {
      id: exercise.id,
      name: exercise.name,
      description: exercise.description,
      status: exercise.status,
      elapsedMs,
      elapsedFormatted: formatDuration(elapsedMs),
      startingScore: exercise.startingScore,
      checkIntervalSeconds: exercise.checkIntervalSeconds,
    },
    scoreboard,
    slots: slots.map((s) => ({
      id: s.id,
      name: s.name,
      rangeId: s.rangeId,
      status: s.status,
      vmCount: vms.filter((v) => v.slotId === s.id).length,
    })),
    effects,
    archivedEffects: listExerciseEffects(exerciseId, undefined, { includeArchived: true }).filter((fx) => fx.archivedAt),
    pauses,
    grades,
    checkRuns,
    injects,
    candidateAlerts,
    roeViolations,
  }
}

function notificationTables(data: NonNullable<ReturnType<typeof buildExerciseReportData>>) {
  const teams = new Map(data.slots.map((slot) => [slot.id, slot.name]))
  const latency = (ms: number | null) => ms != null && ms < 1000 ? `${ms} ms` : formatDuration(ms)
  return [
    {
      headers: ["Blue Team", "Delivered", "Acknowledged", "Pending", "Mean time to acknowledge (MTTA)"],
      rows: data.scoreboard.map((score) => [
        score.slotName, String(score.notificationsDelivered), String(score.notificationsAcknowledged),
        String(score.notificationsPending), latency(score.meanTimeToAckMs),
      ]),
      empty: "No slots configured.",
    },
    {
      headers: ["Team", "Audience", "Notification", "Message", "Sent at", "Acknowledged at", "Acknowledged by", "Ack latency"],
      rows: data.injects.filter((inj) => inj.status === "delivered").flatMap((inj) =>
        inj.acks && data.slots.length > 0 ? data.slots.map((slot) => ({ ...injectForTeam(inj, slot.id), slotId: slot.id })) : [inj],
      ).map((inj) => [
        inj.slotId ? teams.get(inj.slotId) ?? "—" : "Exercise-wide",
        inj.audience, inj.title, inj.body,
        inj.deliveredAt == null ? "—" : new Date(inj.deliveredAt).toISOString(),
        inj.acknowledgedAt == null ? "Pending" : new Date(inj.acknowledgedAt).toISOString(),
        inj.acknowledgedBy ?? "—", latency(notificationAckLatencyMs(inj, data.pauses)),
      ]),
      empty: "No notifications delivered.",
    },
  ]
}

export function renderExerciseReportMarkdown(exerciseId: string): string | null {
  const data = buildExerciseReportData(exerciseId)
  if (!data) return null
  const vmById = new Map(listExerciseVmHistory(exerciseId).map((v) => [v.proxmoxId, v]))
  const slotById = new Map(data.slots.map((s) => [s.id, s]))
  const gradeByEffect = new Map(data.grades.map((g) => [g.effectId, g]))

  const lines: string[] = [
    `# After-Action Report: ${data.exercise.name}`,
    "",
    `- **Generated:** ${data.generatedAt}`,
    `- **Status:** ${data.exercise.status}`,
    `- **Elapsed Exercise Clock:** ${data.exercise.elapsedFormatted}`,
    `- **Starting Score:** ${data.exercise.startingScore}`,
    "",
    "## Blue Team Scoreboard",
    "",
    "| Blue Team | Range | Score | Sent | In Effect (Auto / Manual) | Blocked | ROE Penalties | MTTR |",
    "|---|---|---:|---:|---:|---:|---:|---|",
  ]
  for (const s of data.scoreboard) {
    const inEffectCell =
      s.effectsInEffectManual > 0
        ? `${s.effectsInEffect} (${s.effectsInEffectAuto} auto / ${s.effectsInEffectManual} manual)`
        : String(s.effectsInEffect)
    lines.push(
      `| ${s.slotName} | \`${s.rangeId}\` | **${s.currentScore}** / ${s.startingScore} | ${s.effectsSent} | ${inEffectCell} | ${s.effectsBlocked} | ${s.roePointsDeducted > 0 ? `-${s.roePointsDeducted} (${s.roePenaltiesApplied})` : "0"} | ${formatDuration(s.meanTimeToRemediateMs)} |`,
    )
  }

  lines.push("", "## Red Ground Truth & Remediation", "")
  const sent = data.effects.filter((fx) => fx.status === "sent")
  if (sent.length === 0) {
    lines.push("_No approved red effects were sent during this exercise._")
  } else {
    lines.push("| Team | Effect | MITRE | Target VM | Status | Source | Sent At | Blocked At |")
    lines.push("|---|---|---|---|---|---|---|---|")
    for (const fx of sent) {
      const slot = fx.slotId ? slotById.get(fx.slotId) : undefined
      const vm = fx.targetProxmoxId ? vmById.get(fx.targetProxmoxId) : undefined
      const grade = gradeByEffect.get(fx.id)
      lines.push(
        `| ${slot?.name ?? "—"} | ${fx.label} | ${fx.mitreTechnique ?? "—"} | ${vm?.name ?? (fx.targetProxmoxId ? `VM ${fx.targetProxmoxId}` : "—")} | ${gradeLabel(grade?.status)} | ${grade?.lastCheckSource ?? "manual"} | ${fx.sentAt ? new Date(fx.sentAt).toISOString() : "—"} | ${grade?.blockedAt ? new Date(grade.blockedAt).toISOString() : "—"} |`,
      )
    }
  }

  lines.push("", "## Team Notifications & Response Times", "")
  for (const { headers, rows, empty } of notificationTables(data)) {
    if (!rows.length) {
      lines.push(`_${empty}_`, "")
      continue
    }
    lines.push(`| ${headers.join(" | ")} |`, `|${"---|".repeat(headers.length)}`)
    for (const row of rows) {
      const cells = row.map((value) => escapeHtml(value).replaceAll("|", "&#124;").replace(/\r\n?|\n/g, "<br>"))
      lines.push(`| ${cells.join(" | ")} |`)
    }
    lines.push("")
  }

  lines.push("", "## Off-Limit Actions & ROE Violations", "")
  if (data.roeViolations.length === 0) {
    lines.push("_No off-limit actions or ROE violations were recorded._")
  } else {
    lines.push("| Team | Rule / Action | Status | Penalty | Actor | Target | Playbook Branch | Reviewed By |")
    lines.push("|---|---|---|---:|---|---|---|---|")
    for (const v of data.roeViolations) {
      const slot = v.slotId ? slotById.get(v.slotId) : undefined
      lines.push(
        `| ${slot?.name ?? "Exercise-wide"} | ${escapeHtml(v.label).replaceAll("|", "&#124;")} | ${v.status} | ${v.status === "confirmed" ? `-${v.pointsPenalty}` : "0"} | ${v.actorUsername ?? "—"} | ${v.targetHost ?? "—"} | ${v.playbookBranchApplied && v.playbookBranchId ? v.playbookBranchId : "—"} | ${v.reviewedBy ?? "Pending"} |`,
      )
    }
  }

  lines.push("", "## Blue Candidate Alerts (Informational — Not Used for Red Ground Truth)", "")
  if (data.candidateAlerts.length === 0) {
    lines.push("_No candidate alerts recorded._")
  } else {
    for (const alert of data.candidateAlerts.slice(0, 50)) {
      lines.push(`- [${alert.severity.toUpperCase()}] **${alert.title}** (${alert.source}${alert.host ? ` / ${alert.host}` : ""})`)
    }
  }

  return lines.join("\n") + "\n"
}

export function renderExerciseReportHtml(exerciseId: string): string | null {
  const data = buildExerciseReportData(exerciseId)
  if (!data) return null
  const gradeByEffect = new Map(data.grades.map((g) => [g.effectId, g]))
  const slotById = new Map(data.slots.map((s) => [s.id, s]))

  const notifications = notificationTables(data).map(({ headers, rows, empty }) => {
    if (!rows.length) return `<p>${escapeHtml(empty)}</p>`
    const head = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("")
    const body = rows.map((row) =>
      `<tr>${row.map((value) => `<td>${escapeHtml(value)}</td>`).join("")}</tr>`,
    ).join("")
    return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`
  }).join("")

  const scoreRows = data.scoreboard
    .map(
      (s) =>
        `<tr><td>${escapeHtml(s.slotName)}</td><td><code>${escapeHtml(s.rangeId)}</code></td><td><strong>${s.currentScore}</strong> / ${s.startingScore}</td><td>${s.effectsSent}</td><td>${s.effectsInEffect}</td><td>${s.effectsBlocked}</td><td>${s.roePointsDeducted > 0 ? `-${s.roePointsDeducted} (${s.roePenaltiesApplied})` : "0"}</td><td>${escapeHtml(formatDuration(s.meanTimeToRemediateMs))}</td></tr>`,
    )
    .join("")

  const roeRows = data.roeViolations
    .map((v) => {
      const slot = v.slotId ? slotById.get(v.slotId) : undefined
      return `<tr><td>${escapeHtml(slot?.name ?? "Exercise-wide")}</td><td>${escapeHtml(v.label)}</td><td>${escapeHtml(v.status)}</td><td>${v.status === "confirmed" ? `-${v.pointsPenalty}` : "0"}</td><td>${escapeHtml(v.actorUsername ?? "—")}</td><td>${escapeHtml(v.targetHost ?? "—")}</td><td>${escapeHtml(v.playbookBranchApplied && v.playbookBranchId ? v.playbookBranchId : "—")}</td></tr>`
    })
    .join("")

  const effectRows = data.effects
    .filter((fx) => fx.status === "sent")
    .map((fx) => {
      const grade = gradeByEffect.get(fx.id)
      const slot = fx.slotId ? slotById.get(fx.slotId) : undefined
      return `<tr><td>${escapeHtml(slot?.name ?? "—")}</td><td>${escapeHtml(fx.label)}</td><td>${escapeHtml(fx.mitreTechnique ?? "—")}</td><td>${escapeHtml(gradeLabel(grade?.status))}</td><td>${escapeHtml(grade?.lastCheckSource ?? "manual")}</td><td>${escapeHtml(fx.sentAt ? new Date(fx.sentAt).toISOString() : "—")}</td></tr>`
    })
    .join("")

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>After-Action Report — ${escapeHtml(data.exercise.name)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; color: #18181b; }
  h1, h2 { border-bottom: 1px solid #e4e4e7; padding-bottom: 0.35rem; }
  table { width: 100%; border-collapse: collapse; margin: 1rem 0 2rem; font-size: 0.9rem; }
  th, td { border: 1px solid #e4e4e7; padding: 0.5rem 0.65rem; text-align: left; }
  th { background: #f4f4f5; }
  .notifications td { overflow-wrap: anywhere; white-space: pre-line; }
  .meta { color: #52525b; font-size: 0.9rem; }
</style>
</head>
<body>
  <h1>After-Action Report: ${escapeHtml(data.exercise.name)}</h1>
  <p class="meta">Generated ${escapeHtml(data.generatedAt)} · Status: ${escapeHtml(data.exercise.status)} · Elapsed: ${escapeHtml(data.exercise.elapsedFormatted)}</p>
  <h2>Blue Team Scoreboard</h2>
  <table>
    <thead><tr><th>Team</th><th>Range</th><th>Score</th><th>Sent</th><th>In Effect</th><th>Blocked</th><th>ROE Penalties</th><th>MTTR</th></tr></thead>
    <tbody>${scoreRows || '<tr><td colspan="8">No slots configured.</td></tr>'}</tbody>
  </table>
  <h2>Off-Limit Actions &amp; ROE Violations</h2>
  <table>
    <thead><tr><th>Team</th><th>Action</th><th>Status</th><th>Penalty</th><th>Actor</th><th>Target</th><th>Playbook Branch</th></tr></thead>
    <tbody>${roeRows || '<tr><td colspan="7">No off-limit actions or ROE violations recorded.</td></tr>'}</tbody>
  </table>
  <h2>Red Ground Truth &amp; Grading</h2>
  <table>
    <thead><tr><th>Team</th><th>Effect</th><th>MITRE</th><th>Status</th><th>Source</th><th>Sent At</th></tr></thead>
    <tbody>${effectRows || '<tr><td colspan="6">No approved effects sent.</td></tr>'}</tbody>
  </table>
  <h2>Team Notifications &amp; Response Times</h2>
  <div class="notifications">${notifications}</div>
</body>
</html>`
}
