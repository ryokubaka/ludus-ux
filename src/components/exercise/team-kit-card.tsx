"use client"

import { useEffect, useState } from "react"
import { ChevronDown, ChevronRight, Copy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useToast } from "@/hooks/use-toast"
import type { TeamKit } from "@/lib/exercise/team-kit"

function Copyable({ value, label }: { value: string; label: string }) {
  const { toast } = useToast()
  return (
    <button
      type="button"
      title={`Copy ${label}`}
      aria-label={`Copy ${label} ${value}`}
      className="group inline-flex items-center gap-1.5 rounded px-1 font-mono text-xs hover:bg-accent"
      onClick={() =>
        navigator.clipboard?.writeText(value).then(
          () => toast({ title: `Copied ${label}` }),
          () => toast({ title: `Could not copy ${label}`, variant: "destructive" }),
        )
      }
    >
      {value}
      <Copy className="h-3 w-3 text-muted-foreground" />
    </button>
  )
}

/** Where a team's tools are and how to sign in. */
export function TeamKitCard({ exerciseId, slotId, defaultOpen }: { exerciseId: string; slotId: string; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const [reveal, setReveal] = useState(false)
  const [kit, setKit] = useState<TeamKit | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!open || kit) return
    let stale = false
    fetch(`/api/exercise/${encodeURIComponent(exerciseId)}/team-kit?slotId=${encodeURIComponent(slotId)}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error())))
      .then((data: { kit: TeamKit }) => !stale && setKit(data.kit))
      .catch(() => !stale && setFailed(true))
    return () => {
      stale = true
    }
  }, [open, kit, exerciseId, slotId])

  const secret = (value: string | null, label: string) =>
    !value ? <span className="text-muted-foreground">—</span> : reveal ? <Copyable value={value} label={label} /> : <span className="px-1 font-mono text-xs text-muted-foreground">••••••••</span>

  return (
    <section className="rounded-md border border-border" aria-label="Tools and accounts">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button type="button" aria-expanded={open} className="flex items-center gap-1.5 text-sm font-medium" onClick={() => setOpen(!open)}>
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          Tools and accounts
          {kit?.domain && <span className="font-mono text-xs font-normal text-muted-foreground">{kit.domain}</span>}
        </button>
        {open && kit && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setReveal(!reveal)}>
            {reveal ? "Hide passwords" : "Show passwords"}
          </Button>
        )}
      </div>
      {open && (
        <div className="space-y-4 border-t border-border px-3 py-3 text-sm">
          {failed ? (
            <p className="text-muted-foreground">Could not load the tools and accounts.</p>
          ) : !kit ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : (
            <>
              {kit.tools.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-left" aria-label="Tools">
                    <thead className="text-xs text-muted-foreground">
                      <tr>
                        <th className="pb-1 pr-4 font-medium">Tool</th>
                        <th className="pb-1 pr-4 font-medium">Address</th>
                        <th className="pb-1 pr-4 font-medium">Username</th>
                        <th className="pb-1 font-medium">Password</th>
                      </tr>
                    </thead>
                    <tbody>
                      {kit.tools.map((t) => (
                        <tr key={t.url}>
                          <td className="py-1 pr-4">{t.name}</td>
                          <td className="py-1 pr-4"><Copyable value={t.url} label={`${t.name} address`} /></td>
                          <td className="py-1 pr-4">{t.username ? <Copyable value={t.username} label={`${t.name} username`} /> : <span className="text-muted-foreground">No sign-in</span>}</td>
                          <td className="py-1">{secret(t.password, `${t.name} password`)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="mt-1 text-xs text-muted-foreground">Open these addresses in a browser inside your analyst VM.</p>
                </div>
              )}
              {kit.accounts.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-left" aria-label="Accounts">
                    <thead className="text-xs text-muted-foreground">
                      <tr>
                        <th className="pb-1 pr-4 font-medium">Account</th>
                        <th className="pb-1 pr-4 font-medium">Username</th>
                        <th className="pb-1 pr-4 font-medium">Password</th>
                        <th className="pb-1 font-medium">Works on</th>
                      </tr>
                    </thead>
                    <tbody>
                      {kit.accounts.map((a) => (
                        <tr key={a.label}>
                          <td className="py-1 pr-4">{a.label}</td>
                          <td className="py-1 pr-4"><Copyable value={a.username} label={`${a.label} username`} /></td>
                          <td className="py-1 pr-4">{secret(a.password, `${a.label} password`)}</td>
                          <td className="py-1 text-xs text-muted-foreground">{a.scope}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {kit.tools.length + kit.accounts.length === 0 && <p className="text-muted-foreground">No tools or accounts are listed for this range.</p>}
            </>
          )}
        </div>
      )}
    </section>
  )
}
