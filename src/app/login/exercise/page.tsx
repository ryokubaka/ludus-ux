"use client"

import { useEffect, useState, type FormEvent } from "react"
import { AlertTriangle, ArrowRight, Loader2, Shield } from "lucide-react"
import { reloadInto } from "@/components/exercise/platform/client"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { PARTICIPANT_LOGIN_API, PARTICIPANT_SESSION_API } from "@/lib/exercise/platform/access-policy"

export default function ExerciseLoginPage() {
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    setReady(true)
    if (new URLSearchParams(window.location.search).has("ended")) setError("Your exercise session ended. Sign in again.")
    // Clears a stale cookie.
    void fetch(PARTICIPANT_SESSION_API, { cache: "no-store" }).catch(() => null)
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // Read from the form so values filled in before hydration count.
    const form = new FormData(event.currentTarget)
    const username = String(form.get("username") ?? "")
    const password = String(form.get("password") ?? "")
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(PARTICIPANT_LOGIN_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; exerciseId?: string }
      if (!res.ok) {
        setError(data.error || "Sign-in failed.")
        setLoading(false)
        return
      }
      reloadInto(`/exercise?exerciseId=${encodeURIComponent(data.exerciseId ?? "")}`)
    } catch {
      setError("Network error")
      setLoading(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-md">
        <div className="mb-8 flex flex-col items-center">
          <div className="glow-cyan mb-4 flex h-14 w-14 items-center justify-center rounded-xl border border-primary/30 bg-primary/20">
            <Shield className="h-7 w-7 text-primary" />
          </div>
          <h1 className="text-gradient text-2xl font-bold">Ludus UX</h1>
          <p className="mt-1 text-sm text-muted-foreground">Cyber training exercise</p>
        </div>
        <Card className="border-border/60 shadow-2xl shadow-black/40">
          <CardHeader className="pb-4">
            <CardTitle className="text-lg">Exercise sign in</CardTitle>
            <CardDescription>Use the username and password your exercise staff gave you.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={submit} className="space-y-4">
              {error && (
                <Alert variant="destructive">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="ex-username">Username</Label>
                <Input id="ex-username" name="username" required autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="ex.name" autoFocus />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ex-password">Password</Label>
                <Input id="ex-password" name="password" required type="password" autoComplete="current-password" />
              </div>
              <Button type="submit" className="w-full" disabled={loading || !ready}>
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />} Sign in
              </Button>
            </form>
          </CardContent>
        </Card>
        <p className="mt-4 text-center text-xs text-muted-foreground">
          <a href="/login" className="underline">
            Sign in with a Ludus account
          </a>
        </p>
      </div>
    </div>
  )
}
