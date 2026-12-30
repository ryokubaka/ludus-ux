import "server-only"

import { NextResponse } from "next/server"
import { getSettings } from "@/lib/settings/settings-store"

export function exerciseDisabledResponse(): NextResponse | null {
  if (getSettings().exerciseEnabled) return null
  return NextResponse.json({ error: "The exercise module is disabled." }, { status: 404 })
}
