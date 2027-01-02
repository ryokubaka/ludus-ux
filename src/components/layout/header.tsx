"use client"

import { usePathname } from "next/navigation"
import { useEffect, useState } from "react"
import { clearLuxClientAuthState } from "@/lib/session/client-auth-state"
import Link from "next/link"
import Image from "next/image"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { User, Shield, LogOut, ChevronDown, Settings, Menu } from "lucide-react"
import { useSidebar } from "@/lib/ui/sidebar-context"
import { useShellSession } from "@/components/providers/shell-session-provider"
import { HostResourcesPill } from "@/components/host-resources/host-resources-pill"
import { fetchSharedSession } from "@/lib/session/session-fetch"
import { useExerciseOnlyNav } from "@/lib/exercise/participant-nav-client"
import { cn } from "@/lib/core/utils"
import { resolvePageInfo } from "@/lib/ui/page-titles"
import { useNavPending } from "@/lib/ui/nav-pending-context"

interface SessionInfo {
  username: string
  isAdmin: boolean
}

export function Header() {
  const pathname = usePathname()
  const { pendingHref } = useNavPending()
  const shell = useShellSession()
  const exerciseOnly = useExerciseOnlyNav()
  const [session, setSession] = useState<SessionInfo | null>(() =>
    shell ? { username: shell.username, isAdmin: shell.isAdmin } : null,
  )
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null)
  const [avatarVersion, setAvatarVersion] = useState(0)
  const { collapsed, setMobileOpen } = useSidebar()

  useEffect(() => {
    let cancelled = false
    fetchSharedSession()
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return
        if (data?.authenticated) {
          setSession({ username: data.username, isAdmin: data.isAdmin })
        } else {
          setSession(null)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [shell?.username])

  // Probe for avatar once session is known, and whenever avatarVersion bumps
  useEffect(() => {
    if (!session) return
    fetch(`/api/profile/avatar?t=${avatarVersion}`, { method: "HEAD" })
      .then((r) => {
        setAvatarUrl(r.ok ? `/api/profile/avatar?t=${avatarVersion}` : null)
      })
      .catch(() => setAvatarUrl(null))
  }, [session, avatarVersion])

  // Listen for avatar uploads from the settings page
  useEffect(() => {
    const handler = () => setAvatarVersion((v) => v + 1)
    window.addEventListener("profile-avatar-updated", handler)
    return () => window.removeEventListener("profile-avatar-updated", handler)
  }, [])

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" })
    clearLuxClientAuthState()
    window.location.assign(new URL("/login", window.location.origin).href)
  }

  const pageInfo = resolvePageInfo(pendingHref ?? pathname)

  return (
    <header
      className={cn(
        "fixed top-0 right-0 z-30 h-16 bg-background/80 backdrop-blur-sm border-b border-border flex items-center px-4 lg:px-6 gap-4",
        "transition-[left] duration-200 ease-in-out",
        "left-0",
        collapsed ? "lg:left-16" : "lg:left-64",
      )}
    >
      <button
        type="button"
        onClick={() => setMobileOpen(true)}
        aria-label="Open navigation"
        aria-controls="app-sidebar"
        className="lg:hidden -ml-1 rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Menu className="h-5 w-5" />
      </button>
      <div className="flex-1 min-w-0">
        <h2 className="text-base font-semibold text-foreground truncate">{pageInfo.title}</h2>
        <p className="text-xs text-muted-foreground truncate">{pageInfo.description}</p>
      </div>

      <div className="flex items-center gap-3">
        {session && !exerciseOnly ? <HostResourcesPill /> : null}
        {session && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="gap-2.5 h-10 px-2">
                {/* Avatar circle — larger than before */}
                <div className="flex h-9 w-9 items-center justify-center rounded-full bg-primary/20 border-2 border-primary/30 overflow-hidden flex-shrink-0">
                  {avatarUrl ? (
                    <Image
                      src={avatarUrl}
                      alt={session.username}
                      width={36}
                      height={36}
                      unoptimized
                      className="h-full w-full object-cover"
                      onError={() => setAvatarUrl(null)}
                    />
                  ) : session.isAdmin ? (
                    <Shield className="h-4 w-4 text-primary" />
                  ) : (
                    <User className="h-4 w-4 text-primary" />
                  )}
                </div>
                <span className="font-mono text-xs">{session.username}</span>
                {session.isAdmin && (
                  <Badge variant="cyan" className="text-xs px-1 py-0 h-4">
                    admin
                  </Badge>
                )}
                <ChevronDown className="h-3 w-3 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>

            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuLabel className="flex items-center gap-2.5 py-2">
                <div className="h-8 w-8 rounded-full bg-primary/20 border border-primary/30 overflow-hidden flex items-center justify-center flex-shrink-0">
                  {avatarUrl ? (
                    <Image
                      src={avatarUrl}
                      alt={session.username}
                      width={32}
                      height={32}
                      unoptimized
                      className="h-full w-full object-cover"
                    />
                  ) : session.isAdmin ? (
                    <Shield className="h-3.5 w-3.5 text-primary" />
                  ) : (
                    <User className="h-3.5 w-3.5 text-primary" />
                  )}
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground leading-none">Signed in as</p>
                  <p className="font-mono font-semibold text-foreground text-xs mt-0.5 truncate">
                    {session.username}
                  </p>
                </div>
              </DropdownMenuLabel>

              <DropdownMenuSeparator />

              <DropdownMenuItem asChild className="cursor-pointer gap-2">
                <Link href="/account">
                  <Settings className="h-3.5 w-3.5" />
                  User Settings
                </Link>
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              <DropdownMenuItem
                className="text-status-error focus:text-status-error cursor-pointer gap-2"
                onClick={handleLogout}
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign Out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </header>
  )
}
