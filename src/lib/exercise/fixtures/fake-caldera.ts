import type { CalderaAbility, CalderaAgent, CalderaExecutor, CalderaLink, CalderaOperation } from "@/lib/exercise/caldera-client"

type FakeLink = CalderaLink & { executor?: CalderaExecutor }
type FakeOp = CalderaOperation & { chain: FakeLink[] }

/** An in-memory Caldera 5 API for tests, with the rules LUX depends on. */
export function fakeCaldera() {
  const state = {
    agents: [] as CalderaAgent[],
    abilities: [
      {
        ability_id: "ab-marker",
        name: "Create marker file",
        tactic: "execution",
        technique_id: "T1059",
        executors: [
          { platform: "linux", name: "sh", command: "touch /var/tmp/exercise-marker-a.txt", cleanup: ["rm /var/tmp/exercise-marker-a.txt"] },
          { platform: "windows", name: "psh", command: "New-Item C:\\ProgramData\\exercise-marker-a.txt" },
        ],
      },
      {
        ability_id: "ab-param",
        name: "Create named marker",
        tactic: "execution",
        technique_id: "T1059",
        executors: [{ platform: "linux", name: "sh", command: "touch #{marker.path}" }],
      },
    ] as CalderaAbility[],
    adversaries: [{ adversary_id: "adv-1", name: "Marker run" }],
    operations: [] as FakeOp[],
    facts: [] as Array<{ trait: string; value: string; source: string }>,
    calls: [] as string[],
    fail: null as null | ((call: string) => boolean),
    before: null as null | ((call: string) => void),
  }
  let n = 0
  const reply = (status: number, data: unknown) => ({
    ok: status < 400,
    status,
    text: async () => (typeof data === "string" ? data : JSON.stringify(data)),
  })

  function addAgent(paw: string, host: string, group: string, platform = "linux") {
    state.agents.push({ paw, host, group, platform, trusted: true, executors: platform === "linux" ? ["sh"] : ["psh", "cmd"] })
  }
  function addOperation(op: Partial<FakeOp> & { id: string }) {
    const full: FakeOp = { name: op.id, state: "running", adversary: { adversary_id: "adv-1" }, chain: [], ...op }
    state.operations.push(full)
    return full
  }

  async function fetch(url: string, init: { method?: string; body?: string }) {
    const path = new URL(url).pathname.replace("/api/v2", "")
    const method = init.method ?? "GET"
    const call = `${method} ${path}`
    state.calls.push(call)
    state.before?.(call)
    if (state.fail?.(call)) return reply(500, "boom")
    const body = init.body ? JSON.parse(init.body) : {}
    const [, kind, id, sub, subId, tail] = path.split("/")

    if (kind === "agents") return reply(200, state.agents)
    if (kind === "abilities") {
      if (!id) return reply(200, state.abilities)
      const found = state.abilities.find((a) => a.ability_id === id)
      return found ? reply(200, found) : reply(404, "not found")
    }
    if (kind === "adversaries") {
      if (!id) return reply(200, state.adversaries)
      const found = state.adversaries.find((a) => a.adversary_id === id)
      return found ? reply(200, found) : reply(404, "not found")
    }
    if (kind === "facts") {
      state.facts.push(body)
      return reply(200, body)
    }
    if (kind !== "operations") return reply(404, "not found")
    if (!id) {
      if (method === "GET") return reply(200, state.operations)
      return reply(200, addOperation({ ...body, id: `op-${++n}`, chain: [] }))
    }
    const op = state.operations.find((o) => o.id === id)
    if (!op) return reply(404, "not found")
    if (!sub) {
      if (method === "PATCH") {
        if (op.state === "finished") return reply(400, "This operation has already finished.")
        op.state = body.state
      }
      return reply(200, op)
    }
    if (sub === "potential-links") {
      if (method === "GET") return reply(200, [])
      if (!body.executor?.name || !body.executor?.command) return reply(400, "executor required")
      const agent = state.agents.find((a) => a.paw === body.paw)
      if (!agent || (op.group && agent.group !== op.group)) return reply(404, "agent not found")
      const link: FakeLink = { id: `link-${++n}`, paw: agent.paw, host: agent.host, status: -1, command: body.executor.command, ability: body.ability, executor: body.executor }
      op.chain.push(link)
      return reply(200, link)
    }
    const link = op.chain.find((l) => l.id === subId)
    if (!link) return reply(404, "not found")
    if (tail === "result") return reply(200, { link, result: "" })
    if (link.status >= 0 || link.status === -2) return reply(403, "Cannot update a finished link")
    link.status = body.status
    return reply(200, link)
  }

  return { ...state, state, addAgent, addOperation, fetch }
}
