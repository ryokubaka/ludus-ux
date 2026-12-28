import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

/** Both consumers over the real SQLite handoff table and the real snapshot files. */
const dataDir = mkdtempSync(path.join(os.tmpdir(), "lux-handoff-claim-"))
const prevData = process.env.DATA_DIR
process.env.DATA_DIR = dataDir

vi.mock("@/lib/session/require-session", () => ({
  requireSession: async () => ({ ok: true, session: { username: "alice", isAdmin: false, apiKey: "k", sessionId: "s", loginAt: "" } }),
}))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: async () => false }))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({ effectiveImpersonatedOperatorUsername: async () => "alice" }))
vi.mock("@/lib/goad/goad-instance-access", () => ({ assertGoadInstanceAccess: async () => null }))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: vi.fn(async () => ({ data: { result: "ludus: []\n" }, status: 200 })) }))
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: vi.fn(async () => new Response("{}", { status: 200 })) }))
vi.mock("@/lib/range/wait-ludus-range-state", () => ({
  LUDUS_WAIT_ABSOLUTE_MAX_MS: 1,
  waitUntilLudusRangeNotDeploying: vi.fn(async () => undefined),
}))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({ ensureRangeDeployHostPatches: vi.fn(async () => undefined) }))
vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({
  assertRouterTemplateReady: vi.fn(async () => ({ ok: true })),
}))

vi.mock("@/lib/range/wait-lux-network-tag-deploy", () => ({ waitForNetworkTagDeployCompletion: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/range/range-ludus-log-correlate", () => ({ correlateLudusLogIdAfterRangeAction: vi.fn(async () => null) }))
vi.mock("@/lib/goad/goad-ludus-reconcile", () => ({ reconcilePbAfterFollowOnLudusDeploy: vi.fn() }))

import { getDb, resetDbForTests } from "@/lib/core/db"
import { createDeployHandoff, getHandoffById, linkHandoffToTask } from "@/lib/goad/goad-deploy-handoff-store"
import { runAfterGoadTaskCompleteIfNeeded } from "@/lib/goad/goad-pending-network-workflow"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { DELETE, POST } from "./route"

const rules = { rules: [{ name: "allow", action: "ACCEPT" }] }

const post = (body: unknown, query = "") =>
  POST(
    new NextRequest(`http://localhost/api/goad/instances/lab-1/pending-network${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ instanceId: "lab-1" }) },
  )
const store = (handoffId: string) => post(rules, `?handoffId=${handoffId}`)
const take = async () => (await (await post({ __luxConsumePendingNetwork: true })).json()) as { snapshot: unknown; generation: string }
const consumeFromPage = async () => (await take()).snapshot
const newer = { rules: [{ name: "deny", action: "DROP" }] }

function wizardHandoff(taskId?: string) {
  const handoff = createDeployHandoff({ rangeId: "r1", username: "alice", networkRulesJson: JSON.stringify(rules) })
  if (taskId) linkHandoffToTask(handoff.id, taskId)
  return handoff.id
}

function finishTask(taskId: string) {
  return runAfterGoadTaskCompleteIfNeeded({
    taskId,
    command: "--repl 'use lab-1;provide'",
    exitCode: 0,
    status: "completed",
    instanceId: "lab-1",
    username: "alice",
    ludusApiKey: "k",
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  rmSync(path.join(dataDir, "pending-network"), { recursive: true, force: true })
  resetDbForTests()
  getDb().prepare("DELETE FROM deploy_handoffs").run()
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  rmSync(dataDir, { recursive: true, force: true })
})

describe("wizard network rules reach one deploy", () => {
  it("refuses the wizard's write after the server took the handoff copy, also after a restart", async () => {
    const handoffId = wizardHandoff("task-1")
    await finishTask("task-1")
    expect(ensureRangeDeployHostPatches).toHaveBeenCalledTimes(1)

    resetDbForTests()
    expect((await store(handoffId)).status).toBe(409)
    expect(await consumeFromPage()).toBeNull()
  })

  it("leaves nothing for the server once the page took the file, although the task link came late", async () => {
    const handoffId = wizardHandoff()
    expect((await store(handoffId)).status).toBe(200)
    expect(await consumeFromPage()).toEqual(rules)
    expect(getHandoffById(handoffId)?.networkRulesJson).toBeUndefined()

    linkHandoffToTask(handoffId, "task-2")
    await finishTask("task-2")
    expect(ensureRangeDeployHostPatches).not.toHaveBeenCalled()
  })

  it("puts unapplied rules back once, but not over newer ones", async () => {
    await post(rules)
    const first = await take()
    expect((await post(rules, `?returned=${first.generation}`)).status).toBe(200)
    expect((await post(rules, `?returned=${first.generation}`)).status).toBe(409)
    const second = await take()
    expect(second.snapshot).toEqual(rules)
    await post(newer)
    expect((await post(rules, `?returned=${second.generation}`)).status).toBe(409)
    expect(await consumeFromPage()).toEqual(newer)
  })

  it.each(["stored in the file", "only in the handoff row"])("does not bring back old rules after newer ones, %s, were applied", async (where) => {
    await post(rules)
    const old = await take()
    const handoff = createDeployHandoff({ rangeId: "r1", username: "alice", networkRulesJson: JSON.stringify(newer) })
    linkHandoffToTask(handoff.id, "task-5")
    if (where === "stored in the file") await post(newer, `?handoffId=${handoff.id}`)
    await finishTask("task-5")
    expect(ensureRangeDeployHostPatches).toHaveBeenCalledTimes(1)
    expect((await post(rules, `?returned=${old.generation}`)).status).toBe(409)
    expect(await consumeFromPage()).toBeNull()
  })

  it("does not bring back rules that were discarded", async () => {
    await post(rules)
    const old = await take()
    await DELETE(new NextRequest("http://localhost/api/goad/instances/lab-1/pending-network", { method: "DELETE" }), {
      params: Promise.resolve({ instanceId: "lab-1" }),
    })
    expect((await post(rules, `?returned=${old.generation}`)).status).toBe(409)
  })

  it("still accepts the rules of a later deploy of the same instance", async () => {
    const first = wizardHandoff("task-3")
    await finishTask("task-3")
    expect((await store(first)).status).toBe(409)
    expect((await store(wizardHandoff("task-4"))).status).toBe(200)
    expect(await consumeFromPage()).toEqual(rules)
  })
})
