import { NextRequest, NextResponse } from "next/server"
import { getSessionFromRequest } from "@/lib/session/session-edge"
import {
  PARTICIPANT_COOKIE,
  PARTICIPANT_LOGIN_API,
  PARTICIPANT_LOGOUT_API,
  PARTICIPANT_SESSION_API,
  participantMayCallApi,
  participantMayOpenPage,
} from "@/lib/exercise/platform/access-policy"
import { publicRedirectUrl, requestOriginAllowed } from "@/lib/core/request-origin"

// Paths that are always public
const PUBLIC_PREFIXES = [
  "/login",
  "/api/auth/login",
  "/api/auth/logout",
  PARTICIPANT_LOGIN_API,
  PARTICIPANT_LOGOUT_API,
  PARTICIPANT_SESSION_API,
  "/api/health",
  "/api/metrics",
  "/api/logo",
  "/api/exercise/gateway/",
  "/_next",
  "/favicon",
]

const IS_HTTPS =
  process.env.NODE_ENV === "production" &&
  (process.env.DISABLE_HTTPS !== "true" || process.env.TRUST_PROXY_TLS === "true")

/**
 * Apply security response headers to every response from our app.
 *
 * These headers are the HTTP-level countermeasures for the shared-hostname
 * problem (our app on :443, Proxmox on :8006, same IP).  They don't prevent
 * Proxmox's cookies from arriving in browser requests — that's handled at the
 * cookie level by the __Host- prefix in session.ts — but they harden against
 * framing, MIME confusion, and accidental credential leakage.
 */
function applySecurityHeaders(response: NextResponse): void {
  // Prevent browsers from guessing a different content type than declared
  response.headers.set("X-Content-Type-Options", "nosniff")

  // Allow framing only from the same origin (Proxmox runs on a different port
  // so this also prevents our app being framed inside the Proxmox UI)
  response.headers.set("X-Frame-Options", "SAMEORIGIN")

  // Don't leak the full URL in the Referer header when navigating to a
  // different origin (e.g. following an external link from our app)
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin")

  // Disable legacy XSS auditor — modern browsers use CSP instead and the
  // auditor is known to introduce new vulnerabilities
  response.headers.set("X-XSS-Protection", "0")

  // Permissions policy: opt out of browser features this app doesn't need
  response.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  )

  // HSTS: once the browser has seen our HTTPS response, refuse plain HTTP
  // for the next two years.  Only set on HTTPS deployments.
  if (IS_HTTPS) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=63072000; includeSubDomains",
    )
  }

  // Content-Security-Policy: restrict resource origins.
  // 'unsafe-inline' is required for Tailwind's style injections.
  // blob: is required for noVNC's dynamic WebWorker creation.
  // wss: is required for the VNC WebSocket proxy.
  // connect-src 'self' wss: covers both the VNC WS and SSE streams.
  // Monaco is loaded from same-origin /monaco-vs/ (see scripts/copy-monaco.js).
  response.headers.set(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self' wss: ws:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'self'",
    ].join("; "),
  )
}

/** Next 16 network boundary (formerly middleware). Auth gate + security headers. */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl

  if (!requestOriginAllowed(request)) {
    const denied = NextResponse.json({ error: "Cross-origin request blocked" }, { status: 403 })
    applySecurityHeaders(denied)
    return denied
  }

  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) {
    const response = NextResponse.next()
    applySecurityHeaders(response)
    return response
  }

  const session = await getSessionFromRequest(request)

  if (!session && request.cookies.get(PARTICIPANT_COOKIE)?.value) {
    // The route or page checks the exercise session itself. This only confines it.
    const api = pathname.startsWith("/api/")
    let response: NextResponse
    if (api ? participantMayCallApi(pathname, request.method) : participantMayOpenPage(pathname)) {
      response = NextResponse.next()
    } else if (api) {
      response = NextResponse.json({ error: "Exercise accounts can only use their exercise." }, { status: 403 })
    } else {
      response = NextResponse.redirect(publicRedirectUrl(request, "/exercise"))
    }
    applySecurityHeaders(response)
    return response
  }

  if (!session) {
    if (pathname.startsWith("/api/")) {
      const unauth = NextResponse.json({ error: "Not authenticated" }, { status: 401 })
      applySecurityHeaders(unauth)
      return unauth
    }
    const loginUrl = publicRedirectUrl(request, "/login")
    loginUrl.searchParams.set("next", pathname)
    const redirect = NextResponse.redirect(loginUrl)
    applySecurityHeaders(redirect)
    return redirect
  }

  const response = NextResponse.next()
  applySecurityHeaders(response)
  return response
}

export const config = {
  // SSE routes check the session themselves. Running them through this proxy
  // buffers the body, so the browser sees a closed stream and reconnects.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api/logs/stream|api/admin/app-logs/stream|api/goad/tasks/events|api/goad/execute|api/goad/tasks/.+/stream|api/hotclone/jobs/.+/stream).*)",
  ],
}
