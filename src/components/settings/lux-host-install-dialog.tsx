"use client"

import { useEffect, useState } from "react"
import { Copy, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useToast } from "@/hooks/use-toast"

export interface LuxHostInstallDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Target non-root Linux account for `/etc/sudoers.d/lux-host`. */
  sshUser: string
  installing: boolean
  /** Optional custom submit gate (e.g. Auth's `canSubmitLuxHostInstall`). */
  canSubmit?: (rootPassword: string) => boolean
  /** Called with the one-time root SSH password. Return true to close and reset the dialog. */
  onInstallWithRootPassword: (rootPassword: string) => Promise<boolean>
  /** Default radio option when opened. */
  defaultMode?: "shell" | "ssh"
}

/**
 * Shared dialog for installing or reinstalling `/usr/local/sbin/lux-host` and
 * `/etc/sudoers.d/lux-host` for a non-root SSH account.
 * Used by both Settings → Auth (draft credentials) and Settings → Host Tools (saved settings).
 */
export function LuxHostInstallDialog({
  open,
  onOpenChange,
  sshUser,
  installing,
  canSubmit,
  onInstallWithRootPassword,
  defaultMode = "shell",
}: LuxHostInstallDialogProps) {
  const { toast } = useToast()
  const [mode, setMode] = useState<"shell" | "ssh">(defaultMode)
  const [rootPassword, setRootPassword] = useState("")
  const [manual, setManual] = useState({ command: "", error: "" })

  const trimmedUser = sshUser.trim()

  useEffect(() => {
    if (!open) return
    setMode(defaultMode)
  }, [open, defaultMode])

  useEffect(() => {
    if (!open) return
    if (!trimmedUser || trimmedUser === "root") {
      setManual({
        command: "",
        error: "SSH user must be a plain Linux username other than root",
      })
      return
    }
    const ctrl = new AbortController()
    void (async () => {
      try {
        const res = await fetch(`/api/settings/lux-host-command?user=${encodeURIComponent(trimmedUser)}`, {
          signal: ctrl.signal,
        })
        const body = (await res.json().catch(() => ({}))) as { command?: string; error?: string }
        if (!res.ok) {
          setManual({ command: "", error: body.error || "Could not build the install command" })
          return
        }
        setManual({ command: body.command || "", error: "" })
      } catch (err) {
        if (ctrl.signal.aborted) return
        setManual({
          command: "",
          error: err instanceof Error ? err.message : "Could not build the install command",
        })
      }
    })()
    return () => ctrl.abort()
  }, [open, trimmedUser])

  const handleClose = (nextOpen: boolean) => {
    if (installing) return
    onOpenChange(nextOpen)
    if (!nextOpen) {
      setRootPassword("")
      setMode(defaultMode)
    }
  }

  const handleCopy = async () => {
    if (!manual.command) return
    try {
      await navigator.clipboard.writeText(manual.command)
      toast({ title: "Copied", description: "Paste it into a root shell on the Ludus host and run it." })
    } catch {
      toast({ variant: "destructive", title: "Copy failed" })
    }
  }

  const handleSubmit = async () => {
    const ok = await onInstallWithRootPassword(rootPassword)
    if (ok) {
      setRootPassword("")
      setMode(defaultMode)
      onOpenChange(false)
    }
  }

  const submitAllowed = canSubmit
    ? canSubmit(rootPassword)
    : !installing && rootPassword.trim().length > 0

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-h-[90vh] w-[calc(100%-2rem)] max-w-lg overflow-x-hidden overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Install lux-host for {trimmedUser || "this account"}?</DialogTitle>
          <DialogDescription className="break-words">
            This writes the helper and a sudoers rule for that helper only. It does not grant every sudo command.
          </DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1.5 break-words pl-5 text-sm text-muted-foreground">
          <li>
            <span className="font-mono">/usr/local/sbin/lux-host</span> runs a fixed list of host operations as root. It does not run a shell.
          </li>
          <li>
            <span className="font-mono">/etc/sudoers.d/lux-host</span> lets {trimmedUser || "this user"} run that helper with <span className="font-mono">sudo -n</span>.
          </li>
          <li>Other sudo commands still ask for a password. The helper cannot replace itself without the update key.</li>
        </ul>
        <div role="radiogroup" aria-label="How to install lux-host" className="grid grid-cols-2 gap-2">
          <Button
            type="button"
            role="radio"
            aria-checked={mode === "shell"}
            variant={mode === "shell" ? "secondary" : "outline"}
            className="h-auto flex-col items-start gap-0.5 whitespace-normal px-3 py-2 text-left"
            onClick={() => setMode("shell")}
          >
            <span className="text-sm font-medium">Run as root</span>
            <span className="text-xs font-normal text-muted-foreground">Paste one command in a root shell.</span>
          </Button>
          <Button
            type="button"
            role="radio"
            aria-checked={mode === "ssh"}
            variant={mode === "ssh" ? "secondary" : "outline"}
            className="h-auto flex-col items-start gap-0.5 whitespace-normal px-3 py-2 text-left"
            onClick={() => setMode("ssh")}
          >
            <span className="text-sm font-medium">Root SSH password</span>
            <span className="text-xs font-normal text-muted-foreground">Also sets up the update key.</span>
          </Button>
        </div>
        {mode === "shell" ? (
          <div className="min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium">Root shell command</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0 gap-1.5"
                onClick={() => { void handleCopy() }}
                disabled={!manual.command}
              >
                <Copy className="h-3.5 w-3.5" />
                Copy
              </Button>
            </div>
            <p className="text-xs text-muted-foreground break-words">
              Paste this into a root shell on the Ludus host and run it. This writes the helper and sudoers rule only (it does not write <span className="font-mono">/etc/lux-host.update-key</span> for automatic updates or custom plugin sources).
            </p>
            {manual.error ? (
              <p className="text-xs text-destructive">{manual.error}</p>
            ) : (
              <pre className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-foreground">
                {manual.command}
              </pre>
            )}
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor="lux-host-root-password">Root password</Label>
            <Input
              id="lux-host-root-password"
              type="password"
              value={rootPassword}
              onChange={(e) => setRootPassword(e.target.value)}
              className="font-mono text-xs"
              placeholder="Ludus host root password"
              autoComplete="off"
            />
            <p className="text-xs text-muted-foreground break-words">
              LUX logs in as root over SSH, writes the helper, the sudoers rule, and <span className="font-mono">/etc/lux-host.update-key</span>, and drops the password.
            </p>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => handleClose(false)} disabled={installing}>
            Cancel
          </Button>
          {mode === "ssh" && (
            <Button onClick={() => { void handleSubmit() }} disabled={!submitAllowed}>
              {installing && <Loader2 className="h-4 w-4 animate-spin" />}
              Install
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
