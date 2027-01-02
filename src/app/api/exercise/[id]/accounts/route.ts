import { NextRequest, NextResponse } from "next/server"
import { isParticipantCell } from "@/lib/exercise/platform/access-policy"
import {
  createExerciseAccounts,
  deleteExerciseAccount,
  listExerciseAccounts,
  resetExerciseAccountPassword,
  setExerciseAccountDisabled,
  setExerciseAccountExpiry,
  type NewAccountInput,
} from "@/lib/exercise/platform/accounts"
import { exerciseRouteGate, failure, type RouteContext } from "@/lib/exercise/platform/route-gate"
import { isExerciseClosed } from "@/lib/exercise/platform/closure-state"
import { parseJsonBody } from "@/lib/session/require-session"

const NO_STORE = { "Cache-Control": "no-store" }

export async function GET(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "control")
  if (!gate.ok) return gate.response
  return NextResponse.json({ accounts: listExerciseAccounts(gate.caller.exercise.id) })
}

export async function POST(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "control")
  if (!gate.ok) return gate.response
  const { exercise, actor, audit } = gate.caller
  if (isExerciseClosed(exercise.id)) return failure("This exercise is closed.", 409)
  const body = await parseJsonBody<{ accounts?: unknown; expiresAt?: unknown }>(request)
  try {
    const inputs = (Array.isArray(body.accounts) ? (body.accounts as Array<Record<string, unknown>>) : []).map(
      (a): NewAccountInput => {
        if (!isParticipantCell(a?.cell)) throw new Error("Exercise accounts can be blue, red, or white cell.")
        return {
          displayName: typeof a.displayName === "string" ? a.displayName : "",
          cell: a.cell,
          slotId: typeof a.slotId === "string" && a.slotId ? a.slotId : null,
        }
      },
    )
    const credentials = await createExerciseAccounts(exercise.id, inputs, {
      expiresAt: body.expiresAt == null ? undefined : Number(body.expiresAt),
      createdBy: actor.username,
    })
    audit(`created ${credentials.length} exercise accounts`)
    return NextResponse.json({ credentials, accounts: listExerciseAccounts(exercise.id) }, { headers: NO_STORE })
  } catch (err) {
    return failure(err)
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "control")
  if (!gate.ok) return gate.response
  const { exercise, audit } = gate.caller
  const body = await parseJsonBody<{ action?: unknown; accountId?: unknown; accountIds?: unknown; expiresAt?: unknown }>(request)
  const id = typeof body.accountId === "string" ? body.accountId : ""
  try {
    let credentials: unknown[] | undefined
    switch (body.action) {
      case "reset_password":
        credentials = [await resetExerciseAccountPassword(exercise.id, id)]
        break
      case "disable":
      case "enable":
        setExerciseAccountDisabled(exercise.id, id, body.action === "disable")
        break
      case "expiry":
        setExerciseAccountExpiry(
          exercise.id,
          Array.isArray(body.accountIds) ? body.accountIds.map(String) : [id],
          Number(body.expiresAt),
        )
        break
      default:
        return failure("Unknown action.")
    }
    audit(`account ${id || "batch"} ${body.action}`)
    return NextResponse.json({ credentials, accounts: listExerciseAccounts(exercise.id) }, { headers: NO_STORE })
  } catch (err) {
    return failure(err)
  }
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "control")
  if (!gate.ok) return gate.response
  const id = request.nextUrl.searchParams.get("accountId") ?? ""
  try {
    deleteExerciseAccount(gate.caller.exercise.id, id)
    gate.caller.audit(`account ${id} deleted`)
    return NextResponse.json({ accounts: listExerciseAccounts(gate.caller.exercise.id) })
  } catch (err) {
    return failure(err)
  }
}
