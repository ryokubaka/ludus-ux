"use client"

import { useCallback, useEffect, useState, type FormEvent } from "react"
import { Copy, Download, Loader2, UserPlus } from "lucide-react"
import { CELL_LABEL } from "@/components/exercise/exercise-status"
import { api, errorText, exerciseApi, formatWhen } from "@/components/exercise/platform/client"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useConfirm } from "@/hooks/use-confirm"
import { PARTICIPANT_LOGIN_PAGE, type ParticipantCell } from "@/lib/exercise/platform/access-policy"
import type { AccountView, CredentialView } from "@/lib/exercise/platform/types"
import { statusBadge, type StatusKind } from "@/lib/ui/status-colors"

type Team = { id: string; name: string }
type Reply = { accounts: AccountView[]; credentials?: CredentialView[] }
type Draft = { displayName: string; cell: ParticipantCell; slotId: string | null }

const STATUS: Record<AccountView["status"], { label: string; tone: StatusKind }> = {
  active: { label: "Active", tone: "success" },
  expired: { label: "Expired", tone: "neutral" },
  disabled: { label: "Disabled", tone: "neutral" },
  locked: { label: "Locked", tone: "warning" },
  unassigned: { label: "No cell", tone: "warning" },
}
const LIFETIMES = [
  { hours: 12, label: "12 hours" },
  { hours: 24, label: "1 day" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "7 days" },
  { hours: 336, label: "14 days" },
  { hours: 720, label: "30 days" },
]

function parseTarget(value: string): Pick<Draft, "cell" | "slotId"> {
  return value === "red" || value === "white" ? { cell: value, slotId: null } : { cell: "blue", slotId: value }
}

/** `Name` or `Name, Team`. A team name, `red`, or `white` after the comma overrides the default. */
function parseRoster(text: string, teams: readonly Team[], fallback: string): { drafts: Draft[]; problems: string[] } {
  const drafts: Draft[] = []
  const problems: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const [name = "", where = ""] = line.split(/[,\t]/).map((p) => p.trim())
    if (!name) continue
    let target = fallback
    if (where) {
      const w = where.toLowerCase()
      const team = teams.find((t) => t.name.toLowerCase() === w)
      if (team) target = team.id
      else if (w === "red" || w === "white") target = w
      else {
        problems.push(`"${where}" is not a team, red, or white.`)
        continue
      }
    }
    drafts.push({ displayName: name, ...parseTarget(target) })
  }
  return { drafts, problems }
}

function csvCell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value
  return `"${safe.replace(/"/g, '""')}"`
}

function credentialsCsv(list: CredentialView[], url: string): string {
  const rows = [["Name", "Team", "Username", "Password", "Sign in", "Expires"]]
  for (const c of list) rows.push([c.displayName, c.slotName ?? CELL_LABEL[c.cell], c.username, c.password, url, new Date(c.expiresAt).toISOString()])
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n")
}

export function AccountsPanel({ exerciseId, teams, membersKey, onChanged }: { exerciseId: string; teams: Team[]; membersKey: string; onChanged: () => void }) {
  const url = exerciseApi(exerciseId, "accounts")
  const [accounts, setAccounts] = useState<AccountView[]>([])
  const [creating, setCreating] = useState(false)
  const [issued, setIssued] = useState<CredentialView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()

  const load = useCallback(async () => {
    try {
      setAccounts((await api<Reply>(url)).accounts)
    } catch (err) {
      setError(errorText(err))
    }
  }, [url])
  useEffect(() => void load(), [load, membersKey])

  async function act(method: string, body?: unknown, query = "") {
    setBusy(true)
    setError(null)
    try {
      const reply = await api<Reply>(url + query, method, body)
      setAccounts(reply.accounts)
      if (reply.credentials) setIssued(reply.credentials)
      onChanged()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const teamName = (a: AccountView) => (a.cell === "blue" ? (teams.find((t) => t.id === a.slotId)?.name ?? "No team") : a.cell ? CELL_LABEL[a.cell] : "—")

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base font-semibold">Exercise accounts</CardTitle>
          <p className="text-xs text-muted-foreground">
            Temporary sign-ins for participants without a Ludus account. They reach only this exercise, at {PARTICIPANT_LOGIN_PAGE}.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {accounts.length > 0 && (
            <select
              aria-label="Change expiry for all accounts"
              className={`${SELECT_CLASS} h-9 w-auto`}
              value=""
              disabled={busy}
              onChange={(e) => {
                const hours = Number(e.target.value)
                if (hours) void act("PATCH", { action: "expiry", accountIds: accounts.map((a) => a.id), expiresAt: Date.now() + hours * 3_600_000 })
              }}
            >
              <option value="">Set expiry for all…</option>
              {LIFETIMES.map((l) => (
                <option key={l.hours} value={l.hours}>
                  {l.label} from now
                </option>
              ))}
            </select>
          )}
          <Button type="button" size="sm" onClick={() => setCreating(true)}>
            <UserPlus /> Add accounts
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />
        {accounts.length === 0 ? (
          <p className="text-sm text-muted-foreground">No exercise accounts yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/30 text-left text-xs text-muted-foreground">
                <tr>
                  {["Name", "Username", "Team", "Status", "Expires", "Last sign-in", ""].map((h) => (
                    <th key={h} className="px-3 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {accounts.map((a) => (
                  <tr key={a.id}>
                    <td className="px-3 py-2">{a.displayName}</td>
                    <td className="px-3 py-2 font-mono text-xs">{a.username}</td>
                    <td className="px-3 py-2">{teamName(a)}</td>
                    <td className="px-3 py-2">
                      <Badge className={statusBadge(STATUS[a.status].tone)}>{STATUS[a.status].label}</Badge>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs">{formatWhen(a.expiresAt)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs">{a.lastLoginAt ? formatWhen(a.lastLoginAt) : "Never"}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      {a.cell && (
                        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => confirm(`Give ${a.displayName} a new password? They are signed out.`, () => void act("PATCH", { action: "reset_password", accountId: a.id }))}>
                          Reset password
                        </Button>
                      )}
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act("PATCH", { action: a.status === "disabled" || a.status === "locked" ? "enable" : "disable", accountId: a.id })}>
                        {a.status === "disabled" ? "Enable" : a.status === "locked" ? "Unlock" : "Disable"}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => confirm(`Delete the account of ${a.displayName}?`, () => void act("DELETE", undefined, `?accountId=${encodeURIComponent(a.id)}`))}>
                        Delete
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          {creating && (
            <CreateForm
              url={url}
              teams={teams}
              onCancel={() => setCreating(false)}
              onDone={(reply) => {
                setAccounts(reply.accounts)
                setCreating(false)
                setIssued(reply.credentials ?? null)
                onChanged()
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={issued !== null} onOpenChange={(open) => !open && setIssued(null)}>
        <DialogContent className="max-w-2xl" onInteractOutside={(e) => e.preventDefault()}>
          {issued && <IssuedList list={issued} onClose={() => setIssued(null)} />}
        </DialogContent>
      </Dialog>
    </Card>
  )
}

function CreateForm({ url, teams, onCancel, onDone }: { url: string; teams: Team[]; onCancel: () => void; onDone: (r: Reply) => void }) {
  const [mode, setMode] = useState<"names" | "count">("names")
  const [roster, setRoster] = useState("")
  const [count, setCount] = useState("4")
  const [target, setTarget] = useState(teams[0]?.id ?? "red")
  const [hours, setHours] = useState(168)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const n = Number(count)
  const parsed =
    mode === "names"
      ? parseRoster(roster, teams, target)
      : {
          drafts:
            Number.isInteger(n) && n > 0 && n <= 50
              ? teams.flatMap((t) => Array.from({ length: n }, (_, i) => ({ displayName: `${t.name} ${i + 1}`, cell: "blue" as const, slotId: t.id })))
              : [],
          problems: [] as string[],
        }

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onDone(await api<Reply>(url, "POST", { accounts: parsed.drafts, expiresAt: Date.now() + hours * 3_600_000 }))
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <form className="grid gap-4" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>Add exercise accounts</DialogTitle>
        <DialogDescription>LUX generates a password for each account and shows it once.</DialogDescription>
      </DialogHeader>
      <div className="flex gap-2">
        <Button type="button" size="sm" variant={mode === "names" ? "default" : "outline"} onClick={() => setMode("names")}>
          From names
        </Button>
        <Button type="button" size="sm" variant={mode === "count" ? "default" : "outline"} disabled={teams.length === 0} onClick={() => setMode("count")}>
          Numbered per team
        </Button>
      </div>
      {mode === "names" ? (
        <>
          <div className="space-y-2">
            <Label htmlFor="acct-roster">Names, one per line</Label>
            <Textarea id="acct-roster" rows={6} value={roster} onChange={(e) => setRoster(e.target.value)} placeholder={`Alex Kim\nSam Ortiz, ${teams[0]?.name ?? "red"}\nJo Lee, white`} />
            <p className="text-xs text-muted-foreground">Add a comma and a team name, red, or white to place someone elsewhere.</p>
            {parsed.problems.slice(0, 3).map((p) => (
              <p key={p} className="text-sm text-destructive">
                {p}
              </p>
            ))}
          </div>
          <div className="space-y-2">
            <Label htmlFor="acct-target">Default team</Label>
            <select id="acct-target" className={SELECT_CLASS} value={target} onChange={(e) => setTarget(e.target.value)}>
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
              <option value="red">Red cell</option>
              <option value="white">White cell</option>
            </select>
          </div>
        </>
      ) : (
        <div className="space-y-2">
          <Label htmlFor="acct-count">Accounts per team</Label>
          <Input id="acct-count" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} />
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor="acct-expiry">Expires after</Label>
        <select id="acct-expiry" className={SELECT_CLASS} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          {LIFETIMES.map((l) => (
            <option key={l.hours} value={l.hours}>
              {l.label}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter className="gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || parsed.drafts.length === 0 || parsed.problems.length > 0}>
          {busy && <Loader2 className="animate-spin" />} Create {parsed.drafts.length || ""} {parsed.drafts.length === 1 ? "account" : "accounts"}
        </Button>
      </DialogFooter>
    </form>
  )
}

function IssuedList({ list, onClose }: { list: CredentialView[]; onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const signIn = `${window.location.origin}${PARTICIPANT_LOGIN_PAGE}`

  function download() {
    const href = URL.createObjectURL(new Blob([credentialsCsv(list, signIn)], { type: "text/csv" }))
    const a = document.createElement("a")
    a.href = href
    a.download = "exercise-accounts.csv"
    a.click()
    URL.revokeObjectURL(href)
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Hand out these sign-ins</DialogTitle>
        <DialogDescription>Passwords are shown only now. Participants sign in at {signIn}.</DialogDescription>
      </DialogHeader>
      <div className="max-h-80 overflow-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <tbody className="divide-y divide-border">
            {list.map((c) => (
              <tr key={c.username} data-testid="issued-credential">
                <td className="px-3 py-2">
                  {c.displayName}
                  <span className="block text-xs text-muted-foreground">{c.slotName ?? CELL_LABEL[c.cell]}</span>
                </td>
                <td className="px-3 py-2 font-mono text-xs">{c.username}</td>
                <td className="px-3 py-2 font-mono text-xs">{c.password}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            void navigator.clipboard
              .writeText([signIn, ...list.map((c) => `${c.displayName}\t${c.username}\t${c.password}`)].join("\n"))
              .then(() => setCopied(true))
              .catch(() => null)
          }
        >
          <Copy /> {copied ? "Copied" : "Copy"}
        </Button>
        <Button type="button" variant="outline" onClick={download}>
          <Download /> Download CSV
        </Button>
        <Button type="button" onClick={onClose}>
          Done
        </Button>
      </DialogFooter>
    </>
  )
}
