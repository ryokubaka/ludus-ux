"use client"

import { useMemo, useState, type DragEvent } from "react"
import { GripVertical, Loader2, MoreVertical } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/core/utils"
import type { ExerciseCell } from "@/lib/exercise/types"

export interface CellBoardUser {
  username: string
  displayName?: string
  isAdmin?: boolean
}

export interface CellBoardTeam {
  id: string
  name: string
}

export interface CellBoardMember {
  username: string
  cell: ExerciseCell
  /** The blue team. For other cells, null means every team. */
  slotId: string | null
  displayName?: string
}

/** Where a user goes. Null takes the user out of the exercise. */
export type CellBoardTarget = { cell: ExerciseCell; slotId: string | null } | null

interface CellBoardProps {
  users: readonly CellBoardUser[]
  members: readonly CellBoardMember[]
  teams: readonly CellBoardTeam[]
  /** Set when the person may only manage one team. */
  lockedTeamId?: string | null
  /** Usernames whose change is being saved. */
  pending?: ReadonlySet<string>
  onMove: (username: string, target: CellBoardTarget) => void
}

interface Column {
  key: string
  title: string
  hint: string
  target: CellBoardTarget
  /** Shows people but takes none. */
  readOnly?: boolean
  people: Array<{ user: CellBoardUser; member: CellBoardMember | null }>
}

const SEARCH_FROM = 9

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * Users as chips, cells as columns. Drag a chip to a column, or use the chip's menu, which also
 * works from the keyboard and on a touch screen.
 */
export function CellBoard({ users, members, teams, lockedTeamId = null, pending, onMove }: CellBoardProps) {
  const [dragging, setDragging] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [query, setQuery] = useState("")

  const columns = useMemo<Column[]>(() => {
    const userFor = ({ username, displayName }: CellBoardMember): CellBoardUser =>
      users.find((u) => sameName(u.username, username)) ?? { username, displayName }
    const inCell = (match: (m: CellBoardMember) => boolean) =>
      members.filter(match).map((member) => ({ user: userFor(member), member }))
    const others: Array<{ cell: ExerciseCell; title: string; hint: string }> = [
      { cell: "red", title: "Red cell", hint: "Runs attacks from the red VMs" },
      { cell: "white", title: "White cell", hint: "Approves attacks, watches consoles, grades" },
      { cell: "control", title: "Exercise control", hint: "Runs the clock, users, and scenario" },
    ]
    const withoutTeam = inCell((m) => m.cell === "blue" && !teams.some((t) => t.id === m.slotId))
    return [
      {
        key: "none",
        title: "Not assigned",
        hint: "No access to this exercise",
        target: null,
        people: users
          .filter((u) => !members.some((m) => sameName(m.username, u.username)))
          .map((user) => ({ user, member: null })),
      },
      ...teams.map((team) => ({
        key: `blue:${team.id}`,
        title: team.name,
        hint: "Defends this team's VMs",
        target: { cell: "blue" as const, slotId: team.id },
        people: inCell((m) => m.cell === "blue" && m.slotId === team.id),
      })),
      ...(withoutTeam.length > 0
        ? [
            {
              key: "blue:none",
              title: "Blue, no team",
              hint: "Sees no VMs until moved to a team",
              target: { cell: "blue" as const, slotId: null },
              readOnly: true,
              people: withoutTeam,
            },
          ]
        : []),
      ...others.map(({ cell, title, hint }) => ({
        key: cell,
        title,
        hint,
        target: { cell, slotId: lockedTeamId },
        people: inCell((m) => m.cell === cell),
      })),
    ]
  }, [users, members, teams, lockedTeamId])

  const allowed = (column: Column) =>
    !column.readOnly && (!lockedTeamId || column.target === null || column.target.slotId === lockedTeamId)
  const columnOf = (username: string) =>
    columns.find((c) => c.people.some((p) => sameName(p.user.username, username)))?.key ?? "none"

  function drop(event: DragEvent, column: Column) {
    event.preventDefault()
    const username = dragging ?? event.dataTransfer.getData("text/plain")
    setOver(null)
    setDragging(null)
    if (!username || !allowed(column) || columnOf(username) === column.key) return
    if (!columns.some((c) => c.people.some((p) => sameName(p.user.username, username)))) return
    onMove(username, column.target)
  }

  const needle = query.trim().toLowerCase()

  const assignedAdmins = columns.filter((c) => c.target !== null).flatMap((c) => c.people.filter((p) => p.user.isAdmin).map((p) => p.user.displayName ?? p.user.username))

  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {assignedAdmins.length > 0 && (
        <p role="status" className="rounded-md border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-sm sm:col-span-2 xl:col-span-4">
          {assignedAdmins.join(", ")} {assignedAdmins.length === 1 ? "is a LUX admin" : "are LUX admins"}. Admins always see everything, so a cell assignment has no effect on them.
        </p>
      )}
      {columns.map((column) => {
        const isSource = dragging !== null && columnOf(dragging) === column.key
        const canDrop = dragging !== null && !isSource && allowed(column)
        const searchable = column.target === null && column.people.length >= SEARCH_FROM
        const people =
          searchable && needle
            ? column.people.filter(
                ({ user }) =>
                  user.username.toLowerCase().includes(needle) || user.displayName?.toLowerCase().includes(needle),
              )
            : column.people
        return (
          <section
            key={column.key}
            aria-label={column.title}
            data-cell-column={column.key}
            onDragOver={(event) => {
              if (!canDrop) return
              event.preventDefault()
              event.dataTransfer.dropEffect = "move"
              if (over !== column.key) setOver(column.key)
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null)
            }}
            onDrop={(event) => drop(event, column)}
            className={cn(
              "flex min-h-32 flex-col gap-2 rounded-md border p-3 transition-colors",
              column.target === null ? "border-dashed border-border bg-background" : "border-border bg-muted/20",
              column.target === null && "sm:col-span-2 xl:col-span-4 xl:min-h-0",
              canDrop && "border-primary/60",
              canDrop && over === column.key && "border-primary bg-accent",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold">{column.title}</h3>
                <p className="text-xs text-muted-foreground">{column.hint}</p>
              </div>
              {searchable && (
                <Input
                  aria-label="Find a user"
                  className="h-8 w-44"
                  placeholder="Find a user"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              )}
            </div>
            {people.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {canDrop
                  ? column.target === null
                    ? "Drop to remove from the exercise"
                    : "Drop here"
                  : column.target === null
                    ? needle
                      ? "No user matches."
                      : users.length === 0
                        ? "Move a user here to remove them."
                        : "Everyone is assigned."
                    : "Nobody yet"}
              </p>
            ) : (
              <ul className={cn("flex gap-1.5", column.target === null ? "flex-wrap" : "flex-col")}>
                {people.map(({ user, member }) => (
                  <UserChip
                    key={user.username}
                    user={user}
                    member={member}
                    columnKey={column.key}
                    columns={columns.filter(allowed)}
                    teams={teams}
                    scopable={!lockedTeamId && teams.length > 1}
                    saving={pending?.has(user.username.toLowerCase()) ?? false}
                    dragging={dragging !== null && sameName(dragging, user.username)}
                    onDragStart={(event) => {
                      event.dataTransfer.setData("text/plain", user.username)
                      event.dataTransfer.effectAllowed = "move"
                      setDragging(user.username)
                    }}
                    onDragEnd={() => {
                      setDragging(null)
                      setOver(null)
                    }}
                    onMove={onMove}
                  />
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}

function UserChip({
  user,
  member,
  columnKey,
  columns,
  teams,
  scopable,
  saving,
  dragging,
  onDragStart,
  onDragEnd,
  onMove,
}: {
  user: CellBoardUser
  member: CellBoardMember | null
  columnKey: string
  columns: readonly Column[]
  teams: readonly CellBoardTeam[]
  scopable: boolean
  saving: boolean
  dragging: boolean
  onDragStart: (event: DragEvent) => void
  onDragEnd: () => void
  onMove: CellBoardProps["onMove"]
}) {
  const scopedTeam = member && member.cell !== "blue" ? teams.find((t) => t.id === member.slotId) : undefined
  const note = [user.isAdmin ? "admin" : null, scopedTeam ? `${scopedTeam.name} only` : null].filter(Boolean).join(", ")
  return (
    <li
      draggable={!saving}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      data-cell-user={user.username}
      className={cn(
        "flex cursor-grab items-center gap-1.5 rounded-md border border-border bg-card py-0.5 pl-1.5 pr-0.5 text-sm active:cursor-grabbing",
        dragging && "opacity-50",
        saving && "cursor-default",
      )}
    >
      <GripVertical aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate" title={user.displayName ?? user.username}>
        {user.displayName ?? user.username}
        {note && <span className="ml-1.5 text-xs text-muted-foreground">{note}</span>}
      </span>
      {saving ? (
        <Loader2 aria-label="Saving" className="mx-1.5 h-3.5 w-3.5 animate-spin text-muted-foreground" />
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" className="h-7 w-7" aria-label={`Move ${user.username}`}>
              <MoreVertical />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Move to</DropdownMenuLabel>
            {columns
              .filter((c) => c.key !== columnKey && c.target !== null)
              .map((c) => (
                <DropdownMenuItem key={c.key} onSelect={() => onMove(user.username, c.target)}>
                  {c.title}
                </DropdownMenuItem>
              ))}
            {member && member.cell !== "blue" && scopable && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Works with</DropdownMenuLabel>
                {[{ id: null as string | null, name: "All teams" }, ...teams].map((team) => (
                  <DropdownMenuItem
                    key={team.id ?? "all"}
                    disabled={member.slotId === team.id}
                    onSelect={() => onMove(user.username, { cell: member.cell, slotId: team.id })}
                  >
                    {team.id === null ? team.name : `${team.name} only`}
                  </DropdownMenuItem>
                ))}
              </>
            )}
            {member && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => onMove(user.username, null)}>Remove from exercise</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  )
}
