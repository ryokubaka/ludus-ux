"use client"

import { useState, type FormEvent, type ReactNode } from "react"
import { Eye, EyeOff, Loader2, Terminal } from "lucide-react"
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

interface ImpersonateDialogProps {
  title: ReactNode
  description: ReactNode
  /** Whose key is being asked for. */
  displayName: string
  submitLabel: string
  /** Starts the impersonation. A rejection is shown under the field and the dialog stays open. */
  onSubmit: (apiKey: string) => Promise<void>
  onClose: () => void
}

/**
 * Asks an admin for another user's Ludus API key. Mount it only while it is
 * needed, so the typed key does not outlive the dialog.
 */
export function ImpersonateDialog({
  title,
  description,
  displayName,
  submitLabel,
  onSubmit,
  onClose,
}: ImpersonateDialogProps) {
  const [apiKey, setApiKey] = useState("")
  const [showKey, setShowKey] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const key = apiKey.trim()
    if (!key || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await onSubmit(key)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start impersonation")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose() }}>
      <DialogContent className="max-w-md">
        <form onSubmit={handleSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Terminal className="h-4 w-4 shrink-0 text-primary" />
              <span>{title}</span>
            </DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="users-impersonate-apikey">{displayName}&apos;s Ludus API key</Label>
            <div className="flex gap-2">
              <Input
                id="users-impersonate-apikey"
                type={showKey ? "text" : "password"}
                autoComplete="off"
                className="flex-1 font-mono"
                value={apiKey}
                onChange={(e) => { setApiKey(e.target.value); setError(null) }}
                aria-invalid={!!error}
                aria-describedby={error ? "users-impersonate-apikey-error" : "users-impersonate-apikey-help"}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={showKey ? "Hide API key" : "Show API key"}
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
            </div>
            {error && (
              <p id="users-impersonate-apikey-error" role="alert" className="text-sm text-destructive">{error}</p>
            )}
            <p id="users-impersonate-apikey-help" className="text-xs text-muted-foreground">
              It is <code>LUDUS_API_KEY</code> in their <code>~/.bashrc</code>. You can also reset it on the Users page.
            </p>
          </div>
          <DialogFooter className="gap-2 sm:space-x-0">
            <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
            <Button type="submit" disabled={!apiKey.trim() || submitting}>
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
