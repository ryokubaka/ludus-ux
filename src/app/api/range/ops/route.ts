/**
 * /api/range/ops — testing mode start/stop tracking.
 *
 * Completion order:
 * 1. PocketBase testingEnabled already matches expected
 * 2. Op-scoped ansible log proves success (primary when PB lags)
 * 3. Ludus GET /range agrees with expected → best-effort PB patch
 *
 * We do NOT fail ops on rangeState ERROR/ABORTED — testing ansible runs outside deploy state.
 * We do NOT reconcile PocketBase on passive status reads (see pb-status route).
 *
 * testing_start: before Ludus, enroll UEFI 2023 certs on EFI disks missing ms-cert=2023k
 * so testing snapshots can be rolled back later (see badsectorlabs/ludus-source-bsl#3).
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { resolveSession } from "@/lib/session/session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { fetchPbRangeStatus } from "@/lib/core/pocketbase-client"
import {
  createRangeOp,
  getActiveRangeOp,
  markRangeOpRunning,
  completeRangeOp,
  pruneOldRangeOps,
  type RangeOp,
  type RangeOpType,
} from "@/lib/range/range-op-store"
import { recordLuxTestingOpTerminal } from "@/lib/range/range-testing-audit"
import { logInfo, logWarn } from "@/lib/logs/log-safe"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import {
  TESTING_OP_MIN_AGE_MS,
  clearTestingOpLogMarker,
  delayMs,
  ludusApiTestingEnabled,
  noteTestingOpLogMarker,
  readTestingOpLogSlice,
  syncPbTestingEnabledWithRetries,
  testingOpLogSliceProvesComplete,
} from "@/lib/testing/testing-mode-pb-reconcile"
import { readLudusRangeLogsForReconcile } from "@/lib/goad/goad-ludus-reconcile"
import { runTestingStartEfiEnrollPreflight } from "@/lib/proxmox/proxmox-testing-stop-preflight"
import { hotcloneRangeGuard } from "@/lib/hotclone/guard"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

async function getEffective(
  request: NextRequest,
  session: {
    apiKey: string
    username: string
    isAdmin: boolean
    impersonationApiKey?: string
    impersonationUserId?: string
    impersonationLudusUserId?: string
    impersonationSshLogin?: string
  },
) {
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  return {
    effectiveApiKey: imp.apiKey || session.apiKey,
    effectiveUsername:
      imp.apiKey
        ? (imp.sshLogin || imp.ludusPrincipal || session.username).trim()
        : session.username,
    ludusUserOverride: imp.apiKey ? imp.ludusPrincipal ?? undefined : undefined,
  }
}

const TESTING_OP_MAX_AGE_MS = 20 * 60_000
const TESTING_STOP_AUTO_RETRY_MS = 4 * 60_000
const testingStopRetriedOpIds = new Set<string>()

function forgetTestingStopRetry(opId: string) {
  testingStopRetriedOpIds.delete(opId)
  clearTestingOpLogMarker(opId)
}

type OpCtx = { effectiveApiKey: string; ludusUserOverride?: string }

async function completeTestingOpSuccess(
  op: RangeOp,
  ctx: OpCtx,
  pbPatchReason: string,
): Promise<void> {
  const expectedBool = op.expectedTestingEnabled === 1
  await syncPbTestingEnabledWithRetries(op.rangeId, expectedBool, pbPatchReason)
  forgetTestingStopRetry(op.id)
  completeRangeOp(op.id, true)
  recordLuxTestingOpTerminal(op, true, {
    apiKey: ctx.effectiveApiKey,
    userOverride: ctx.ludusUserOverride,
  })
}

async function ansibleProvesOpComplete(
  op: RangeOp,
  ctx: OpCtx,
  opts?: { skipMinAge?: boolean },
): Promise<boolean> {
  if (!opts?.skipMinAge && Date.now() - op.startedAt < TESTING_OP_MIN_AGE_MS) {
    return false
  }
  const slice = await readTestingOpLogSlice(op.id, op.rangeId, ctx.effectiveApiKey)
  return testingOpLogSliceProvesComplete(op.opType, slice)
}

async function checkCompletion(
  op: RangeOp,
  ctx: OpCtx,
  rangeId: string,
  opts?: { skipMinAge?: boolean },
): Promise<RangeOp> {
  if (op.status === "completed" || op.status === "error") return op

  const expectedBool = op.expectedTestingEnabled === 1

  if (op.status === "pending") {
    markRangeOpRunning(op.id)
    return { ...op, status: "running" }
  }

  if (op.status === "running" && Date.now() - op.startedAt > TESTING_OP_MAX_AGE_MS) {
    if (await ansibleProvesOpComplete(op, ctx, { skipMinAge: true })) {
      await completeTestingOpSuccess(op, ctx, `op ${op.opType} timeout (ansible complete)`)
      return { ...op, status: "completed" }
    }
    forgetTestingStopRetry(op.id)
    completeRangeOp(op.id, false)
    recordLuxTestingOpTerminal(op, false, {
      apiKey: ctx.effectiveApiKey,
      userOverride: ctx.ludusUserOverride,
    })
    return { ...op, status: "error" }
  }

  try {
    const pbStatus = await fetchPbRangeStatus(rangeId)
    const testingEnabled = pbStatus?.testingEnabled

    if (testingEnabled === expectedBool) {
      forgetTestingStopRetry(op.id)
      completeRangeOp(op.id, true)
      recordLuxTestingOpTerminal(op, true, {
        apiKey: ctx.effectiveApiKey,
        userOverride: ctx.ludusUserOverride,
      })
      return { ...op, status: "completed" }
    }

    if (await ansibleProvesOpComplete(op, ctx, opts)) {
      await completeTestingOpSuccess(op, ctx, `op ${op.opType} (ansible since op start)`)
      return { ...op, status: "completed" }
    }

    const ludusFlag = await ludusApiTestingEnabled(
      rangeId,
      ctx.effectiveApiKey,
      ctx.ludusUserOverride,
    )
    if (ludusFlag === expectedBool) {
      await completeTestingOpSuccess(op, ctx, `op ${op.opType} (Ludus API matched)`)
      return { ...op, status: "completed" }
    }

    if (
      op.opType === "testing_stop" &&
      op.status === "running" &&
      testingEnabled === true &&
      Date.now() - op.startedAt >= TESTING_STOP_AUTO_RETRY_MS &&
      Date.now() - op.startedAt < TESTING_OP_MAX_AGE_MS &&
      !testingStopRetriedOpIds.has(op.id)
    ) {
      testingStopRetriedOpIds.add(op.id)
      void ludusRequest(`/testing/stop?rangeID=${encodeURIComponent(rangeId)}`, {
        method: "PUT",
        apiKey: ctx.effectiveApiKey,
        userOverride: ctx.ludusUserOverride,
        timeout: 5 * 60_000,
      }).catch(() => {})
    }
  } catch {
    // Non-fatal — poller retries
  }

  return op
}

export async function GET(request: NextRequest) {
  try { pruneOldRangeOps() } catch (err) { console.warn("[range-ops] pruneOldRangeOps:", (err as Error).message) }

  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })

  const rangeId = request.nextUrl.searchParams.get("rangeId")
  if (!rangeId) return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, false)
  if (exerciseDenied) return exerciseDenied

  const ctx = await getEffective(request, session)

  let op = getActiveRangeOp(rangeId, ctx.effectiveUsername)
  if (op) {
    op = await checkCompletion(op, ctx, rangeId)
  }

  return NextResponse.json({ op })
}

export async function POST(request: NextRequest) {
  try { pruneOldRangeOps() } catch (err) { console.warn("[range-ops] pruneOldRangeOps:", (err as Error).message) }
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })

  let body: { rangeId?: string; opType?: string; dismissStuckOp?: boolean }
  try { body = await request.json() } catch { body = {} }

  const { rangeId, opType, dismissStuckOp } = body
  if (!rangeId) return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, true)
  if (exerciseDenied) return exerciseDenied

  const ctx = await getEffective(request, session)

  if (dismissStuckOp === true) {
    const stuck = getActiveRangeOp(rangeId, ctx.effectiveUsername)
    if (stuck) {
      forgetTestingStopRetry(stuck.id)
      completeRangeOp(stuck.id, false)
    }
    logLuxRouteAction(request, session, { detail: `dismissStuckOp rangeId=${rangeId}` })
    return NextResponse.json({ op: null, dismissed: Boolean(stuck) })
  }

  if (opType !== "testing_start" && opType !== "testing_stop") {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "invalid opType" })
    return NextResponse.json({ error: "opType must be testing_start or testing_stop" }, { status: 400 })
  }

  if (opType === "testing_start") {
    const hcGuard = hotcloneRangeGuard(rangeId, "testing_start")
    if (!hcGuard.allowed) {
      logLuxRouteAction(request, session, {
        outcome: "failure",
        detail: `${hcGuard.code} testing_start rangeId=${rangeId}`,
      })
      return NextResponse.json(
        { error: hcGuard.error, code: hcGuard.code },
        { status: hcGuard.status },
      )
    }
  }

  const staleOp = getActiveRangeOp(rangeId, ctx.effectiveUsername)
  if (staleOp) {
    forgetTestingStopRetry(staleOp.id)
    completeRangeOp(staleOp.id, false)
  }

  const op = createRangeOp(rangeId, ctx.effectiveUsername, opType as RangeOpType)

  const logsBefore = await readLudusRangeLogsForReconcile(rangeId, {
    taskLudusApiKey: ctx.effectiveApiKey,
  })
  await noteTestingOpLogMarker(op.id, logsBefore, rangeId)

  let efiEnroll: Awaited<ReturnType<typeof runTestingStartEfiEnrollPreflight>> | undefined

  // Before testing start snapshots: enroll UEFI 2023 certs so rollback works
  // (EFI disk without ms-cert=2023k breaks Proxmox snapshot revert).
  if (opType === "testing_start") {
    try {
      efiEnroll = await runTestingStartEfiEnrollPreflight({
        rangeId,
        apiKey: ctx.effectiveApiKey,
        userOverride: ctx.ludusUserOverride,
      })
      if (efiEnroll.fatal) {
        forgetTestingStopRetry(op.id)
        completeRangeOp(op.id, false)
        recordLuxTestingOpTerminal(op, false, {
          apiKey: ctx.effectiveApiKey,
          userOverride: ctx.ludusUserOverride,
        })
        const detail =
          efiEnroll.errors.join("; ") ||
          efiEnroll.skippedReason ||
          "UEFI certificate enrollment failed"
        logLuxRouteAction(request, session, { outcome: "failure", detail })
        return NextResponse.json(
          {
            error: `Cannot start testing mode: ${detail}`,
            efiEnroll: {
              attempted: efiEnroll.attempted,
              enrolled: efiEnroll.enrolled,
              errors: efiEnroll.errors,
              candidates: efiEnroll.candidates,
              skippedReason: efiEnroll.skippedReason,
            },
          },
          { status: 502 },
        )
      }
      if (efiEnroll.attempted) {
        logInfo(
          `[range-ops] testing-start EFI enroll rangeId=${rangeId} ` +
            `enrolled=${efiEnroll.enrolled.length}/${efiEnroll.vmids.length}`,
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logWarn(`[range-ops] testing-start EFI enroll threw for ${rangeId}: ${msg}`)
      forgetTestingStopRetry(op.id)
      completeRangeOp(op.id, false)
      recordLuxTestingOpTerminal(op, false, {
        apiKey: ctx.effectiveApiKey,
        userOverride: ctx.ludusUserOverride,
      })
      logLuxRouteAction(request, session, { outcome: "failure", detail: msg })
      return NextResponse.json(
        { error: `Cannot start testing mode: UEFI enrollment error — ${logAndSafeError("range/ops", err, "see the LUX app log")}` },
        { status: 502 },
      )
    }
  }

  const ludusPath = opType === "testing_start"
    ? `/testing/start?rangeID=${encodeURIComponent(rangeId)}`
    : `/testing/stop?rangeID=${encodeURIComponent(rangeId)}`

  const result = await ludusRequest(ludusPath, {
    method: "PUT",
    apiKey: ctx.effectiveApiKey,
    userOverride: ctx.ludusUserOverride,
    timeout: 5 * 60_000,
  })

  const ludusTimedOut = result.status === 0

  if (!ludusTimedOut && result.error && result.status !== 200 && result.status !== 204 && result.status !== 201) {
    forgetTestingStopRetry(op.id)
    completeRangeOp(op.id, false)
    recordLuxTestingOpTerminal(op, false, {
      apiKey: ctx.effectiveApiKey,
      userOverride: ctx.ludusUserOverride,
    })
    logLuxRouteAction(request, session, { outcome: "failure", detail: result.error || `HTTP ${result.status}` })
    return NextResponse.json(
      {
        error: result.error || `Ludus returned HTTP ${result.status}`,
        ...(efiEnroll
          ? {
              efiEnroll: {
                attempted: efiEnroll.attempted,
                enrolled: efiEnroll.enrolled,
                errors: efiEnroll.errors,
                candidates: efiEnroll.candidates,
              },
            }
          : {}),
      },
      { status: result.status || 500 },
    )
  }

  markRangeOpRunning(op.id)

  const runningOp = { ...op, status: "running" as const }
  for (let attempt = 0; attempt < 6; attempt++) {
    const completedOp = await checkCompletion(runningOp, ctx, rangeId, { skipMinAge: true })
    if (completedOp.status === "completed") {
      logLuxRouteAction(request, session, {
        detail: `${opType} rangeId=${rangeId} (completed on PUT return, attempt ${attempt + 1})`,
      })
      return NextResponse.json({
        op: completedOp,
        ...(efiEnroll
          ? {
              efiEnroll: {
                attempted: efiEnroll.attempted,
                enrolled: efiEnroll.enrolled,
                errors: efiEnroll.errors,
                candidates: efiEnroll.candidates,
              },
            }
          : {}),
      })
    }
    if (attempt < 5) await delayMs(2000)
  }

  logLuxRouteAction(request, session, { detail: `${opType} rangeId=${rangeId}` })
  return NextResponse.json({
    op: { ...op, status: "running" },
    ...(efiEnroll
      ? {
          efiEnroll: {
            attempted: efiEnroll.attempted,
            enrolled: efiEnroll.enrolled,
            errors: efiEnroll.errors,
            candidates: efiEnroll.candidates,
          },
        }
      : {}),
  })
}
