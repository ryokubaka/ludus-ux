/**
 * Adversarial checks for exercise-only accounts. Every API route and page in the app is walked,
 * so a new route is covered the day it is added.
 */
import { readdirSync, readFileSync } from "fs"
import path from "path"
import { NextRequest } from "next/server"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { getDb } from "@/lib/core/db"
import { resetRateLimit } from "@/lib/core/rate-limit"
import { PARTICIPANT_COOKIE, participantMayCallApi, type ParticipantCell } from "@/lib/exercise/platform/access-policy"
import {
  createExerciseAccounts,
  deleteExerciseAccount,
  disableAllExerciseAccounts,
  listExerciseAccounts,
  loginExerciseAccount,
  logoutParticipant,
  readParticipantSession,
  resetExerciseAccountPassword,
  setExerciseAccountDisabled,
  sweepExpiredParticipantSessions,
} from "@/lib/exercise/platform/accounts"
import { getExerciseClosure, setDebriefReleased, startCloseExercise } from "@/lib/exercise/platform/closure"
import { waitForExerciseJobs } from "@/lib/exercise/platform/jobs"
import { registerExerciseJobHandlers } from "@/lib/exercise/platform/slot-jobs"
import type { CredentialView } from "@/lib/exercise/platform/types"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  insertExerciseCandidateAlert,
  raiseExerciseRoeViolation,
  recordExerciseGrade,
  removeExerciseMember,
  setExerciseMember,
  updateExerciseInjectStatus,
  updateExerciseLifecycle,
  updateExerciseSlot,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import { createSubmission, reviewSubmission } from "@/lib/exercise/submissions"
import { getVncSession, registerActiveVncConsole, storeVncSession } from "@/lib/proxmox/vnc-token-store"
import { requireSession } from "@/lib/session/require-session"
import { config as proxyConfig, proxy } from "@/proxy"

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> | Response
const modules = import.meta.glob<Record<string, Handler>>("/src/app/api/**/route.ts")

const world = vi.hoisted(() => ({
  ranges: {} as Record<string, Array<{ proxmoxID: number; name: string; ip: string }>>,
  writes: [] as string[],
  enabled: true,
}))
vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async (raw: string, opts: { method?: string } = {}) => {
    const url = new URL(raw, "http://ludus.test")
    if ((opts.method ?? "GET") !== "GET") world.writes.push(`${opts.method} ${raw}`)
    const id = url.searchParams.get("rangeID") ?? ""
    const vms = world.ranges[id]
    if (url.pathname === "/range" && vms) return { status: 200, data: { rangeID: id, rangeState: "SUCCESS", testingEnabled: true, numberOfVMs: vms.length, VMs: vms } }
    if (url.pathname === "/range/config" && vms) return { status: 200, data: { result: "ludus: []" } }
    return { status: 503, error: "unavailable" }
  },
}))
vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: async (url: string, init?: { method?: string }) => {
    if (url.includes("/access/ticket")) return Response.json({ data: { ticket: "t", CSRFPreventionToken: "c" } })
    if (url.includes("/cluster/resources")) {
      return Response.json({ data: Object.values(world.ranges).flat().map((v) => ({ vmid: v.proxmoxID, node: "n1", type: "qemu" })) })
    }
    if (url.includes("/vncproxy")) return Response.json({ data: { port: "5900", ticket: "PVEVNC:x", user: "u" } })
    if ((init?.method ?? "GET") !== "GET") world.writes.push(`${init!.method} ${url}`)
    return new Response("{}", { status: 503 })
  },
}))
vi.mock("@/lib/settings/settings-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/settings/settings-store")>()
  return { ...real, getSettings: () => ({ ...real.getSettings(), exerciseEnabled: world.enabled }) }
})

process.env.LUX_EXERCISE_API_KEY = "SVC.key"
process.env.LUX_EXERCISE_PROXMOX_HOST = "pve"
process.env.LUX_EXERCISE_PROXMOX_PASSWORD = "pw"

const APP = path.join(process.cwd(), "src/app")
const files = (readdirSync(APP, { recursive: true }) as string[]).map((f) => f.split(path.sep).join("/"))
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]
const routes = files
  .filter((f) => f.startsWith("api/") && f.endsWith("/route.ts"))
  .flatMap((f) => {
    const src = readFileSync(path.join(APP, f), "utf8")
    const route = `/${f.replace(/\/route\.ts$/, "")}`
    return [...src.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD)\b/gm)].map((m) => ({ route, method: m[1]!, src }))
  })
const pages = files.filter((f) => /(^|\/)page\.tsx$/.test(f)).map((f) => `/${f.replace(/\/?page\.tsx$/, "")}`)

/** Reviewed list. Adding a route here means checking that it enforces cell and team limits. */
const ALLOWED = [
  "GET /api/console/vnc-info",
  "GET /api/exercise",
  "GET /api/exercise/me",
  "GET /api/exercise/console",
  "GET /api/exercise/inbox",
  ...[
    "GET ", "PATCH ", "GET /alerts", "POST /alerts", "GET /close", "GET /effects", "POST /effects", "POST /effects/bulk",
    "POST /effects/[effectId]", "POST /flow", "GET /grades", "POST /grades", "GET /injects", "POST /injects", "PATCH /injects",
    "POST /preflight", "GET /proposal-history", "GET /report", "GET /roe", "POST /roe", "PATCH /roe",
    "GET /slots/[slotId]/caldera", "POST /slots/[slotId]/caldera", "GET /slots/[slotId]/deploy-log",
    "GET /slots/[slotId]/emulation", "POST /slots/[slotId]/emulation", "GET /slots/[slotId]/red-infra",
    "POST /slots/[slotId]/red-infra", "POST /submissions", "GET /team-kit", "POST /vms/[proxmoxId]/power",
  ].map((r) => r.replace(" ", " /api/exercise/[id]")),
]
const PUBLIC = /^\/api\/(auth\/(login|logout|exercise\/)|health|metrics|logo|exercise\/gateway\/)/
const proxied = (p: string) => new RegExp(`^${proxyConfig.matcher[0]}$`).test(p)

function req(url: string, token: string, method = "GET", body?: unknown) {
  resetRateLimit()
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { cookie: `${PARTICIPANT_COOKIE}=${token}`, "content-type": "application/json" },
    body: method === "GET" || method === "HEAD" ? undefined : JSON.stringify(body ?? {}),
  })
}

async function call(route: string, method: string, token: string, params: Record<string, string> = {}, opts: { query?: string; body?: unknown } = {}) {
  const url = route.replace(/\[\[?\.{0,3}(\w+)\]\]?/g, (_, k: string) => params[k] ?? "x1") + (opts.query ? `?${opts.query}` : "")
  const mod = await modules[`/src/app${route}/route.ts`]!()
  const res = await mod[method]!(req(url, token, method, opts.body), { params: Promise.resolve(params) })
  return { status: res.status, text: await res.text() }
}

let vmSeq = 100
function team(exerciseId: string, tag: string) {
  const rangeId = `R${tag}`
  const slotId = createExerciseSlot({ exerciseId, name: `Team${tag}`, rangeId, status: "ready" }).id
  updateExerciseSlot(slotId, { testingEnabled: true })
  const vm = ++vmSeq
  const redVm = ++vmSeq
  world.ranges[rangeId] = [{ proxmoxID: vm, name: `${rangeId}-ws01`, ip: "10.5.10.11" }, { proxmoxID: redVm, name: `${rangeId}-kali01`, ip: "10.5.99.1" }]
  upsertExerciseVm({ exerciseId, slotId, proxmoxId: vm, name: `${rangeId}-ws01`, ip: "10.5.10.11", cell: "blue", os: "windows" })
  upsertExerciseVm({ exerciseId, slotId, proxmoxId: redVm, name: `${rangeId}-kali01`, ip: "10.5.99.1", cell: "red", os: "linux" })
  return { exerciseId, slotId, rangeId, vm, redVm, tag }
}

function seed(t: ReturnType<typeof team>) {
  const { exerciseId, slotId, tag } = t
  const mk = (n: string) => chooseExerciseEffect({ exerciseId, slotId, catalogId: `manual:${n}`, label: `FX${tag}${n}`, chosenBy: "r", targetProxmoxId: t.vm })
  const effectId = approveAndSendExerciseEffect(mk("sent").id, "w").id
  const pendingId = mk("pending").id
  recordExerciseGrade({ exerciseId, slotId, effectId, status: "in_effect", recordedBy: "w", source: "manual", note: `GRADE${tag}`, override: true })
  const injectId = createExerciseInject({ exerciseId, slotId, title: `INJ${tag}`, body: "b", audience: "blue", createdBy: "w", deliverImmediately: true }).id
  const queuedId = createExerciseInject({ exerciseId, slotId, title: `QUEUED${tag}`, body: "b", audience: "blue", createdBy: "w" }).id
  insertExerciseCandidateAlert({ exerciseId, slotId, source: "s", title: `ALERT${tag}` })
  const violationId = raiseExerciseRoeViolation({ exerciseId, slotId, ruleId: "custom", label: `ROE${tag}`, details: `ROE${tag}`, createdBy: "w" }).id
  const submissionId = createSubmission({ exerciseId, slotId, kind: "incident", title: `SUB${tag}`, body: "b", submittedBy: `sub${tag}` }).id
  reviewSubmission({ id: submissionId, status: "accepted", effectId, reviewedBy: "w" })
  getDb().prepare("INSERT INTO exercise_rubric_scores VALUES (?, ?, 'c', 3, ?, 'w', 1)").run(exerciseId, slotId, `RUBRIC${tag}`)
  return { ...t, effectId, pendingId, injectId, queuedId, violationId, submissionId }
}
type Team = ReturnType<typeof seed>

async function account(exerciseId: string, name: string, cell: ParticipantCell, slotId: string | null) {
  const [cred] = (await createExerciseAccounts(exerciseId, [{ displayName: name, cell, slotId }], { createdBy: "admin" })) as [CredentialView]
  const id = listExerciseAccounts(exerciseId).find((a) => a.username === cred.username)!.id
  return { ...cred, id, token: await signIn(cred) }
}
async function signIn(c: CredentialView) {
  resetRateLimit()
  const r = await loginExerciseAccount(c.username, c.password)
  if (!r.ok) throw new Error(r.error)
  return r.token
}

function exercise(name: string, tags: string[]) {
  const id = createExerciseRecord({ name, description: `PLOT${name}`, redOpsMode: "manual", createdBy: "admin" }).id
  const teams = tags.map((t) => team(id, t))
  updateExerciseLifecycle(id, "start")
  return { id, teams: teams.map(seed) }
}

const secretsOf = (t: Team) => [t.slotId, t.rangeId, `Team${t.tag}`, `FX${t.tag}`, `GRADE${t.tag}`, `INJ${t.tag}`, `QUEUED${t.tag}`, `ALERT${t.tag}`, `ROE${t.tag}`, `SUB${t.tag}`, `RUBRIC${t.tag}`, t.effectId]
const hiddenFromBlue = (t: Team) => [`FX${t.tag}`, `GRADE${t.tag}`, `QUEUED${t.tag}`, `ALERT${t.tag}`, `ROE${t.tag}`, `RUBRIC${t.tag}`, t.effectId, t.pendingId, "kali01", "PLOT"]

const paramsFor = (id: string, t: Team, effectId = t.effectId) => ({ id, slotId: t.slotId, effectId, proxmoxId: String(t.vm) })
const queryFor = (t: Team) => `slotId=${t.slotId}&vmId=${t.vm}&format=json`

function bodies(r: { src: string }, t: Team) {
  const actions = new Set([...r.src.matchAll(/(?:action === |case )"([a-z_]+)"|^\s+([a-z]+): \[can/gm)].map((m) => m[1] ?? m[2]!))
  actions.add("stop")
  const base = {
    slotId: t.slotId, slotIds: [t.slotId], effectId: t.effectId, effectIds: [t.effectId, t.pendingId], injectId: t.injectId,
    violationId: t.violationId, submissionId: t.submissionId, targetProxmoxId: t.vm, catalogId: "manual:probe", label: "PROBE",
    title: "PROBE", body: "PROBE", kind: "incident", note: "PROBE", reason: "PROBE", status: "blocked", decision: "confirm",
    criterion: "c", score: 1, elapsedMs: 1000, atMs: 99999999, audience: "blue", clockAction: "pause", name: "PROBE",
    operationId: "op", linkId: "l", deliverImmediately: true,
  }
  return [...actions].flatMap((action) => [
    { ...base, action },
    ...(action === "deliver" || action === "cancel" ? [{ ...base, action, injectId: t.queuedId }] : []),
    ...(action === "review" ? [{ ...base, action, status: "denied" }] : []),
  ])
}

function snapshot(t: Team) {
  const db = getDb()
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'exercise_%'").all() as Array<{ name: string }>)
    .map((r) => r.name)
    .filter((n) => (db.prepare(`PRAGMA table_info(${n})`).all() as Array<{ name: string }>).some((c) => c.name === "slot_id"))
  return JSON.stringify([
    db.prepare("SELECT id, name, status FROM exercise_slots WHERE id = ?").get(t.slotId),
    db.prepare("SELECT held_at FROM exercise_slots WHERE id = ?").get(t.slotId),
    db.prepare("SELECT * FROM exercise_effect_events WHERE effect_id IN (?, ?)").all(t.effectId, t.pendingId),
    ...tables.map((n) => db.prepare(`SELECT * FROM ${n} WHERE slot_id = ?`).all(t.slotId)),
  ])
}

const allowed = routes.filter((r) => ALLOWED.includes(`${r.method} ${r.route}`))
const scoped = allowed.filter((r) => r.route.startsWith("/api/exercise/[id]"))

let home: string
let mine: Team
let theirs: Team
let foreign: Team
let shared: string
let blue: Awaited<ReturnType<typeof account>>
let red: Awaited<ReturnType<typeof account>>
let white: Awaited<ReturnType<typeof account>>
let wideRed: Awaited<ReturnType<typeof account>>
let wideWhite: Awaited<ReturnType<typeof account>>

beforeAll(async () => {
  const a = exercise("Home", ["BBB", "AAA"])
  home = a.id
  ;[theirs, mine] = a.teams as [Team, Team]
  foreign = exercise("Away", ["CCC"]).teams[0]!
  shared = createExerciseInject({ exerciseId: home, title: "All hands", body: "b", audience: "all", createdBy: "w", deliverImmediately: true }).id
  updateExerciseInjectStatus(home, shared, "acknowledge", "ackBBB", undefined, theirs.slotId)
  blue = await account(home, "blue", "blue", mine.slotId)
  red = await account(home, "red", "red", mine.slotId)
  white = await account(home, "white", "white", mine.slotId)
  wideRed = await account(home, "widered", "red", null)
  wideWhite = await account(home, "widewhite", "white", null)
}, 30_000)

describe("default deny", () => {
  it("allows exactly the reviewed routes", () => {
    const fill = (r: string) => r.replace("[id]", home).replace("[proxmoxId]", "101").replace(/\[\[?\.{0,3}\w+\]\]?/g, "x1")
    expect(routes.length).toBeGreaterThan(150)
    expect(routes.filter((r) => participantMayCallApi(fill(r.route), r.method)).map((r) => `${r.method} ${r.route}`).sort()).toEqual([...ALLOWED].sort())
    for (const p of [`/api/exercise/${home}/new-feature`, `/api/exercise/${home}/effects/../../x`, `/api/exercise/${home}//effects`, `/api/exercise/${home}/%2e%2e/x`]) {
      for (const m of METHODS) expect(participantMayCallApi(p, m)).toBe(false)
    }
  })

  it("refuses every other API route at the proxy and in the handler", async () => {
    const open: string[] = []
    for (const r of routes) {
      const key = `${r.method} ${r.route}`
      if (ALLOWED.includes(key) || PUBLIC.test(r.route)) continue
      const url = r.route.replace("[id]", home).replace(/\[\[?\.{0,3}\w+\]\]?/g, "x1")
      if (proxied(url) && (await proxy(req(url, wideWhite.token, r.method))).status !== 403) open.push(`proxy ${key}`)
      if ((await requireSession(req(url, wideWhite.token, r.method))).ok) open.push(`gate ${key}`)
      if (/^\/api\/(about|changelog|auth\/revoke)$/.test(url)) continue
      const { status } = await call(r.route, r.method, wideWhite.token, { id: home, slotId: mine.slotId })
      if (status !== 401 && status !== 403) open.push(`handler ${key} ${status}`)
    }
    expect(open).toEqual([])
  }, 120_000)

  it("keeps gateway routes behind their own token", async () => {
    for (const r of routes.filter((x) => x.route.startsWith("/api/exercise/gateway/"))) {
      expect((await call(r.route, r.method, blue.token)).status).toBeGreaterThanOrEqual(401)
    }
  })

  it("sends every other page back to the exercise", async () => {
    expect(pages.length).toBeGreaterThan(20)
    for (const page of [...pages, "/exercise/other", "/monaco-vs/loader.js"]) {
      const url = page.replace(/\[\w+\]/g, "x1")
      const loc = (await proxy(req(url, blue.token))).headers.get("location")
      if (url === "/exercise" || url === "/exercise/grading" || url.startsWith("/login")) expect(loc, url).toBeNull()
      else expect(loc, url).toMatch(/\/exercise$/)
    }
  })
})

describe("isolation", () => {
  it("refuses another exercise on every route", async () => {
    const before = snapshot(foreign)
    for (const who of [blue, wideRed, wideWhite]) {
      for (const r of scoped) {
        expect((await call(r.route, r.method, who.token, paramsFor(foreign.exerciseId, foreign), { query: queryFor(foreign) })).status, r.route).toBe(404)
      }
      for (const r of allowed.filter((x) => !scoped.includes(x))) {
        const res = await call(r.route, r.method, who.token, {}, { query: queryFor(foreign) })
        for (const s of [foreign.exerciseId, ...secretsOf(foreign)]) expect(res.text, r.route).not.toContain(s)
      }
      expect((await call("/api/console/vnc-info", "GET", who.token, {}, { query: `vmId=${foreign.vm}` })).status).toBe(403)
      expect((await call("/api/console/vnc-info", "GET", who.token, {}, { query: "vmId=9999" })).status).toBe(403)
    }
    expect(snapshot(foreign)).toBe(before)
  }, 60_000)

  async function attack(token: string, target: Team, hidden: string[]) {
    const before = snapshot(target)
    world.writes.length = 0
    const problems: string[] = []
    const check = (label: string, text: string) => {
      for (const s of hidden) if (text.includes(s)) problems.push(`${label} leaked ${s}`)
    }
    for (const r of allowed) {
      const label = `${r.method} ${r.route}`
      if (r.method === "GET") {
        check(label, (await call(r.route, r.method, token, paramsFor(home, target), { query: queryFor(target) })).text)
        continue
      }
      for (const body of bodies(r, target)) {
        // Exercise-wide actions by unscoped staff are legitimate and not about this team.
        if (r.route === "/api/exercise/[id]" || r.route.endsWith("/flow") || r.route.endsWith("/preflight")) {
          if (!body.action.includes("team") && token !== blue.token) continue
        }
        for (const fx of r.route.includes("[effectId]") ? [target.effectId, target.pendingId] : [target.effectId]) {
          const res = await call(r.route, r.method, token, paramsFor(home, target, fx), { body })
          check(`${label} ${body.action}`, res.text)
        }
      }
    }
    expect(problems).toEqual([])
    expect(snapshot(target)).toBe(before)
    expect(world.writes.filter((w) => w.includes(target.rangeId) || w.includes(`/qemu/${target.vm}/`) || w.includes(`/qemu/${target.redVm}/`))).toEqual([])
  }

  it("refuses another exercise's records through its own routes", async () => {
    // IDs the caller sent may be echoed back, so only content counts.
    const hidden = secretsOf(foreign).filter((s) => s !== foreign.slotId && s !== foreign.effectId)
    await attack(wideRed.token, foreign, hidden)
    await attack(wideWhite.token, foreign, hidden)
  }, 60_000)

  it("keeps team-scoped members inside their team", async () => {
    const hidden = [...secretsOf(theirs).filter((s) => s !== theirs.slotId && s !== theirs.effectId), "ackbbb"]
    // White goes first: later probes by blue leave a rule violation on its own team.
    for (const who of [white, red, blue]) {
      await attack(who.token, theirs, hidden)
      expect((await call("/api/console/vnc-info", "GET", who.token, {}, { query: `vmId=${theirs.vm}` })).status).toBe(403)
    }
  }, 60_000)

  it("shows blue no attacks, grades, or scores", async () => {
    const hidden = hiddenFromBlue(mine)
    for (const r of allowed) {
      const label = `${r.method} ${r.route}`
      const tries = r.method === "GET" ? [undefined] : bodies(r, mine)
      for (const body of tries) {
        const res = await call(r.route, r.method, blue.token, paramsFor(home, mine), { query: queryFor(mine), body })
        for (const s of hidden) expect(res.text, label).not.toContain(s)
        expect(res.text, label).not.toMatch(/"(currentScore|score|pointsPenalty|combinedScore|rubricScore)":/)
        if (res.status < 300 && r.method !== "GET") expect(["/api/exercise/[id]/injects", "/api/exercise/[id]/submissions"], label).toContain(r.route)
      }
    }
    const view = JSON.parse((await call("/api/exercise/[id]", "GET", blue.token, { id: home })).text)
    for (const k of ["effects", "grades", "scoreboard", "checkRuns", "candidateAlerts", "roeViolations", "rubricScores", "effectEvents", "catalog", "effectTargets", "members"]) {
      expect(view[k], k).toEqual([])
    }
    expect(view.scoring).toBeNull()
    expect((await call("/api/console/vnc-info", "GET", blue.token, {}, { query: `vmId=${mine.redVm}` })).status).toBe(403)
  }, 60_000)

  it("uses probes that work for someone allowed", async () => {
    const ex = exercise("Control", ["FFF"])
    const f = ex.teams[0]!
    const w = await account(ex.id, "ctlwhite", "white", f.slotId)
    const r = await account(ex.id, "ctlred", "red", f.slotId)
    const ok: string[] = []
    for (const route of scoped.filter((x) => x.method !== "GET" && /injects|grades|roe|alerts|effects|flow/.test(x.route))) {
      for (const body of bodies(route, f)) {
        const who = route.route.includes("effects") && !route.route.includes("[") ? r : w
        const res = await call(route.route, route.method, who.token, paramsFor(ex.id, f), { body })
        if (res.status < 300) ok.push(route.route)
      }
    }
    expect(new Set(ok).size).toBeGreaterThanOrEqual(7)
  })

  it("hides detections from red", async () => {
    const { effects } = JSON.parse((await call("/api/exercise/[id]/effects", "GET", red.token, { id: home })).text)
    expect(effects.length).toBeGreaterThan(0)
    expect(effects.every((e: { detectedAt: unknown }) => e.detectedAt == null)).toBe(true)
  })

  it("releases only the team's own debrief, and only when released", async () => {
    const ex = exercise("Closing", ["DDD", "EEE"])
    const [d, e] = ex.teams as [Team, Team]
    const who = await account(ex.id, "closer", "blue", d.slotId)
    registerExerciseJobHandlers()
    startCloseExercise(ex.id, { disposition: "keep", releaseDebrief: false, debriefNote: "", disableAccounts: false, ignoreSweepErrors: true, nextName: "", keepStaff: false }, "admin")
    await waitForExerciseJobs()
    expect(getExerciseClosure(ex.id)).not.toBeNull()
    const read = async () => (await call("/api/exercise/[id]/close", "GET", who.token, { id: ex.id })).text
    expect(await read()).not.toContain("FXDDD")
    expect((await call("/api/exercise/[id]/report", "GET", who.token, { id: ex.id })).status).toBe(403)
    setDebriefReleased(ex.id, true)
    const text = await read()
    expect(text).toContain("FXDDD")
    for (const s of secretsOf(e)) expect(text).not.toContain(s)
    expect((await call("/api/console/vnc-info", "GET", who.token, {}, { query: `vmId=${d.vm}` })).status).toBe(403)
  })
})

describe("revocation", () => {
  let n = 0
  async function live() {
    const who = await account(home, `victim${++n}`, "blue", mine.slotId)
    const res = await call("/api/console/vnc-info", "GET", who.token, {}, { query: `vmId=${mine.vm}` })
    expect(res.status).toBe(200)
    const pending = JSON.parse(res.text).token as string
    const close = vi.fn()
    registerActiveVncConsole({ ...getVncSession(pending)!, close })
    const bystander = vi.fn()
    registerActiveVncConsole({ username: blue.username, exerciseId: home, exerciseUser: blue.username, participantSession: readParticipantSession(blue.token)!.sessionId, close: bystander })
    return { who, pending, close, bystander }
  }
  const sql = (q: string, id: string) => getDb().prepare(q).run(id)
  type V = Awaited<ReturnType<typeof live>>["who"]
  const cases: Array<[string, (v: V) => unknown]> = [
    ["sign-out", (v) => logoutParticipant(v.token)],
    ["disable", (v) => setExerciseAccountDisabled(home, v.id, true)],
    ["password reset", (v) => resetExerciseAccountPassword(home, v.id)],
    ["delete", (v) => deleteExerciseAccount(home, v.id)],
    ["account expiry", (v) => (sql("UPDATE exercise_accounts SET expires_at = 1 WHERE id = ?", v.id), sweepExpiredParticipantSessions())],
    ["session expiry", (v) => (sql("UPDATE exercise_account_sessions SET expires_at = 1 WHERE account_id = ?", v.id), sweepExpiredParticipantSessions())],
    ["newer sign-ins", async (v) => { for (let i = 0; i < 3; i++) await signIn(v) }],
  ]
  it.each(cases)("%s ends the session and its consoles", async (_, revoke) => {
    const { who, pending, close, bystander } = await live()
    await revoke(who)
    expect(close).toHaveBeenCalled()
    expect(getVncSession(pending)).toBeNull()
    expect(bystander).not.toHaveBeenCalled()
    expect((await call("/api/exercise/[id]", "GET", who.token, { id: home })).status).toBe(401)
    expect((await call("/api/console/vnc-info", "GET", who.token, {}, { query: `vmId=${mine.vm}` })).status).toBe(401)
  })

  it("does not revive a session when a removed member returns", async () => {
    const { who } = await live()
    removeExerciseMember(home, who.username)
    setExerciseMember(home, who.username, "blue", mine.slotId)
    expect(readParticipantSession(who.token)).toBeNull()
  })

  it("ends everything when the module is off or the exercise closes", async () => {
    const { who, close } = await live()
    world.enabled = false
    expect((await requireSession(req("/api/exercise", who.token))).ok).toBe(false)
    sweepExpiredParticipantSessions(Date.now(), true)
    world.enabled = true
    expect(close).toHaveBeenCalled()
    const again = await signIn(who)
    const t = storeVncSession({ username: who.username, pveHost: "", wsPath: "", port: "", vncticket: "", pveAuthCookie: "", exerciseId: home, exerciseUser: who.username })
    disableAllExerciseAccounts(home)
    expect(readParticipantSession(again)).toBeNull()
    expect(getVncSession(t)).toBeNull()
  })
})
