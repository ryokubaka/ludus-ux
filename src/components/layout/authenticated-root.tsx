import { Suspense } from "react"
import { redirect, unstable_rethrow } from "next/navigation"
import { ParticipantShell } from "@/components/exercise/platform/participant-shell"
import { getLayoutParticipant } from "@/lib/exercise/platform/participant-session"
import { AppShell } from "@/components/layout/app-shell"
import { Toaster } from "@/components/ui/toaster"
import { TooltipProvider } from "@/components/ui/tooltip"
import { QueryProvider } from "@/components/providers/query-provider"
import { HydrationBoundary } from "@tanstack/react-query"
import { prefetchGlobal } from "@/lib/core/server-prefetch"
import { getLayoutSession } from "@/lib/session/session-layout"
import { effectiveScopeTagFromSession } from "@/lib/session/effective-scope"
import { RouteSegmentLoading } from "@/components/route-segment-loading"
import { ShellErrorBoundary } from "@/components/layout/shell-error-boundary"

async function AuthenticatedRootInner({ children }: { children: React.ReactNode }) {
  let session: Awaited<ReturnType<typeof getLayoutSession>>["session"] = null
  let dehydratedState: Awaited<ReturnType<typeof prefetchGlobal>> | undefined
  let participant: Awaited<ReturnType<typeof getLayoutParticipant>> = null
  try {
    const layout = await getLayoutSession()
    if (layout.revoked) redirect("/api/auth/revoke")
    session = layout.session
    if (!session) participant = await getLayoutParticipant()
    if (!participant) dehydratedState = await prefetchGlobal(layout.resolved)
  } catch (err) {
    // `connection()` rejects when a prerender finishes. React uses that rejection
    // to leave the shell dynamic. Logging it looks like a session failure on every route.
    unstable_rethrow(err)
    console.error("[layout] failed to read the session:", err instanceof Error ? err.message : err)
  }
  if (participant) {
    return (
      <ShellErrorBoundary>
        <QueryProvider initialScopeTag="_guest|self" shellSession={null}>
          <TooltipProvider>
            <ParticipantShell name={participant.displayName} expiresAt={participant.expiresAt}>
              {children}
            </ParticipantShell>
            <Toaster />
          </TooltipProvider>
        </QueryProvider>
      </ShellErrorBoundary>
    )
  }
  const initialScopeTag = session ? effectiveScopeTagFromSession(session) : "_guest|self"
  const shellSession = session
    ? {
        username: session.username,
        isAdmin: session.isAdmin,
        impersonationUserId: session.impersonationUserId ?? null,
      }
    : null

  return (
    <ShellErrorBoundary>
      <QueryProvider initialScopeTag={initialScopeTag} shellSession={shellSession}>
        <HydrationBoundary state={dehydratedState}>
          <TooltipProvider>
            <AppShell>{children}</AppShell>
            <Toaster />
          </TooltipProvider>
        </HydrationBoundary>
      </QueryProvider>
    </ShellErrorBoundary>
  )
}

export function AuthenticatedRoot({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<RouteSegmentLoading />}>
      <AuthenticatedRootInner>{children}</AuthenticatedRootInner>
    </Suspense>
  )
}
