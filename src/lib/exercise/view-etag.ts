import { createHash } from "crypto"
import { NextResponse, type NextRequest } from "next/server"

const hash = (text: string) => createHash("sha1").update(text).digest("base64url")

type View = { exercise: { elapsedMs: number }; catalog: readonly unknown[]; controlZone?: { checkedAt: number | null } | null }

/**
 * Answer a poll. A client that sends `?poll=1` gets 304 when nothing changed, and no catalog when
 * it already holds the current one (`?catalog=<version>`). Other clients get the whole view.
 */
export function exerciseViewResponse(request: NextRequest, view: View): NextResponse {
  const params = request.nextUrl.searchParams
  if (params.get("poll") !== "1") return NextResponse.json(view)
  const catalogVersion = hash(JSON.stringify(view.catalog))
  // The clock and the last Ludus check move on their own. Clients advance the clock themselves.
  const stable = { ...view, catalog: catalogVersion, exercise: { ...view.exercise, elapsedMs: 0 }, controlZone: view.controlZone ? { ...view.controlZone, checkedAt: null } : view.controlZone }
  const etag = `W/"${hash(JSON.stringify(stable))}"`
  const headers = { ETag: etag, "Cache-Control": "private, no-store" }
  if (request.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers })
  const body = params.get("catalog") === catalogVersion ? { ...view, catalog: undefined, catalogVersion } : { ...view, catalogVersion }
  return NextResponse.json(body, { headers })
}
