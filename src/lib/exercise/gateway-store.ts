import "server-only"

import { createHash, randomBytes, randomUUID } from "crypto"
import { getDb } from "@/lib/core/db"
import {
  DEFAULT_TRAINING_SCENARIO_YAML,
  parseScenarioYaml,
  slugifyScenarioName,
} from "@/lib/exercise/scenario"
import { createExerciseInject, listExerciseMembershipsForUser } from "@/lib/exercise/store"
import {
  isExerciseGatewayKind,
  isExerciseScenarioStatus,
  normalizeExerciseUsername,
  type ExerciseGateway,
  type ExerciseGatewayKind,
  type ExerciseGatewayProposal,
  type ExerciseGatewayWork,
  type ExerciseScenarioRecord,
  type ExerciseScenarioStatus,
} from "@/lib/exercise/types"

type ScenarioRow = {
  id: string
  slug: string
  name: string
  version: number
  status: string
  description: string
  yaml_content: string
  created_by: string
  reviewed_by: string | null
  reviewed_at: number | null
  created_at: number
  updated_at: number
}

type GatewayRow = {
  id: string
  name: string
  token_hash: string
  status: string
  max_proposals_per_hour: number
  max_payload_bytes: number
  allowed_kinds: string
  last_seen_at: number | null
  created_by: string
  created_at: number
  unplugged_at: number | null
  unplugged_by: string | null
}

type GatewayWorkRow = {
  id: string
  gateway_id: string
  exercise_id: string | null
  kind: string
  title: string
  payload_json: string
  status: string
  created_by: string
  created_at: number
  pulled_at: number | null
  completed_at: number | null
}

type GatewayProposalRow = {
  id: string
  gateway_id: string
  exercise_id: string | null
  kind: string
  title: string
  summary: string
  payload_text: string
  status: string
  submitted_at: number
  decided_by: string | null
  decided_at: number | null
  decision_note: string | null
}

function hashGatewayToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex")
}

function asScenario(row: ScenarioRow): ExerciseScenarioRecord {
  const status: ExerciseScenarioStatus = isExerciseScenarioStatus(row.status) ? row.status : "draft"
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    version: row.version,
    status,
    description: row.description,
    yamlContent: row.yaml_content,
    createdBy: row.created_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function asGateway(row: GatewayRow): ExerciseGateway {
  const kinds = row.allowed_kinds
    .split(",")
    .map((s) => s.trim())
    .filter(isExerciseGatewayKind)
  return {
    id: row.id,
    name: row.name,
    status: row.status === "unplugged" ? "unplugged" : "active",
    maxProposalsPerHour: row.max_proposals_per_hour,
    maxPayloadBytes: row.max_payload_bytes,
    allowedKinds: kinds.length > 0 ? kinds : ["scenario", "inject", "ability"],
    lastSeenAt: row.last_seen_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    unpluggedAt: row.unplugged_at,
    unpluggedBy: row.unplugged_by,
  }
}

function asGatewayWork(row: GatewayWorkRow): ExerciseGatewayWork {
  let payload: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(row.payload_json)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    payload = {}
  }
  const status =
    row.status === "pulled" || row.status === "completed" || row.status === "cancelled"
      ? row.status
      : "queued"
  return {
    id: row.id,
    gatewayId: row.gateway_id,
    exerciseId: row.exercise_id,
    kind: row.kind,
    title: row.title,
    payload,
    status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    pulledAt: row.pulled_at,
    completedAt: row.completed_at,
  }
}

function asGatewayProposal(row: GatewayProposalRow): ExerciseGatewayProposal {
  const kind: ExerciseGatewayKind = isExerciseGatewayKind(row.kind) ? row.kind : "scenario"
  const status = row.status === "accepted" || row.status === "rejected" ? row.status : "pending"
  return {
    id: row.id,
    gatewayId: row.gateway_id,
    exerciseId: row.exercise_id,
    kind,
    title: row.title,
    summary: row.summary,
    payloadText: row.payload_text,
    status,
    submittedAt: row.submitted_at,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    decisionNote: row.decision_note,
  }
}

// ── Scenarios (YAML, versions, review) ────────────────────────────────────────

export function listExerciseScenarios(): ExerciseScenarioRecord[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_scenarios ORDER BY slug ASC, version DESC")
    .all() as ScenarioRow[]
  return rows.map(asScenario)
}

export function getExerciseScenario(id: string): ExerciseScenarioRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_scenarios WHERE id = ?")
    .get(id) as ScenarioRow | undefined
  return row ? asScenario(row) : null
}

/**
 * Create a new scenario or increment the version for an existing `slug`.
 * Always validates the YAML document before persisting.
 */
export function createExerciseScenarioVersion(input: {
  yamlContent: string
  slug?: string
  createdBy: string
  status?: ExerciseScenarioStatus
}): ExerciseScenarioRecord {
  const parsed = parseScenarioYaml(input.yamlContent)
  const slug = slugifyScenarioName(input.slug || parsed.name)
  const maxRow = getDb()
    .prepare("SELECT MAX(version) AS max_v FROM exercise_scenarios WHERE slug = ?")
    .get(slug) as { max_v: number | null } | undefined
  const version = (maxRow?.max_v ?? 0) + 1
  const now = Date.now()
  const id = `exsc_${randomUUID()}`
  const status: ExerciseScenarioStatus =
    input.status && isExerciseScenarioStatus(input.status) ? input.status : "draft"
  getDb()
    .prepare(
      `INSERT INTO exercise_scenarios (
         id, slug, name, version, status, description, yaml_content,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      slug,
      parsed.name,
      version,
      status,
      parsed.description,
      input.yamlContent.trim(),
      normalizeExerciseUsername(input.createdBy),
      now,
      now,
    )
  return getExerciseScenario(id)!
}

export function scenarioUsesCustomScripts(yamlContent: string): boolean {
  try {
    return parseScenarioYaml(yamlContent).effects.some(
      (fx) => fx.check?.kind === "custom_sh" || fx.check?.kind === "custom_powershell",
    )
  } catch {
    return false
  }
}

export function reviewExerciseScenario(input: {
  scenarioId: string
  status: ExerciseScenarioStatus
  reviewedBy: string
}): ExerciseScenarioRecord {
  const current = getExerciseScenario(input.scenarioId)
  if (!current) throw new Error("Scenario not found.")
  if (input.status === "archived") {
    const running = getDb()
      .prepare("SELECT id, name FROM exercises WHERE scenario_id = ? AND status = 'running'")
      .all(input.scenarioId) as Array<{ id: string; name: string }>
    if (running.length > 0) {
      throw new Error(
        `Pause running exercise${running.length === 1 ? "" : "s"} (${running.map((r) => r.name).join(", ")}) before archiving this scenario.`,
      )
    }
  }
  const now = Date.now()
  const reviewer = normalizeExerciseUsername(input.reviewedBy)
  getDb()
    .prepare(
      "UPDATE exercise_scenarios SET status = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(input.status, reviewer, now, now, input.scenarioId)
  return getExerciseScenario(input.scenarioId)!
}

/**
 * Why a non-admin may not set this scenario status, or null when allowed.
 * Exercise Control may only change scenarios that no other exercise uses, and
 * only LUX admins activate scenarios with custom guest-agent scripts.
 */
export function scenarioReviewDenial(input: {
  isAdmin: boolean
  username: string
  scenarioId: string
  status: ExerciseScenarioStatus
}): string | null {
  const scenario = getExerciseScenario(input.scenarioId)
  if (!scenario) return null
  if (input.status === "archived") {
    const running = getDb()
      .prepare("SELECT id, name FROM exercises WHERE scenario_id = ? AND status = 'running'")
      .all(input.scenarioId) as Array<{ id: string; name: string }>
    if (running.length > 0) {
      return `Pause running exercise${running.length === 1 ? "" : "s"} (${running.map((r) => r.name).join(", ")}) before archiving this scenario.`
    }
  }
  if (input.isAdmin) return null
  const controlled = new Set(
    listExerciseMembershipsForUser(input.username)
      .filter((m) => m.cell === "control" && !m.slotId)
      .map((m) => m.exerciseId),
  )
  const attached = getDb()
    .prepare("SELECT id FROM exercises WHERE scenario_id = ?")
    .all(input.scenarioId) as Array<{ id: string }>
  if (attached.some((row) => !controlled.has(row.id))) {
    return "That scenario is attached to an exercise you do not control."
  }
  if (input.status !== "archived" && scenarioUsesCustomScripts(scenario.yamlContent)) {
    return "Only a LUX admin can activate or restore a scenario with custom_sh or custom_powershell checks."
  }
  return null
}

export function seedDefaultTrainingScenario(createdBy: string): ExerciseScenarioRecord {
  const existing = getDb()
    .prepare(
      "SELECT * FROM exercise_scenarios WHERE slug = 'it-ot-cyber-defense-exercise' AND status = 'approved' ORDER BY version DESC LIMIT 1",
    )
    .get() as ScenarioRow | undefined
  if (existing) return asScenario(existing)
  return createExerciseScenarioVersion({
    slug: "it-ot-cyber-defense-exercise",
    yamlContent: DEFAULT_TRAINING_SCENARIO_YAML,
    createdBy,
    status: "approved",
  })
}

// ── Gateway Inbox (Token, Caps, Unplug, Pull Work, Proposals) ─────────────────

export function listExerciseGateways(): ExerciseGateway[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_gateways ORDER BY created_at DESC")
    .all() as GatewayRow[]
  return rows.map(asGateway)
}

export function getExerciseGateway(id: string): ExerciseGateway | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_gateways WHERE id = ?")
    .get(id) as GatewayRow | undefined
  return row ? asGateway(row) : null
}

/**
 * Registers a gateway mini PC / staging bridge and returns its bearer token once.
 * Only the SHA-256 hash is stored in SQLite.
 */
export function createExerciseGateway(input: {
  name: string
  maxProposalsPerHour?: number
  maxPayloadBytes?: number
  allowedKinds?: ExerciseGatewayKind[]
  createdBy: string
}): { gateway: ExerciseGateway; token: string } {
  const name = input.name.trim()
  if (!name) throw new Error("Gateway name is required.")
  const token = `luxgw_${randomBytes(24).toString("hex")}`
  const tokenHash = hashGatewayToken(token)
  const id = `exgw_${randomUUID()}`
  const now = Date.now()
  const maxPerHour = Math.max(1, Math.min(1000, Math.round(input.maxProposalsPerHour ?? 30)))
  const maxBytes = Math.max(1024, Math.min(2 * 1024 * 1024, Math.round(input.maxPayloadBytes ?? 262_144)))
  const kinds = (input.allowedKinds && input.allowedKinds.length > 0 ? input.allowedKinds : ["scenario", "inject", "ability"]).filter(
    isExerciseGatewayKind,
  )
  getDb()
    .prepare(
      `INSERT INTO exercise_gateways (
         id, name, token_hash, status, max_proposals_per_hour, max_payload_bytes,
         allowed_kinds, created_by, created_at
       ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      name,
      tokenHash,
      maxPerHour,
      maxBytes,
      kinds.join(","),
      normalizeExerciseUsername(input.createdBy),
      now,
    )
  return { gateway: getExerciseGateway(id)!, token }
}

export function setExerciseGatewayPlugState(
  gatewayId: string,
  unplugged: boolean,
  actorUsername: string,
): ExerciseGateway {
  const gw = getExerciseGateway(gatewayId)
  if (!gw) throw new Error("Gateway not found.")
  const now = Date.now()
  if (unplugged) {
    getDb()
      .prepare("UPDATE exercise_gateways SET status = 'unplugged', unplugged_at = ?, unplugged_by = ? WHERE id = ?")
      .run(now, normalizeExerciseUsername(actorUsername), gatewayId)
  } else {
    getDb()
      .prepare("UPDATE exercise_gateways SET status = 'active', unplugged_at = NULL, unplugged_by = NULL WHERE id = ?")
      .run(gatewayId)
  }
  return getExerciseGateway(gatewayId)!
}

export function authenticateGatewayToken(
  rawToken: string,
): { ok: true; gateway: ExerciseGateway } | { ok: false; status: 401 | 403; error: string } {
  const token = rawToken.trim()
  if (!token) return { ok: false, status: 401, error: "Gateway token required." }
  const row = getDb()
    .prepare("SELECT * FROM exercise_gateways WHERE token_hash = ?")
    .get(hashGatewayToken(token)) as GatewayRow | undefined
  if (!row) return { ok: false, status: 401, error: "Invalid gateway token." }
  const gw = asGateway(row)
  if (gw.status === "unplugged") {
    return { ok: false, status: 403, error: "Gateway is unplugged. Re-enable it in LUX before pulling or proposing." }
  }
  getDb().prepare("UPDATE exercise_gateways SET last_seen_at = ? WHERE id = ?").run(Date.now(), gw.id)
  return { ok: true, gateway: gw }
}

export function enqueueGatewayWork(input: {
  gatewayId: string
  exerciseId?: string | null
  kind: string
  title: string
  payload?: Record<string, unknown>
  createdBy: string
}): ExerciseGatewayWork {
  if (!getExerciseGateway(input.gatewayId)) throw new Error("Gateway not found.")
  const title = input.title.trim()
  if (!title) throw new Error("Work item title is required.")
  const id = `exwk_${randomUUID()}`
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO exercise_gateway_work
         (id, gateway_id, exercise_id, kind, title, payload_json, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    )
    .run(
      id,
      input.gatewayId,
      input.exerciseId ?? null,
      input.kind.trim() || "scenario_fetch",
      title,
      JSON.stringify(input.payload ?? {}),
      normalizeExerciseUsername(input.createdBy),
      now,
    )
  const row = getDb().prepare("SELECT * FROM exercise_gateway_work WHERE id = ?").get(id) as GatewayWorkRow
  return asGatewayWork(row)
}

export function pullGatewayWork(gatewayId: string, limit = 10): ExerciseGatewayWork[] {
  const db = getDb()
  const now = Date.now()
  const rows = db
    .prepare("SELECT * FROM exercise_gateway_work WHERE gateway_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT ?")
    .all(gatewayId, Math.max(1, Math.min(50, limit))) as GatewayWorkRow[]
  const markPulled = db.prepare("UPDATE exercise_gateway_work SET status = 'pulled', pulled_at = ? WHERE id = ?")
  db.transaction(() => {
    for (const row of rows) markPulled.run(now, row.id)
  })()
  return rows.map((row) => asGatewayWork({ ...row, status: "pulled", pulled_at: now }))
}

export function listGatewayWork(gatewayId?: string): ExerciseGatewayWork[] {
  const rows = gatewayId
    ? (getDb()
        .prepare("SELECT * FROM exercise_gateway_work WHERE gateway_id = ? ORDER BY created_at DESC LIMIT 100")
        .all(gatewayId) as GatewayWorkRow[])
    : (getDb().prepare("SELECT * FROM exercise_gateway_work ORDER BY created_at DESC LIMIT 100").all() as GatewayWorkRow[])
  return rows.map(asGatewayWork)
}

export function submitGatewayProposal(input: {
  gateway: ExerciseGateway
  exerciseId?: string | null
  kind: ExerciseGatewayKind
  title: string
  summary?: string
  payloadText: string
}): ExerciseGatewayProposal {
  if (input.gateway.status === "unplugged") {
    throw new Error("Gateway is unplugged.")
  }
  if (!input.gateway.allowedKinds.includes(input.kind)) {
    throw new Error(`Gateway is not permitted to submit "${input.kind}" proposals.`)
  }
  const payloadBytes = Buffer.byteLength(input.payloadText, "utf8")
  if (payloadBytes > input.gateway.maxPayloadBytes) {
    throw new Error(`Proposal payload (${payloadBytes} bytes) exceeds gateway cap (${input.gateway.maxPayloadBytes} bytes).`)
  }
  const oneHourAgo = Date.now() - 60 * 60 * 1000
  const recent = getDb()
    .prepare("SELECT COUNT(*) AS n FROM exercise_gateway_proposals WHERE gateway_id = ? AND submitted_at >= ?")
    .get(input.gateway.id, oneHourAgo) as { n: number }
  if (recent.n >= input.gateway.maxProposalsPerHour) {
    throw new Error(`Gateway proposal rate cap reached (${input.gateway.maxProposalsPerHour}/hour).`)
  }
  const title = input.title.trim()
  if (!title) throw new Error("Proposal title is required.")
  if (input.kind === "scenario") {
    // Validate YAML syntax up front before entering the inbox.
    parseScenarioYaml(input.payloadText)
  }

  const id = `expr_${randomUUID()}`
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO exercise_gateway_proposals (
         id, gateway_id, exercise_id, kind, title, summary, payload_text, status, submitted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      id,
      input.gateway.id,
      input.exerciseId ?? null,
      input.kind,
      title,
      (input.summary || "").trim(),
      input.payloadText,
      now,
    )
  const row = getDb().prepare("SELECT * FROM exercise_gateway_proposals WHERE id = ?").get(id) as GatewayProposalRow
  return asGatewayProposal(row)
}

export function getGatewayProposal(id: string): ExerciseGatewayProposal | null {
  const row = getDb().prepare("SELECT * FROM exercise_gateway_proposals WHERE id = ?").get(id) as
    | GatewayProposalRow
    | undefined
  return row ? asGatewayProposal(row) : null
}

export function listGatewayProposals(status?: "pending" | "accepted" | "rejected"): ExerciseGatewayProposal[] {
  const rows = status
    ? (getDb()
        .prepare("SELECT * FROM exercise_gateway_proposals WHERE status = ? ORDER BY submitted_at DESC LIMIT 100")
        .all(status) as GatewayProposalRow[])
    : (getDb()
        .prepare("SELECT * FROM exercise_gateway_proposals ORDER BY submitted_at DESC LIMIT 100")
        .all() as GatewayProposalRow[])
  return rows.map(asGatewayProposal)
}

export function decideGatewayProposal(input: {
  proposalId: string
  decision: "accept" | "reject"
  decidedBy: string
  decidedByIsAdmin?: boolean
  note?: string
}): { proposal: ExerciseGatewayProposal; createdScenarioId?: string; createdInjectId?: string } {
  // Accepting creates a record and closes the proposal. Neither happens without the other.
  return getDb().transaction(() => applyGatewayDecision(input))()
}

function applyGatewayDecision(input: {
  proposalId: string
  decision: "accept" | "reject"
  decidedBy: string
  decidedByIsAdmin?: boolean
  note?: string
}): { proposal: ExerciseGatewayProposal; createdScenarioId?: string; createdInjectId?: string } {
  const row = getDb()
    .prepare("SELECT * FROM exercise_gateway_proposals WHERE id = ?")
    .get(input.proposalId) as GatewayProposalRow | undefined
  if (!row) throw new Error("Proposal not found.")
  if (row.status !== "pending") throw new Error("Proposal has already been decided.")

  const proposal = asGatewayProposal(row)
  let createdScenarioId: string | undefined
  let createdInjectId: string | undefined

  if (input.decision === "accept") {
    if (proposal.kind === "scenario") {
      if (input.decidedByIsAdmin === false && scenarioUsesCustomScripts(proposal.payloadText)) {
        throw new Error("Only a LUX admin can accept a scenario with custom_sh or custom_powershell checks.")
      }
      const scenario = createExerciseScenarioVersion({
        yamlContent: proposal.payloadText,
        createdBy: input.decidedBy,
        status: "approved",
      })
      createdScenarioId = scenario.id
    } else if (proposal.kind === "inject" && proposal.exerciseId) {
      const inject = createExerciseInject({
        exerciseId: proposal.exerciseId,
        title: proposal.title,
        body: proposal.payloadText,
        audience: "blue",
        createdBy: input.decidedBy,
      })
      createdInjectId = inject.id
    } else if (proposal.kind === "ability" && proposal.exerciseId) {
      // LUX never runs a proposed ability. Red receives it and proposes it through approval.
      const inject = createExerciseInject({
        exerciseId: proposal.exerciseId,
        title: `Suggested ability: ${proposal.title}`,
        body: [proposal.summary, proposal.payloadText].filter(Boolean).join("\n\n"),
        audience: "red",
        createdBy: input.decidedBy,
      })
      createdInjectId = inject.id
    }
  }

  const nextStatus = input.decision === "accept" ? "accepted" : "rejected"
  getDb()
    .prepare(
      "UPDATE exercise_gateway_proposals SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?",
    )
    .run(nextStatus, normalizeExerciseUsername(input.decidedBy), Date.now(), input.note?.trim() || null, proposal.id)

  const updated = getDb()
    .prepare("SELECT * FROM exercise_gateway_proposals WHERE id = ?")
    .get(proposal.id) as GatewayProposalRow
  return { proposal: asGatewayProposal(updated), createdScenarioId, createdInjectId }
}
