"use client"

import { usePathname } from "next/navigation"
import { LogOut } from "lucide-react"
import { reloadInto } from "@/components/exercise/platform/client"
import { Button } from "@/components/ui/button"
import { PARTICIPANT_LOGIN_PAGE, PARTICIPANT_LOGOUT_API, PARTICIPANT_SESSION_API } from "@/lib/exercise/platform/access-policy"
import { useVisibleInterval } from "@/lib/ui/use-visible-interval"

/** The frame an exercise-only account sees in place of the LUX sidebar. */
export function ParticipantShell({ name, expiresAt, children }: { name: string; expiresAt: number; children: React.ReactNode }) {
  const pathname = usePathname()
  const onLogin = pathname.startsWith("/login")

  useVisibleInterval(
    async () => {
      const res = await fetch(PARTICIPANT_SESSION_API, { cache: "no-store" })
      if (res.status === 401) reloadInto(`${PARTICIPANT_LOGIN_PAGE}?ended=1`)
    },
    onLogin ? null : 30_000,
  )

  if (onLogin) return <>{children}</>

  async function signOut() {
    await fetch(PARTICIPANT_LOGOUT_API, { method: "POST" }).catch(() => null)
    reloadInto(PARTICIPANT_LOGIN_PAGE)
  }

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden bg-background">
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border px-4 lg:px-6">
        <span className="font-semibold">Cyber training exercise</span>
        <div className="flex items-center gap-3 text-sm">
          <span className="hidden text-xs text-muted-foreground sm:inline" suppressHydrationWarning>
            Signed in until {new Date(expiresAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </span>
          <span>{name}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void signOut()}>
            <LogOut /> Sign out
          </Button>
        </div>
      </header>
      <main id="main-content" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4 lg:p-6 [scrollbar-gutter:stable]">
        {children}
      </main>
    </div>
  )
}
