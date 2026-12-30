"use client"

import { useState } from "react"
import { ArrowLeftRight, ChevronDown, Copy, Loader2, Network, Plug, Router, ShieldCheck, Unplug } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import type {
  ExerciseGateway,
  ExerciseGatewayKind,
  ExerciseGatewayProposal,
  ExerciseGatewayWork,
} from "@/lib/exercise/types"
import { statusBadge, statusSurface, type StatusKind } from "@/lib/ui/status-colors"

export interface GatewayBridgeCardProps {
  gateways: ExerciseGateway[]
  work: ExerciseGatewayWork[]
  proposals: ExerciseGatewayProposal[]
  isAdmin: boolean
  canControl: boolean
  busy: string | null
  createdToken: string | null
  onDismissToken: () => void
  onRegisterGateway: (name: string) => Promise<void>
  onToggleGateway: (gatewayId: string, action: "unplug" | "replug") => Promise<void>
  onDecideProposal: (proposalId: string, action: "accept" | "reject") => Promise<void>
}

const KIND_LABEL: Record<ExerciseGatewayKind, string> = {
  scenario: "Scenario",
  inject: "Notification",
  ability: "Ability",
}

const PROPOSAL_TONE: Record<ExerciseGatewayProposal["status"], StatusKind> = {
  pending: "warning",
  accepted: "success",
  rejected: "neutral",
}

const PROPOSAL_LABEL: Record<ExerciseGatewayProposal["status"], string> = {
  pending: "Pending",
  accepted: "Accepted",
  rejected: "Rejected",
}

const WORK_LABEL: Record<ExerciseGatewayWork["status"], string> = {
  queued: "Queued",
  pulled: "Pulled",
  completed: "Completed",
  cancelled: "Cancelled",
}

const WORK_TONE: Record<ExerciseGatewayWork["status"], StatusKind> = {
  queued: "warning",
  pulled: "info",
  completed: "success",
  cancelled: "neutral",
}

const BRIDGE_STEPS = [
  {
    icon: Network,
    title: "Isolated range",
    text: "The range VMs stay air-gapped. They get no internet access from the bridge.",
  },
  {
    icon: Router,
    title: "Gateway mini PC",
    text: "A separate machine that can reach outside sources. It asks LUX for approved work and sends back proposals.",
  },
  {
    icon: ShieldCheck,
    title: "LUX Control",
    text: "Proposals wait in this inbox. Nothing is used until someone accepts it here.",
  },
] as const

const QUICKSTART = `export LUX_URL="https://<your-lux-host>"
export GATEWAY_TOKEN="<token shown when the gateway was registered>"

# Pull queued work. Each item is handed out once.
curl -X POST "$LUX_URL/api/exercise/gateway/pull" \\
  -H "Authorization: Bearer $GATEWAY_TOKEN"

# Send a proposal. kind is scenario, inject (a notification), or ability.
curl -X POST "$LUX_URL/api/exercise/gateway/proposals" \\
  -H "Authorization: Bearer $GATEWAY_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{
    "kind": "inject",
    "exerciseId": "<exercise id>",
    "title": "Helpdesk ticket",
    "summary": "Why this is proposed",
    "payloadText": "Message the team reads"
  }'`

/** What Accept does, by proposal kind. Mirrors `decideGatewayProposal`. */
function acceptOutcome(proposal: ExerciseGatewayProposal): string {
  if (proposal.kind === "scenario") return "Accept saves this as a scenario version in review."
  if (proposal.kind === "inject") {
    return proposal.exerciseId
      ? "Accept adds this as a notification for the blue team."
      : "This proposal names no exercise, so Accept only marks it accepted."
  }
  return "Accept marks this as accepted. It does not run the ability."
}

export function GatewayBridgeCard({
  gateways,
  work,
  proposals,
  isAdmin,
  canControl,
  busy,
  createdToken,
  onDismissToken,
  onRegisterGateway,
  onToggleGateway,
  onDecideProposal,
}: GatewayBridgeCardProps) {
  // Null follows the suggested name until the person types one.
  const [typedName, setTypedName] = useState<string | null>(null)
  const [showApi, setShowApi] = useState(false)
  const [copied, setCopied] = useState<{ id: "token" | "api"; ok: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const name = typedName ?? `unit-gateway-${String(gateways.length + 1).padStart(2, "0")}`
  const gatewayName = (id: string) => gateways.find((g) => g.id === id)?.name ?? "Unknown gateway"
  const pending = proposals.filter((p) => p.status === "pending")
  const decided = proposals.filter((p) => p.status !== "pending")
  const canDecide = isAdmin || canControl

  async function run(action: () => Promise<void>) {
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : "That action failed.")
    }
  }

  async function copy(id: "token" | "api", text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied({ id, ok: true })
    } catch {
      setCopied({ id, ok: false })
    }
  }

  function copyLabel(id: "token" | "api", label: string): string {
    if (copied?.id !== id) return label
    return copied.ok ? "Copied" : "Copy failed. Select the text instead."
  }

  function renderProposal(proposal: ExerciseGatewayProposal) {
    return (
      <li key={proposal.id} className="space-y-2 rounded-md border border-border p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{proposal.title}</span>
              <Badge variant="outline">{KIND_LABEL[proposal.kind]}</Badge>
              <Badge className={statusBadge(PROPOSAL_TONE[proposal.status])}>{PROPOSAL_LABEL[proposal.status]}</Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              From {gatewayName(proposal.gatewayId)}, submitted {formatActionDateTime(proposal.submittedAt)}
              {proposal.decidedAt !== null &&
                `. ${PROPOSAL_LABEL[proposal.status]} ${formatActionDateTime(proposal.decidedAt)}${proposal.decidedBy ? ` by ${proposal.decidedBy}` : ""}`}
            </p>
          </div>
          {proposal.status === "pending" && canDecide && (
            <div className="flex gap-1.5">
              <Button type="button" size="sm" disabled={busy !== null} onClick={() => void run(() => onDecideProposal(proposal.id, "accept"))}>
                Accept
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => void run(() => onDecideProposal(proposal.id, "reject"))}
              >
                Reject
              </Button>
            </div>
          )}
        </div>
        {proposal.summary && <p className="whitespace-pre-line text-sm">{proposal.summary}</p>}
        {proposal.decisionNote && <p className="text-xs text-muted-foreground">Note: {proposal.decisionNote}</p>}
        {proposal.status === "pending" && canDecide && (
          <p className="text-xs text-muted-foreground">{acceptOutcome(proposal)}</p>
        )}
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Show content</summary>
          <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/30 p-3 font-mono">
            {proposal.payloadText}
          </pre>
        </details>
      </li>
    )
  }

  return (
    <Card>
      <CardHeader className="space-y-1">
        <CardTitle className="text-base font-semibold">Gateway Bridge</CardTitle>
        <p className="text-xs text-muted-foreground">
          One controlled inbox between an isolated range and the outside.
        </p>
      </CardHeader>
      <CardContent className="space-y-6 text-sm">
        <section className="space-y-3 rounded-md border border-border bg-muted/30 p-4">
          <h3 className="text-sm font-semibold">What is the Gateway Bridge?</h3>
          <ol className="grid gap-3 md:grid-cols-[1fr_auto_1fr_auto_1fr] md:items-center">
            {BRIDGE_STEPS.map((item, idx) => (
              <li key={item.title} className="contents">
                {idx > 0 && <ArrowLeftRight aria-hidden className="mx-auto hidden h-4 w-4 text-muted-foreground md:block" />}
                <div className="h-full space-y-1 rounded-md border border-border bg-card p-3">
                  <p className="flex items-center gap-2 font-medium">
                    <item.icon aria-hidden className="h-4 w-4 shrink-0 text-primary" />
                    {idx + 1}. {item.title}
                  </p>
                  <p className="text-xs text-muted-foreground">{item.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="text-xs text-muted-foreground">
            Use it to bring new scenarios, notifications, and Caldera abilities into an exercise without connecting the range to the internet. Each gateway has its own token, an hourly proposal limit, and a size limit. Unplug blocks a gateway at once. LUX refuses its token until you replug it.
          </p>
          <Button type="button" size="sm" variant="ghost" aria-expanded={showApi} onClick={() => setShowApi((v) => !v)}>
            <ChevronDown className={cn("transition-transform", !showApi && "-rotate-90")} /> API / Quickstart
          </Button>
          {showApi && (
            <div className="space-y-3">
              <ul className="space-y-1 text-xs">
                <li>
                  <code className="font-mono">POST /api/exercise/gateway/pull</code> returns up to 10 queued work items and marks them pulled.
                </li>
                <li>
                  <code className="font-mono">POST /api/exercise/gateway/proposals</code> puts one proposal in this inbox.
                </li>
                <li>
                  Both need <code className="font-mono">Authorization: Bearer &lt;token&gt;</code>. An unplugged gateway gets a 403.
                </li>
              </ul>
              <pre className="overflow-x-auto rounded-md border border-border bg-background p-3 font-mono text-xs">{QUICKSTART}</pre>
              <Button type="button" size="sm" variant="outline" onClick={() => void copy("api", QUICKSTART)}>
                <Copy /> {copyLabel("api", "Copy example")}
              </Button>
            </div>
          )}
        </section>

        {error && (
          <div role="alert" className={cn("rounded-md border px-3 py-2", statusSurface("error"), "text-foreground")}>
            {error}
          </div>
        )}

        {createdToken && (
          <div className={cn("space-y-3 rounded-md border p-4", statusSurface("warning"), "text-foreground")}>
            <div>
              <p className="font-medium">Copy this gateway token now</p>
              <p className="text-xs text-muted-foreground">
                LUX shows it once and cannot show it again. Store it on the gateway mini PC.
              </p>
            </div>
            <code className="block select-all break-all rounded-md border border-border bg-background p-3 font-mono text-xs">{createdToken}</code>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" onClick={() => void copy("token", createdToken)}>
                <Copy /> {copyLabel("token", "Copy token")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setCopied(null)
                  onDismissToken()
                }}
              >
                I saved it
              </Button>
            </div>
          </div>
        )}

        <section className="space-y-3">
          <h3 className="text-sm font-semibold">Gateways ({gateways.length})</h3>
          {isAdmin && (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                const trimmed = name.trim()
                if (!trimmed || busy !== null) return
                void run(async () => {
                  await onRegisterGateway(trimmed)
                  setCopied(null)
                  setTypedName(null)
                })
              }}
            >
              <div className="w-full max-w-xs space-y-2">
                <Label htmlFor="gateway-bridge-name">Gateway name</Label>
                <Input id="gateway-bridge-name" value={name} onChange={(e) => setTypedName(e.target.value)} />
              </div>
              <Button type="submit" disabled={busy !== null || !name.trim()}>
                {busy === "create-gw" && <Loader2 className="animate-spin" />}
                Register &amp; issue token
              </Button>
            </form>
          )}
          {gateways.length === 0 ? (
            <p className="text-muted-foreground">
              No gateway is registered.{isAdmin ? "" : " A LUX admin can register one."}
            </p>
          ) : (
            <ul className="space-y-2">
              {gateways.map((gw) => {
                const active = gw.status === "active"
                return (
                  <li key={gw.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{gw.name}</span>
                        <Badge className={statusBadge(active ? "success" : "error")}>{active ? "Active" : "Unplugged"}</Badge>
                        {gw.allowedKinds.map((kind) => (
                          <Badge key={kind} variant="outline">
                            {KIND_LABEL[kind]}
                          </Badge>
                        ))}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {gw.lastSeenAt === null ? "Has not connected yet" : `Last seen ${formatActionDateTime(gw.lastSeenAt)}`}
                        {`. Registered ${formatActionDateTime(gw.createdAt)} by ${gw.createdBy}. `}
                        Limit {gw.maxProposalsPerHour} proposals an hour, {Math.round(gw.maxPayloadBytes / 1024)} KiB each.
                      </p>
                      {!active && gw.unpluggedAt !== null && (
                        <p className="text-xs text-muted-foreground">
                          Unplugged {formatActionDateTime(gw.unpluggedAt)}
                          {gw.unpluggedBy ? ` by ${gw.unpluggedBy}` : ""}
                        </p>
                      )}
                    </div>
                    {isAdmin && (
                      <Button
                        type="button"
                        size="sm"
                        variant={active ? "destructive" : "outline"}
                        disabled={busy !== null}
                        aria-label={`${active ? "Unplug" : "Replug"} ${gw.name}`}
                        onClick={() => void run(() => onToggleGateway(gw.id, active ? "unplug" : "replug"))}
                      >
                        {active ? <Unplug /> : <Plug />}
                        {active ? "Unplug" : "Replug"}
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section className="space-y-3">
          <h3 className="text-sm font-semibold">Proposals to review ({pending.length})</h3>
          {pending.length === 0 ? (
            <p className="text-muted-foreground">No proposals are waiting.</p>
          ) : (
            <ul className="space-y-2">{pending.map(renderProposal)}</ul>
          )}
          {decided.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                Decided proposals ({decided.length})
              </summary>
              <ul className="mt-2 space-y-2">{decided.map(renderProposal)}</ul>
            </details>
          )}
        </section>

        {work.length > 0 && (
          <section className="space-y-3">
            <h3 className="text-sm font-semibold">Work for gateways ({work.length})</h3>
            <ul className="divide-y divide-border rounded-md border border-border">
              {work.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <p className="font-medium">{item.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {gatewayName(item.gatewayId)}, created {formatActionDateTime(item.createdAt)}
                      {item.pulledAt !== null && `, pulled ${formatActionDateTime(item.pulledAt)}`}
                    </p>
                  </div>
                  <Badge className={statusBadge(WORK_TONE[item.status])}>{WORK_LABEL[item.status]}</Badge>
                </li>
              ))}
            </ul>
          </section>
        )}
      </CardContent>
    </Card>
  )
}
