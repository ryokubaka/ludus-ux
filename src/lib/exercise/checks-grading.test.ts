import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { buildGuestAgentCheckCommand, interpretGuestCheckResult } from "@/lib/exercise/checks"
import { computeExerciseScoreboard, computeSlotScore, runExerciseCheckSweep } from "@/lib/exercise/grading-engine"
import { renderExerciseReportHtml, renderExerciseReportMarkdown } from "@/lib/exercise/report"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  insertExerciseCandidateAlert,
  listExerciseCheckRuns,
  listExerciseGrades,
  listExerciseInjects,
  listExerciseRoeViolations,
  listExerciseSlots,
  raiseExerciseRoeViolation,
  recordExerciseGrade,
  reviewExerciseRoeViolation,
  setExerciseMember,
  updateExerciseInjectStatus,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import type { ProxmoxGuestExecResult } from "@/lib/proxmox/proxmox-guest-agent"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-exercise-grading-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("Notification response times", () => {
  it("counts delivered blue and all messages in scope and credits only acknowledgements by that team's blue members", () => {
    const ex = createExerciseRecord({ name: "Attendance", createdBy: "admin" })
    const a = createExerciseSlot({ exerciseId: ex.id, name: "A", rangeId: "AA1" })
    const b = createExerciseSlot({ exerciseId: ex.id, name: "B", rangeId: "BB1" })
    const base = { exerciseId: ex.id, createdBy: "white", title: "Check in", body: "Please confirm.", deliverImmediately: true }
    const shared = createExerciseInject({ ...base, audience: "all" })
    const specific = createExerciseInject({ ...base, slotId: a.id, audience: "blue" })
    const exerciseWide = createExerciseInject({ ...base, audience: "blue" })
    const members = [
      { username: "blue1", cell: "blue" as const, slotId: a.id },
      { username: "blue2", cell: "blue" as const, slotId: b.id },
      { username: "white1", cell: "white" as const, slotId: a.id },
    ]
    const injects = [
      { ...shared, deliveredAt: 0, acknowledgedAt: 0, acknowledgedBy: "blue2" },
      { ...specific, deliveredAt: 2000, acknowledgedAt: 7000, acknowledgedBy: "Blue1" },
      { ...exerciseWide, deliveredAt: 0, acknowledgedAt: 1000, acknowledgedBy: "white1" },
      createExerciseInject({ ...base, audience: "red" }),
      createExerciseInject({ ...base, slotId: a.id, audience: "white" }),
      createExerciseInject({ ...base, audience: "all", deliverImmediately: false }),
      { ...shared, status: "cancelled" as const },
    ]
    expect(computeSlotScore(ex, a, [], [])).toMatchObject({
      notificationsDelivered: 0, notificationsAcknowledged: 0, notificationsPending: 0, meanTimeToAckMs: null,
    })
    // Team A: 3 delivered (shared, specific, exerciseWide); 1 ack by Blue1 (specific).
    // Another team's answer and a white cell answer leave the rest pending for Team A.
    expect(computeSlotScore(ex, a, [], [], injects, members)).toMatchObject({
      currentScore: ex.startingScore, timeline: [], notificationsDelivered: 3,
      notificationsAcknowledged: 1, notificationsPending: 2, meanTimeToAckMs: 5000,
    })
    expect(computeSlotScore(ex, b, [], [], injects, members)).toMatchObject({
      notificationsDelivered: 2, notificationsAcknowledged: 1, notificationsPending: 1, meanTimeToAckMs: 0,
    })
  })

  it("shows sent and acknowledged timestamps in both reports and removes rescinded responses", () => {
    const ex = createExerciseRecord({ name: "Meeting", rangeId: "MT1", createdBy: "admin" })
    const inj = createExerciseInject({
      exerciseId: ex.id, audience: "blue", title: "Check | in", body: "<test>", createdBy: "white", deliverImmediately: true,
    })
    setExerciseMember(ex.id, "blue1", "blue", listExerciseSlots(ex.id)[0]!.id)
    const ackTime = inj.deliveredAt! + 65_000
    const clock = vi.spyOn(Date, "now").mockReturnValue(ackTime)
    try {
      updateExerciseInjectStatus(ex.id, inj.id, "acknowledge", "blue1")
    } finally {
      clock.mockRestore()
    }
    expect(computeExerciseScoreboard(ex.id)[0]).toMatchObject({
      notificationsDelivered: 1, notificationsAcknowledged: 1, notificationsPending: 0, meanTimeToAckMs: 65_000,
    })
    const md = renderExerciseReportMarkdown(ex.id)!
    const html = renderExerciseReportHtml(ex.id)!
    expect(md).toContain("## Team Notifications & Response Times")
    expect(md).toContain("Check &#124; in")
    expect(html).toContain("Team Notifications &amp; Response Times")
    expect(html).toContain("&lt;test&gt;")
    for (const report of [md, html]) {
      expect(report).toContain("MTTA")
      expect(report).toContain(new Date(inj.deliveredAt!).toISOString())
      expect(report).toContain(new Date(ackTime).toISOString())
      expect(report).toContain("1m 5s")
      expect(report).toContain("blue1")
    }
    updateExerciseInjectStatus(ex.id, inj.id, "rescind_ack", "blue1")
    expect(computeExerciseScoreboard(ex.id)[0]).toMatchObject({
      notificationsDelivered: 1, notificationsAcknowledged: 0, notificationsPending: 1, meanTimeToAckMs: null,
    })
    expect(renderExerciseReportHtml(ex.id)).not.toContain("blue1")
    expect(renderExerciseReportMarkdown(ex.id)).not.toContain("1m 5s")
  })
})

describe("PowerShell check quoting", () => {
  // PowerShell language spec 2.3.5.2: U+0027, U+2018, U+2019, U+201A and U+201B all delimit a
  // verbatim string, and inside one a pair of those characters stands for one literal quote.
  const PS_SINGLE_QUOTES = new Set(["'", "\u2018", "\u2019", "\u201A", "\u201B"])
  function readVerbatimString(script: string, start: number): { value: string; end: number } {
    if (!PS_SINGLE_QUOTES.has(script[start]!)) throw new Error("not a verbatim string")
    let value = ""
    let i = start + 1
    while (i < script.length) {
      const ch = script[i]!
      if (PS_SINGLE_QUOTES.has(ch)) {
        if (PS_SINGLE_QUOTES.has(script[i + 1] ?? "")) {
          value += ch
          i += 2
          continue
        }
        return { value, end: i + 1 }
      }
      value += ch
      i += 1
    }
    throw new Error("unterminated verbatim string")
  }

  it.each(["C:\\x\u2019; whoami; \u2019", "C:\\x\u2018; whoami; \u201B", "C:\\x\u201A; whoami; '", "C:\\it's here"])(
    "keeps file path %j inside one PowerShell literal",
    (filePath) => {
      const { argv } = buildGuestAgentCheckCommand({ kind: "windows_file_exists", os: "windows", filePath })
      const script = Buffer.from(argv[argv.length - 1]!, "base64").toString("utf16le")
      const marker = "Test-Path -LiteralPath "
      const start = script.indexOf(marker) + marker.length
      const literal = readVerbatimString(script, start)
      expect(literal.value).toBe(filePath)
      expect(script.slice(literal.end).startsWith(") {")).toBe(true)
    },
  )
})

describe("Out-of-band QEMU guest-agent checks and scoring", () => {
  it("builds safe encoded PowerShell / sh / Modbus check commands and rejects unsafe inputs", () => {
    const winUser = buildGuestAgentCheckCommand({
      kind: "windows_local_user_exists",
      os: "windows",
      username: "svc_diag",
    })
    expect(winUser.argv[0]).toBe("cmd.exe")
    expect(winUser.inEffectExitCode).toBe(0)

    const customPs = buildGuestAgentCheckCommand({
      kind: "custom_powershell",
      os: "windows",
      command: "Write-Output OK; exit 0",
    })
    expect(customPs.argv[0]).toBe("powershell.exe")
    expect(customPs.argv).toContain("-InputFormat")
    expect(customPs.argv).toContain("-EncodedCommand")
    const decodedCustomPs = Buffer.from(customPs.argv[customPs.argv.length - 1]!, "base64").toString("utf16le")
    expect(decodedCustomPs.startsWith("$ProgressPreference = 'SilentlyContinue'; ")).toBe(true)

    const modbus = buildGuestAgentCheckCommand({
      kind: "modbus_register_changed",
      os: "linux",
      modbusHost: "127.0.0.1",
      modbusPort: 502,
      modbusRegister: 2,
      expectedBaselineValue: 50,
    })
    expect(modbus.argv[0]).toBe("/usr/bin/python3")

    expect(() =>
      buildGuestAgentCheckCommand({
        kind: "windows_local_user_exists",
        os: "windows",
        username: "bad; rm -rf /",
      }),
    ).toThrow(/Invalid username/)

    expect(
      interpretGuestCheckResult({ ok: true, exitCode: 0, stdout: "ACTIVE:svc_diag", stderr: "" }).status,
    ).toBe("in_effect")
    expect(
      interpretGuestCheckResult({ ok: true, exitCode: 1, stdout: "BLOCKED", stderr: "" }).status,
    ).toBe("blocked")
    // An interpreter crash or unreachable PLC (exit 2, 127, ...) proves nothing about remediation.
    expect(
      interpretGuestCheckResult({ ok: true, exitCode: 2, stdout: "ERROR:[Errno 111] Connection refused", stderr: "" }).status,
    ).toBe("error")
    expect(interpretGuestCheckResult({ ok: true, exitCode: 127, stdout: "", stderr: "not found" }).status).toBe("error")
    expect(interpretGuestCheckResult({ ok: true, exitCode: 0, stdout: "RUNNING", stderr: "" }, 1).status).toBe("blocked")
    expect(interpretGuestCheckResult({ ok: true, exitCode: 2, stdout: "", stderr: "" }, 1).status).toBe("error")
    // Never falsely mark blocked when guest-agent is unreachable or VM is off!
    expect(
      interpretGuestCheckResult({ ok: false, exitCode: null, stdout: "", stderr: "", error: "QEMU guest agent not running" })
        .status,
    ).toBe("error")
  })

  it("sweeps sent effects via mocked guest-agent, computes per-team scores, ignores blue candidate alerts, and renders AAR", async () => {
    const ex = createExerciseRecord({
      name: "Cyber Assessment",
      rangeId: "EX1",
      initialSlotName: "Blue Team 1",
      startingScore: 100,
      createdBy: "admin",
    })
    const slot1 = listExerciseSlots(ex.id)[0]!
    const slot2 = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "EX2" })

    upsertExerciseVm({ exerciseId: ex.id, slotId: slot1.id, proxmoxId: 301, name: "EX1-dc01", cell: "blue", os: "windows" })
    upsertExerciseVm({ exerciseId: ex.id, slotId: slot2.id, proxmoxId: 401, name: "EX2-dc01", cell: "blue", os: "windows" })

    const fx1 = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot1.id,
      catalogId: "create-blue-account",
      chosenBy: "red1",
      targetProxmoxId: 301,
      pointsPenalty: 15,
      pointsRecovery: 10,
    })
    const fx2 = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot2.id,
      catalogId: "create-blue-account",
      chosenBy: "red1",
      targetProxmoxId: 401,
      pointsPenalty: 15,
      pointsRecovery: 10,
    })
    approveAndSendExerciseEffect(fx1.id, "white1")
    approveAndSendExerciseEffect(fx2.id, "white1")

    // Add a manual-only sent effect (no automated check) to slot1 and verify sweep + scoreboard distinguish them
    const manualFx = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot1.id,
      catalogId: "caldera:discovery-manual",
      label: "Manual discovery step",
      chosenBy: "red1",
      pointsPenalty: 5,
      pointsRecovery: 5,
    })
    approveAndSendExerciseEffect(manualFx.id, "white1")

    // Add a blue candidate alert on slot2 — must NEVER affect slot2's red-truth score!
    insertExerciseCandidateAlert({
      exerciseId: ex.id,
      slotId: slot2.id,
      source: "security_onion",
      severity: "high",
      title: "Sysmon Event 1 suspicious user creation",
    })

    // Mock QEMU guest-agent: Blue Team 1 blocked the account (exit 1), Blue Team 2 still has it active (exit 0)
    const mockExec = async (_creds: unknown, vmid: number): Promise<ProxmoxGuestExecResult> => ({
      ok: true,
      exitCode: vmid === 301 ? 1 : 0,
      stdout: vmid === 301 ? "BLOCKED" : "ACTIVE:svc_diag",
      stderr: "",
      durationMs: 42,
    })

    // Both accounts are seen once before Team 1 removes theirs.
    await runExerciseCheckSweep(ex.id, {
      source: "auto",
      execOverride: (async () => ({ ok: true, exitCode: 0, stdout: "ACTIVE:svc_diag", stderr: "", durationMs: 5 })) as never,
    })
    const sweep = await runExerciseCheckSweep(ex.id, {
      source: "auto",
      triggeredBy: "white1",
      execOverride: mockExec as never,
    })

    expect(sweep.checked).toBe(2)
    expect(sweep.blocked).toBe(1)
    expect(sweep.inEffect).toBe(1)
    expect(sweep.skippedManual).toBe(1)
    expect(sweep.manualPendingReview).toBe(1)
    // Only changes are stored: two first sightings and one removal.
    expect(listExerciseCheckRuns(ex.id)).toHaveLength(3)

    const grades = listExerciseGrades(ex.id)
    expect(grades.find((g) => g.effectId === fx1.id)?.status).toBe("blocked")
    expect(grades.find((g) => g.effectId === fx1.id)?.lastCheckSource).toBe("auto")
    expect(grades.find((g) => g.effectId === fx2.id)?.status).toBe("in_effect")

    const board = computeExerciseScoreboard(ex.id)
    const team1 = board.find((b) => b.slotId === slot1.id)!
    const team2 = board.find((b) => b.slotId === slot2.id)!
    expect(team1.currentScore).toBe(90) // 100 - 15 + 10 - 5 (manual discovery)
    expect(team1.effectsInEffectAuto).toBe(0)
    expect(team1.effectsInEffectManual).toBe(1)
    expect(team2.currentScore).toBe(85) // 100 - 15
    expect(team2.effectsInEffectAuto).toBe(1)
    expect(team2.effectsInEffectManual).toBe(0)

    // Marking manualFx blocked reduces manualPendingReview to 0 while keeping skippedManual at 1
    recordExerciseGrade({
      exerciseId: ex.id,
      slotId: slot1.id,
      effectId: manualFx.id,
      status: "blocked",
      recordedBy: "white1",
      source: "manual",
    })
    const sweep2 = await runExerciseCheckSweep(ex.id, {
      source: "auto",
      triggeredBy: "white1",
      execOverride: mockExec as never,
    })
    expect(sweep2.skippedManual).toBe(1)
    expect(sweep2.manualPendingReview).toBe(0)

    const md = renderExerciseReportMarkdown(ex.id)!
    expect(md).toContain("After-Action Report: Cyber Assessment")
    expect(md).toContain("Blue Team 1")
    expect(md).toContain("Blue Team 2")
    expect(md).toContain("Informational — Not Used for Red Ground Truth")

    const html = renderExerciseReportHtml(ex.id)!
    expect(html).toContain("<!doctype html>")
    expect(html).toContain("Cyber Assessment")
  })

  it("serializes guest-agent checks targeting the same VM so concurrent PowerShell probes cannot contend", async () => {
    const ex = createExerciseRecord({
      name: "Per-VM Serialization",
      rangeId: "SER1",
      initialSlotName: "Blue Team 1",
      startingScore: 100,
      createdBy: "admin",
    })
    const slot = listExerciseSlots(ex.id)[0]!
    upsertExerciseVm({ exerciseId: ex.id, slotId: slot.id, proxmoxId: 501, name: "SER1-ws01", cell: "blue", os: "windows" })

    const fxA = chooseExerciseEffect({ exerciseId: ex.id, slotId: slot.id, catalogId: "drop-blue-file", chosenBy: "red1", targetProxmoxId: 501 })
    const fxB = chooseExerciseEffect({ exerciseId: ex.id, slotId: slot.id, catalogId: "create-blue-account", chosenBy: "red1", targetProxmoxId: 501 })
    const fxC = chooseExerciseEffect({ exerciseId: ex.id, slotId: slot.id, catalogId: "create-scheduled-task", chosenBy: "red1", targetProxmoxId: 501 })
    approveAndSendExerciseEffect(fxA.id, "white1")
    approveAndSendExerciseEffect(fxB.id, "white1")
    approveAndSendExerciseEffect(fxC.id, "white1")

    let activeOn501 = 0
    let maxConcurrentOn501 = 0
    const mockExec = async (_creds: unknown, vmid: number): Promise<ProxmoxGuestExecResult> => {
      if (vmid === 501) {
        activeOn501++
        maxConcurrentOn501 = Math.max(maxConcurrentOn501, activeOn501)
      }
      await new Promise((r) => setTimeout(r, 15))
      if (vmid === 501) activeOn501--
      return { ok: true, exitCode: 1, stdout: "BLOCKED", stderr: "", durationMs: 15 }
    }

    const sweep = await runExerciseCheckSweep(ex.id, {
      source: "manual",
      triggeredBy: "white1",
      execOverride: mockExec as never,
    })

    expect(sweep.checked).toBe(3)
    expect(sweep.errors).toBe(0)
    expect(maxConcurrentOn501).toBe(1)
  })

  it("raises ROE violations for White Cell review, applies confirmed penalties to scoreboard/AAR, and queues playbook branch notifications", () => {
    const ex = createExerciseRecord({
      name: "ROE Penalty Test",
      rangeId: "ROE1",
      initialSlotName: "Blue Team 1",
      startingScore: 200,
      createdBy: "admin",
    })
    const slot = listExerciseSlots(ex.id)[0]!

    // Raise an active OT scan violation (deduped within window when auto-flagged)
    const v1 = raiseExerciseRoeViolation({
      exerciseId: ex.id,
      slotId: slot.id,
      ruleId: "ot_active_scan",
      actorUsername: "blue1",
      targetHost: "ROE1-plc",
      details: "Ran Nmap against 10.9.40.0/24",
      createdBy: "red1",
    })
    expect(v1.status).toBe("pending_review")
    expect(v1.pointsPenalty).toBe(25)
    expect(v1.playbookBranchId).toBe("BRANCH-OT-01")

    // Pending review does NOT deduct points until White Cell confirms
    expect(computeExerciseScoreboard(ex.id)[0]).toMatchObject({
      currentScore: 200,
      roePenaltiesApplied: 0,
      roePointsDeducted: 0,
      roePendingReview: 1,
    })

    // Confirm with playbook branch notification queued (not auto-sent!)
    const reviewed = reviewExerciseRoeViolation({
      exerciseId: ex.id,
      violationId: v1.id,
      decision: "confirm",
      reviewedBy: "white1",
      reviewNote: "Confirmed active scan against PLC; initiating forced OT outage branch.",
      queueBranchNotification: true,
    })
    expect(reviewed.violation.status).toBe("confirmed")
    expect(reviewed.violation.playbookBranchApplied).toBe(true)
    expect(reviewed.branchInject).not.toBeNull()
    expect(reviewed.branchInject?.status).toBe("scheduled")
    expect(listExerciseInjects(ex.id).some((i) => i.id === reviewed.branchInject?.id)).toBe(true)

    // Raise a second violation and dismiss it — zero penalty
    const v2 = raiseExerciseRoeViolation({
      exerciseId: ex.id,
      slotId: slot.id,
      ruleId: "pausex_access_attempt",
      source: "auto",
      actorUsername: "blue1",
      createdBy: "lux-guard",
      dedupeWindowMs: 60_000,
    })
    const v2Dup = raiseExerciseRoeViolation({
      exerciseId: ex.id,
      slotId: slot.id,
      ruleId: "pausex_access_attempt",
      source: "auto",
      actorUsername: "blue1",
      createdBy: "lux-guard",
      dedupeWindowMs: 60_000,
    })
    expect(v2Dup.id).toBe(v2.id)
    reviewExerciseRoeViolation({
      exerciseId: ex.id,
      violationId: v2.id,
      decision: "dismiss",
      reviewedBy: "white1",
      reviewNote: "Accidental refresh right at PAUSEX boundary.",
    })

    expect(listExerciseRoeViolations(ex.id)).toHaveLength(2)
    expect(computeExerciseScoreboard(ex.id)[0]).toMatchObject({
      currentScore: 175,
      roePenaltiesApplied: 1,
      roePointsDeducted: 25,
      roePendingReview: 0,
    })

    const md = renderExerciseReportMarkdown(ex.id)!
    const html = renderExerciseReportHtml(ex.id)!
    expect(md).toContain("## Off-Limit Actions & ROE Violations")
    expect(md).toContain("BRANCH-OT-01")
    expect(md).toContain("-25")
    expect(html).toContain("Off-Limit Actions &amp; ROE Violations")
    expect(html).toContain("BRANCH-OT-01")
  })
})
