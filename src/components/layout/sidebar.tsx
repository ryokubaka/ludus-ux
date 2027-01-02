"use client"

import { usePathname } from "next/navigation"
import { useEffect, useRef, useState, useMemo } from "react"
import { useQuery } from "@tanstack/react-query"
import { setExerciseOnlyNav, showFullNav, useExerciseOnlyNav } from "@/lib/exercise/participant-nav-client"
import { cn } from "@/lib/core/utils"
import { fetchSharedSession } from "@/lib/session/session-fetch"
import {
  LayoutDashboard,
  FileCode2,
  Shield,
  Camera,
  BookTemplate,
  Server,
  Users,
  Users2,
  Package,
  Activity,
  Zap,
  GitBranch,
  Plus,
  Workflow,
  Settings,
  Terminal,
  ChevronRight,
  Lock,
  ScrollText,
  Monitor,
  ShieldCheck,
  Sparkles,
  PanelLeftClose,
  PanelLeftOpen,
  ExternalLink,
  X,
  Flame,
  Flag,
  ClipboardCheck,
} from "lucide-react"
import { Separator } from "@/components/ui/separator"
import { Badge } from "@/components/ui/badge"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useRange } from "@/lib/range/range-context"
import { useSidebar } from "@/lib/ui/sidebar-context"
import { useShellSession } from "@/components/providers/shell-session-provider"
import { APP_VERSION, APP_VERSION_LABEL } from "@/lib/core/changelog"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import { STALE } from "@/lib/ui/query-client"
import { ludusApi } from "@/lib/ui/api"
import { ludusSupportsSources } from "@/lib/ludus/ludus-version"
import { AppNavLink } from "@/components/layout/app-nav-link"
import { navHrefMatches } from "@/lib/ui/nav-href"
import { useNavPending } from "@/lib/ui/nav-pending-context"

interface NavItem {
  href: string
  label: string
  icon: React.FC<React.SVGProps<SVGSVGElement>>
  adminOnly?: boolean
  goadOnly?: boolean
  ludushoundOnly?: boolean
  /** Ludus 2.2.0+ Sources API — hidden on older servers */
  ludusSources?: boolean
  exerciseOnly?: boolean
  exerciseGrading?: boolean
}

interface NavGroup {
  label: string
  items: NavItem[]
}

const navGroups: NavGroup[] = [
  {
    label: "Overview",
    items: [
      { href: "/", label: "Dashboard", icon: LayoutDashboard },
      { href: "/exercise", label: "Exercise", icon: Flag, exerciseOnly: true },
      { href: "/exercise/grading", label: "Grading", icon: ClipboardCheck, exerciseGrading: true },
    ],
  },
  {
    label: "Range Management",
    items: [
      { href: "/range/new", label: "Deploy New Range", icon: Plus },
      { href: "/range/builder", label: "Range Builder", icon: Workflow },
      { href: "/range/config", label: "Configuration", icon: FileCode2 },
      { href: "/templates", label: "Templates", icon: BookTemplate },
      { href: "/testing", label: "Testing Mode", icon: Shield },
      { href: "/snapshots", label: "Snapshots", icon: Camera },
      { href: "/blueprints", label: "Blueprints", icon: Package },
      { href: "/sources", label: "Sources", icon: GitBranch, ludusSources: true },
      { href: "/ansible", label: "Ansible Galaxy", icon: Zap },
      { href: "/logs", label: "Range Logs", icon: ScrollText },
      { href: "/console", label: "Consoles", icon: Monitor },
    ],
  },
  {
    label: "Administration",
    items: [
      { href: "/admin", label: "Ranges Overview", icon: ShieldCheck, adminOnly: true },
      { href: "/users", label: "Users", icon: Users, adminOnly: true },
      { href: "/groups", label: "Groups", icon: Users2, adminOnly: true },
      { href: "/admin/performance", label: "Ludus Performance", icon: Activity, adminOnly: true },
      { href: "/admin/app-logs", label: "Application Logs", icon: ScrollText, adminOnly: true },
      { href: "/admin/hotclones", label: "Hot Clones", icon: Flame, adminOnly: true },
    ],
  },
  {
    label: "Integrations",
    items: [
      { href: "/goad", label: "GOAD Management", icon: Terminal, goadOnly: true },
      { href: "/ludushound", label: "LudusHound", icon: GitBranch, ludushoundOnly: true },
    ],
  },
  {
    label: "System",
    items: [
      { href: "/settings", label: "Settings", icon: Settings },
      { href: "/luxai", label: "LUXAI", icon: Sparkles },
    ],
  },
]

function navLinkClass(isActive: boolean, extra?: string) {
  return cn(
    extra,
    isActive
      ? "bg-sidebar-accent text-sidebar-primary transition-none"
      : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground transition-colors",
  )
}

function resolveActiveNavHref(pathname: string, items: NavItem[]): string | null {
  let best: string | null = null
  for (const item of items) {
    if (!navHrefMatches(pathname, item.href)) continue
    if (!best || item.href.length > best.length) best = item.href
  }
  return best
}

/** What an exercise member with no range of their own needs. */
const EXERCISE_ONLY_NAV = new Set(["/exercise", "/exercise/grading", "/console"])

const ADMIN_CACHE_KEY = "ludus-sidebar-is-admin"
const GOAD_CACHE_KEY = "ludus-sidebar-goad-enabled"
/** Window focus re-reads the nav flags at most this often. */
const NAV_FLAGS_MIN_INTERVAL_MS = 60_000
const LUDUSHOUND_CACHE_KEY = "ludus-sidebar-ludushound-enabled"
const EXERCISE_ENABLED_CACHE_KEY = "ludus-sidebar-exercise-enabled"

function navItemVisible(
  item: NavItem,
  ctx: {
    isAdmin: boolean
    goadEnabled: boolean
    ludushoundEnabled: boolean
    exerciseEnabled: boolean
    sourcesSupported: boolean
    exerciseVisible: boolean
    exerciseGrading: boolean
    exerciseOnly: boolean
  },
): boolean {
  if (ctx.exerciseOnly && !EXERCISE_ONLY_NAV.has(item.href)) return false
  if (item.adminOnly && !ctx.isAdmin) return false
  if (item.goadOnly && !ctx.goadEnabled) return false
  if (item.ludushoundOnly && !ctx.ludushoundEnabled) return false
  if (item.ludusSources && !ctx.sourcesSupported) return false
  if (item.exerciseOnly && (!ctx.exerciseEnabled || !ctx.exerciseVisible)) return false
  if (item.exerciseGrading && (!ctx.exerciseEnabled || !ctx.exerciseGrading)) return false
  return true
}

export function Sidebar() {
  const pathname = usePathname()
  const { pendingHref } = useNavPending()
  const navPathForActive = pendingHref ?? pathname
  const scopeTag = useEffectiveScopeTag()
  const { collapsed: collapsedPref, toggle, mobileOpen, closeMobile } = useSidebar()
  const collapsed = collapsedPref && !mobileOpen
  const shell = useShellSession()

  // Navigating from the drawer should reveal the page, not leave the overlay open.
  useEffect(() => {
    closeMobile()
  }, [pathname, closeMobile])

  useEffect(() => {
    if (!mobileOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMobile()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [mobileOpen, closeMobile])

  // Initialise from sessionStorage so cached values apply on the very first
  // render after a page reload — eliminating the "admin items pop in later" flash.
  // Prefer server shell snapshot (no /api/auth/session); fall back to fetch if absent.
  const [isAdmin, setIsAdmin] = useState(() => !!shell?.isAdmin)
  const [goadEnabled, setGoadEnabled] = useState(true)
  const [ludushoundEnabled, setLudushoundEnabled] = useState(true)
  const [exerciseEnabled, setExerciseEnabled] = useState(false)
  const [exerciseVisible, setExerciseVisible] = useState(false)
  const [exerciseGrading, setExerciseGrading] = useState(false)
  const exerciseOnly = useExerciseOnlyNav()
  const [logoKey, setLogoKey] = useState(0)
  const { ranges, selectedRangeId, selectRange, loading: rangesLoading, rangeSelectionLocked } = useRange()
  const [rangeDropdownOpen, setRangeDropdownOpen] = useState(false)
  const rangePickerRef = useRef<HTMLDivElement>(null)
  const rangeButtonRef = useRef<HTMLButtonElement>(null)
  const rangeListRef = useRef<HTMLDivElement>(null)

  // Capture phase, so Escape closes this list before the mobile drawer sees it.
  useEffect(() => {
    if (!rangeDropdownOpen) return
    const selected = rangeListRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
    const first = rangeListRef.current?.querySelector<HTMLElement>('[role="option"]')
    ;(selected ?? first)?.focus()

    const onPointerDown = (e: PointerEvent) => {
      if (!rangePickerRef.current?.contains(e.target as Node)) setRangeDropdownOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        setRangeDropdownOpen(false)
        rangeButtonRef.current?.focus()
        return
      }
      if (e.key === "Tab") {
        setRangeDropdownOpen(false)
        rangeButtonRef.current?.focus()
        return
      }
      const options = [
        ...(rangeListRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)') ?? []),
      ]
      if (options.length === 0) return
      const at = options.indexOf(document.activeElement as HTMLElement)
      let next: number
      if (e.key === "ArrowDown") next = Math.min(at + 1, options.length - 1)
      else if (e.key === "ArrowUp") next = Math.max(at - 1, 0)
      else if (e.key === "Home") next = 0
      else if (e.key === "End") next = options.length - 1
      else return
      e.preventDefault()
      options[next]?.focus()
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown, true)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown, true)
    }
  }, [rangeDropdownOpen])

  const { data: luxReleaseCheck } = useQuery({
    queryKey: ["lux", "releases", "update"],
    queryFn: async () => {
      const res = await fetch("/api/lux/releases")
      if (!res.ok) return { updateAvailable: false }
      const body = (await res.json()) as { updateAvailable?: boolean }
      return { updateAvailable: !!body.updateAvailable }
    },
    staleTime: STALE.long,
    retry: false,
  })
  const luxUpdateAvailable = !!luxReleaseCheck?.updateAvailable

  const { data: versionData } = useQuery({
    queryKey: queryKeys.version(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.getVersion()
      return result.data ?? null
    },
    staleTime: STALE.long,
  })
  const ludusVersion = versionData ? (versionData.result || versionData.version || "") : ""
  const sourcesSupported = ludusVersion !== "" && ludusSupportsSources(ludusVersion)
  const navCtx = useMemo(
    () => ({ isAdmin, goadEnabled, ludushoundEnabled, exerciseEnabled, sourcesSupported, exerciseVisible, exerciseGrading, exerciseOnly }),
    [isAdmin, goadEnabled, ludushoundEnabled, exerciseEnabled, sourcesSupported, exerciseVisible, exerciseGrading, exerciseOnly],
  )

  useEffect(() => {
    let cancelled = false
    fetchSharedSession()
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return
        if (data?.authenticated) {
          const admin = !!data.isAdmin
          setIsAdmin(admin)
          try {
            sessionStorage.setItem(ADMIN_CACHE_KEY, String(admin))
          } catch { /* ignore */ }
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [shell?.username])

  useEffect(() => {
    let cancelled = false
    const refreshExerciseAccess = () => {
      fetch("/api/exercise/me")
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (cancelled || !data) return
          if (typeof data.enabled === "boolean") {
            setExerciseEnabled(data.enabled)
            try {
              sessionStorage.setItem(EXERCISE_ENABLED_CACHE_KEY, String(data.enabled))
            } catch { /* ignore */ }
          }
          setExerciseVisible(!!data.visible)
          setExerciseGrading(!!data.canSeeGrading)
          setExerciseOnlyNav(!!data.exerciseOnly)
        })
        .catch(() => {})
    }
    refreshExerciseAccess()
    window.addEventListener("lux-settings-updated", refreshExerciseAccess)
    return () => {
      cancelled = true
      window.removeEventListener("lux-settings-updated", refreshExerciseAccess)
    }
  }, [shell?.username])

  useEffect(() => {
    const cachedGoad = sessionStorage.getItem(GOAD_CACHE_KEY)
    if (cachedGoad !== null) setGoadEnabled(cachedGoad !== "false")
    const cachedLh = sessionStorage.getItem(LUDUSHOUND_CACHE_KEY)
    if (cachedLh !== null) setLudushoundEnabled(cachedLh !== "false")
    const cachedExercise = sessionStorage.getItem(EXERCISE_ENABLED_CACHE_KEY)
    if (cachedExercise !== null) setExerciseEnabled(cachedExercise === "true")

    let lastRefresh = 0
    const refreshNavFlags = () => {
      lastRefresh = Date.now()
      fetch("/api/settings")
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (data && typeof data.goadEnabled === "boolean") {
            setGoadEnabled(data.goadEnabled)
            sessionStorage.setItem(GOAD_CACHE_KEY, String(data.goadEnabled))
          }
          if (data && typeof data.ludushoundEnabled === "boolean") {
            setLudushoundEnabled(data.ludushoundEnabled)
            sessionStorage.setItem(LUDUSHOUND_CACHE_KEY, String(data.ludushoundEnabled))
          }
          if (data && typeof data.exerciseEnabled === "boolean") {
            setExerciseEnabled(data.exerciseEnabled)
            sessionStorage.setItem(EXERCISE_ENABLED_CACHE_KEY, String(data.exerciseEnabled))
          }
        })
        .catch(() => {})
    }

    const refreshOnFocus = () => {
      if (Date.now() - lastRefresh >= NAV_FLAGS_MIN_INTERVAL_MS) refreshNavFlags()
    }

    refreshNavFlags()
    window.addEventListener("lux-settings-updated", refreshNavFlags)
    window.addEventListener("focus", refreshOnFocus)
    return () => {
      window.removeEventListener("lux-settings-updated", refreshNavFlags)
      window.removeEventListener("focus", refreshOnFocus)
    }
  }, [])

  useEffect(() => {
    const handler = () => setLogoKey((k) => k + 1)
    window.addEventListener("logo-updated", handler)
    return () => window.removeEventListener("logo-updated", handler)
  }, [])

  // Close range dropdown when collapsing or when range selection is locked
  useEffect(() => {
    if (collapsed || rangeSelectionLocked) setRangeDropdownOpen(false)
  }, [collapsed, rangeSelectionLocked])

  const activeNavHref = useMemo(() => {
    const visible = navGroups.flatMap((group) =>
      group.items.filter((item) => navItemVisible(item, navCtx)),
    )
    return resolveActiveNavHref(navPathForActive, visible)
  }, [navPathForActive, navCtx])

  return (
    <TooltipProvider delayDuration={0}>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm lg:hidden"
          aria-hidden="true"
          onClick={closeMobile}
        />
      )}
      <aside
        id="app-sidebar"
        aria-label="Main navigation"
        className={cn(
          "fixed left-0 top-0 z-50 h-[100dvh] w-64 bg-sidebar border-r border-sidebar-border flex flex-col",
          "transition-[width,transform] duration-200 ease-in-out",
          mobileOpen ? "translate-x-0" : "-translate-x-full",
          "lg:translate-x-0 lg:z-40",
          collapsed ? "lg:w-16" : "lg:w-64",
        )}
      >
        {/* Logo */}
        <div className="flex items-center justify-between flex-shrink-0">
          <Tooltip>
            <TooltipTrigger asChild>
              <AppNavLink
                href={exerciseOnly ? "/exercise" : "/"}
                className={cn(
                  "flex items-center gap-3 hover:opacity-80 transition-opacity flex-shrink-0",
                  collapsed ? "px-3 py-5 justify-center" : "px-6 py-5",
                )}
              >
                <div className="flex h-10 w-10 items-center justify-center rounded-md overflow-hidden flex-shrink-0">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`/api/logo?v=${logoKey}`}
                    alt="Logo"
                    className="h-full w-full object-contain"
                  />
                </div>
                {!collapsed && (
                  <div>
                    <span className="font-semibold text-foreground text-sm">Ludus UX</span>
                    <p className="text-xs text-muted-foreground">Cyber Range Manager</p>
                  </div>
                )}
              </AppNavLink>
            </TooltipTrigger>
            {collapsed && (
              <TooltipContent side="right">Ludus UX — Dashboard</TooltipContent>
            )}
          </Tooltip>
          <button
            type="button"
            onClick={closeMobile}
            aria-label="Close navigation"
            className="lg:hidden mr-3 rounded-md p-2 text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <Separator className="bg-sidebar-border" />

        {/* Range selector */}
        {!rangesLoading && ranges.length > 0 && !exerciseOnly && (
          <div className={cn("py-2", collapsed ? "px-2" : "px-3")}>
            {!collapsed && (
              <p className="px-3 mb-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Active Range
              </p>
            )}
            {collapsed ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <div
                    tabIndex={0}
                    role="img"
                    aria-label={`Active range: ${selectedRangeId || "none selected"}`}
                    className="flex justify-center rounded-md py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Server className="h-5 w-5 text-primary" />
                  </div>
                </TooltipTrigger>
                <TooltipContent side="right">
                  <p className="font-semibold text-xs">Active Range</p>
                  <p className="font-mono text-xs">{selectedRangeId || "None selected"}</p>
                </TooltipContent>
              </Tooltip>
            ) : (
              <div ref={rangePickerRef} className="relative">
                <button
                  ref={rangeButtonRef}
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={rangeDropdownOpen}
                  aria-label={
                    selectedRangeId
                      ? `Active range: ${selectedRangeId}. Change range`
                      : "Select active range"
                  }
                  onClick={() => !rangeSelectionLocked && setRangeDropdownOpen((o) => !o)}
                  disabled={rangeSelectionLocked}
                  title={rangeSelectionLocked ? "Testing operation in progress — range locked" : undefined}
                  className={cn(
                    "w-full flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                    rangeSelectionLocked
                      ? "cursor-not-allowed opacity-70 bg-sidebar-accent/30 text-sidebar-foreground/70"
                      : "bg-sidebar-accent/50 hover:bg-sidebar-accent text-sidebar-foreground",
                  )}
                >
                  <Server className="h-4 w-4 text-primary flex-shrink-0" />
                  <span className="flex-1 text-left truncate font-mono text-xs">
                    {selectedRangeId || "Select range"}
                  </span>
                  <ChevronRight className={cn("h-3 w-3 transition-transform", rangeDropdownOpen && "rotate-90")} />
                </button>
                {rangeDropdownOpen && (
                  <div
                    ref={rangeListRef}
                    role="listbox"
                    aria-label="Available ranges"
                    className="absolute left-0 right-0 top-full mt-1 z-50 rounded-md border border-sidebar-border bg-sidebar shadow-lg py-1 max-h-48 overflow-y-auto"
                  >
                    {ranges.map((r) => {
                      const rangeSwitchBlocked = rangeSelectionLocked && r.rangeID !== selectedRangeId
                      return (
                      <button
                        key={r.rangeID}
                        type="button"
                        role="option"
                        aria-selected={r.rangeID === selectedRangeId}
                        disabled={rangeSwitchBlocked}
                        onClick={() => {
                          if (rangeSwitchBlocked) return
                          selectRange(r.rangeID)
                          setRangeDropdownOpen(false)
                          rangeButtonRef.current?.focus()
                        }}
                        title={
                          rangeSwitchBlocked
                            ? "Testing operation in progress — wait before switching ranges"
                            : undefined
                        }
                        className={cn(
                          "w-full flex items-center gap-2 px-3 py-1.5 text-xs font-mono transition-colors",
                          rangeSwitchBlocked && "cursor-not-allowed opacity-50",
                          r.rangeID === selectedRangeId
                            ? "bg-primary/10 text-primary"
                            : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground",
                          rangeSwitchBlocked && r.rangeID !== selectedRangeId && "hover:bg-transparent hover:text-sidebar-foreground/70",
                        )}
                      >
                        <span className="flex-1 text-left truncate">{r.rangeID}</span>
                        <Badge variant="secondary" className="text-[10px] px-1 py-0">{r.accessType}</Badge>
                      </button>
                    )})}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Navigation */}
        <nav className={cn("flex-1 overflow-y-auto overscroll-y-contain py-4 space-y-6", collapsed ? "px-2" : "px-3")}>
          {navGroups.map((group) => {
            const visibleItems = group.items.filter((item) => navItemVisible(item, navCtx))
            if (visibleItems.length === 0) return null

            return (
              <div key={group.label}>
                {/* Group label — hidden when collapsed */}
                {!collapsed && (
                  <p className="px-3 mb-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    {group.label}
                  </p>
                )}
                {/* Divider between groups when collapsed */}
                {collapsed && (
                  <div className="h-px bg-sidebar-border/60 mb-2" />
                )}
                <ul aria-label={group.label} className="space-y-0.5">
                  {visibleItems.map((item) => {
                    const Icon = item.icon
                    const isActive = activeNavHref === item.href

                    if (collapsed) {
                      const isConsoles = item.href === "/console"
                      return (
                        <li key={item.href} className="relative group/collapsed">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <AppNavLink
                                href={item.href}
                                aria-label={item.label}
                                aria-current={isActive ? "page" : undefined}
                                className={navLinkClass(isActive, "flex items-center justify-center rounded-md p-2")}
                              >
                                <Icon className={cn("h-5 w-5 flex-shrink-0", isActive ? "text-sidebar-primary" : "")} />
                              </AppNavLink>
                            </TooltipTrigger>
                            <TooltipContent side="right" className="flex items-center gap-2">
                              {item.label}
                              {item.adminOnly && <Lock className="h-3 w-3 text-muted-foreground/60" />}
                            </TooltipContent>
                          </Tooltip>
                          {isConsoles && (
                            <button
                              type="button"
                              aria-label="Open Consoles in new window"
                              title="Open Consoles in new window"
                              onClick={() => window.open("/console", "_blank", "noopener,noreferrer")}
                              className="absolute right-0 top-0 rounded-md bg-sidebar p-0.5 text-sidebar-foreground/70 opacity-0 transition-opacity hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/collapsed:opacity-100"
                            >
                              <ExternalLink className="h-3 w-3" />
                            </button>
                          )}
                        </li>
                      )
                    }

                    // Consoles gets a special inline "open in new window" button
                    const isConsoles = item.href === "/console"

                    return (
                      <li key={item.href} className="flex items-center gap-0.5">
                        <AppNavLink
                          href={item.href}
                          aria-current={isActive ? "page" : undefined}
                          className={navLinkClass(
                            isActive,
                            "flex flex-1 items-center gap-3 rounded-md px-3 py-2 text-sm font-medium group",
                          )}
                        >
                          <Icon className={cn("h-4 w-4 flex-shrink-0", isActive ? "text-sidebar-primary" : "")} />
                          <span className="flex-1">{item.label}</span>
                          {item.adminOnly && (
                            <Lock className="h-3 w-3 text-muted-foreground/50" />
                          )}
                          {isActive && !isConsoles && (
                            <ChevronRight className="h-3 w-3 text-sidebar-primary" />
                          )}
                        </AppNavLink>
                        {isConsoles && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault()
                                  window.open("/console", "_blank", "noopener,noreferrer")
                                }}
                                className={cn(
                                  "flex items-center justify-center rounded-md p-1.5 transition-colors shrink-0",
                                  isActive
                                    ? "text-sidebar-primary hover:bg-sidebar-accent/80"
                                    : "text-sidebar-foreground/40 hover:bg-sidebar-accent hover:text-sidebar-foreground"
                                )}
                                aria-label="Open Consoles in new window"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent side="right" className="text-xs">
                              Open Consoles in new window
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )
          })}
          {exerciseOnly && !collapsed && (
            <button type="button" onClick={showFullNav} className="px-3 text-xs text-muted-foreground hover:text-foreground hover:underline">
              Show all range tools
            </button>
          )}
        </nav>

        {/* Footer / Collapse toggle */}
        <div className={cn(
          "border-t border-sidebar-border flex items-center",
          collapsed ? "px-2 py-3 justify-center" : "px-4 py-3 justify-between",
        )}>
          {!collapsed && (
            <AppNavLink href="/settings?tab=about" className="flex flex-col gap-0.5 text-left hover:opacity-80 transition-opacity cursor-pointer">
              <p className="text-xs font-semibold text-muted-foreground">
                v{APP_VERSION}
                {APP_VERSION_LABEL ? (
                  <span className="font-normal text-muted-foreground/60"> {APP_VERSION_LABEL}</span>
                ) : null}
                {luxUpdateAvailable ? (
                  <span className="ml-1.5 font-medium text-status-warning">update</span>
                ) : null}
              </p>
              <p className="text-xs text-muted-foreground/60">Open Source · Apache 2.0</p>
            </AppNavLink>
          )}
          {collapsed && (
            <Tooltip>
              <TooltipTrigger asChild>
                <AppNavLink href="/settings?tab=about" className="text-[10px] text-muted-foreground/50 font-mono cursor-pointer select-none hover:text-muted-foreground transition-colors">
                  v{APP_VERSION}
                  {luxUpdateAvailable ? <span className="text-status-warning"> •</span> : null}
                </AppNavLink>
              </TooltipTrigger>
              <TooltipContent side="right">
                v{APP_VERSION}
                {APP_VERSION_LABEL ? ` ${APP_VERSION_LABEL}` : ""}
                {luxUpdateAvailable ? " — update available" : ""} — Open Source · Apache 2.0
              </TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={toggle}
                className="hidden lg:flex items-center justify-center rounded-md p-1.5 text-muted-foreground
                           hover:bg-sidebar-accent hover:text-sidebar-foreground transition-colors"
                aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              >
                {collapsed
                  ? <PanelLeftOpen className="h-4 w-4" />
                  : <PanelLeftClose className="h-4 w-4" />
                }
              </button>
            </TooltipTrigger>
            <TooltipContent side={collapsed ? "right" : "top"}>
              {collapsed ? "Expand sidebar" : "Collapse sidebar"}
            </TooltipContent>
          </Tooltip>
        </div>
      </aside>
    </TooltipProvider>
  )
}
