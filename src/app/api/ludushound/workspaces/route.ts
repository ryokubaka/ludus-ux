import { NextRequest, NextResponse } from "next/server"
import { requireLudushoundSession } from "@/lib/ludushound/ludushound-session"
import { listLudushoundWorkspaces } from "@/lib/ludushound/ludushound-ssh"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

export async function GET(request: NextRequest) {
  const gate = await requireLudushoundSession(request)
  if (!gate.ok) return gate.response
  const { ctx } = gate

  try {
    const workspaces = await listLudushoundWorkspaces(ctx.creds)
    return NextResponse.json({ workspaces })
  } catch (err) {
    return NextResponse.json(
      { error: logAndSafeError("ludushound/workspaces", err, "Could not list LudusHound workspaces"), workspaces: [] },
      { status: 500 },
    )
  }
}
