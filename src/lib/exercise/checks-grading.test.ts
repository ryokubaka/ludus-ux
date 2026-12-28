import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { buildGuestAgentCheckCommand, interpretGuestCheckResult } from "@/lib/exercise/checks"
import { computeExerciseScoreboard, runExerciseCheckSweep } from "@/lib/exercise/grading-engine"
import { renderExerciseReportHtml, renderExerciseReportMarkdown } from "@/lib/exercise/report"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseRecord,
  createExerciseSlot,
  insertExerciseCandidateAlert,
  listExerciseCheckRuns,
  listExerciseGrades,
  listExerciseSlots,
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

describe("Out-of-band QEMU guest-agent checks and scoring", () => {
  it("builds safe encoded PowerShell / sh / Modbus check commands and rejects unsafe inputs", () => {
    const winUser = buildGuestAgentCheckCommand({
      kind: "windows_local_user_exists",
      os: "windows",
      username: "svc_diag",
    })
    expect(winUser.argv[0]).toBe("powershell.exe")
    expect(winUser.argv[3]).toBe("-EncodedCommand")
    expect(winUser.inEffectExitCode).toBe(0)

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
      name: "CPT Assessment",
      rangeId: "CPT1",
      initialSlotName: "Blue Team 1",
      startingScore: 100,
      createdBy: "admin",
    })
    const slot1 = listExerciseSlots(ex.id)[0]!
    const slot2 = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "CPT2" })

    upsertExerciseVm({ exerciseId: ex.id, slotId: slot1.id, proxmoxId: 301, name: "CPT1-dc01", cell: "blue", os: "windows" })
    upsertExerciseVm({ exerciseId: ex.id, slotId: slot2.id, proxmoxId: 401, name: "CPT2-dc01", cell: "blue", os: "windows" })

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

    const sweep = await runExerciseCheckSweep(ex.id, {
      source: "auto",
      triggeredBy: "white1",
      execOverride: mockExec as never,
    })

    expect(sweep.checked).toBe(2)
    expect(sweep.blocked).toBe(1)
    expect(sweep.inEffect).toBe(1)
    expect(listExerciseCheckRuns(ex.id)).toHaveLength(2)

    const grades = listExerciseGrades(ex.id)
    expect(grades.find((g) => g.effectId === fx1.id)?.status).toBe("blocked")
    expect(grades.find((g) => g.effectId === fx1.id)?.lastCheckSource).toBe("auto")
    expect(grades.find((g) => g.effectId === fx2.id)?.status).toBe("in_effect")

    const board = computeExerciseScoreboard(ex.id)
    const team1 = board.find((b) => b.slotId === slot1.id)!
    const team2 = board.find((b) => b.slotId === slot2.id)!
    expect(team1.currentScore).toBe(95) // 100 - 15 + 10
    expect(team2.currentScore).toBe(85) // 100 - 15

    const md = renderExerciseReportMarkdown(ex.id)!
    expect(md).toContain("After-Action Report: CPT Assessment")
    expect(md).toContain("Blue Team 1")
    expect(md).toContain("Blue Team 2")
    expect(md).toContain("Informational — Not Used for Red Ground Truth")

    const html = renderExerciseReportHtml(ex.id)!
    expect(html).toContain("<!doctype html>")
    expect(html).toContain("CPT Assessment")
  })
})
