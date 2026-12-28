import Database from "better-sqlite3"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { applyStoredChange, createLiveHost, revertStoredChange } from "@/lib/luxai/actions"
import { proposeRangeChange } from "@/lib/luxai/range-proposal"
import { bindLuxaiDbForTests, createSession, getChangeForUser, insertChange, setChangeAfterText } from "@/lib/luxai/store"
import type { LuxaiHost } from "@/lib/luxai/tools"

const ludus = vi.hoisted(() => ({ request: vi.fn(), get: vi.fn() }))
vi.mock("@/lib/ludus/ludus-client", async (original) => ({
  ...(await original<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: ludus.request,
  ludusGet: ludus.get,
}))
vi.mock("@/lib/hotclone/guard", () => ({ hotcloneRangeGuard: () => ({ allowed: true }) }))

const STOCK = "ludus:\n  - vm_name: stock\n"
const LAB = "ludus:\n  - vm_name: dc01\n"

let ranges: Map<string, string>
let descriptions: Map<string, string>
let failWrite: string
let host: LuxaiHost
let writes: string[]

beforeEach(() => {
  bindLuxaiDbForTests(new Database(":memory:"))
  ranges = new Map([["lab", STOCK]])
  descriptions = new Map()
  failWrite = ""
  writes = []
  host = {
    readConfig: async (_key: string, id: string) => {
      const text = ranges.get(id)
      if (text === undefined) throw new Error("missing")
      return text
    },
    writeConfig: async (_key: string, id: string, text: string) => {
      if (failWrite) throw new Error(failWrite)
      writes.push(text)
      ranges.set(id, text)
    },
    readRange: async (_key: string, id: string) => ({ rangeID: id, description: descriptions.get(id) }),
    createRange: vi.fn(async (_key: string, id: string, _name: string, marker: string) => {
      if (ranges.has(id)) throw new Error(`Range ${id} already exists.`)
      descriptions.set(id, marker)
      ranges.set(id, STOCK)
    }),
    renderGoadConfig: async () => LAB,
    startGoadDeploy: vi.fn(async () => "goad-1"),
    deploy: vi.fn(async () => undefined),
  } as unknown as LuxaiHost
})

type Kind = Parameters<typeof applyStoredChange>[0]
const store = (kind: Kind, rangeId: string, beforeText: string, after: unknown) =>
  insertChange({
    sessionId: createSession("alice", "c").id, username: "alice", rangeId, kind, summary: "s", preview: "p",
    beforeText, afterText: typeof after === "string" ? after : JSON.stringify(after), revertable: false,
  }).id
/** What the changes route does: read the stored row, and keep what the apply learned. */
const apply = (id: string) => {
  const change = getChangeForUser("alice", id)!
  return applyStoredChange(change.kind, change.rangeId, change.beforeText, change.afterText, host, "k",
    (text) => setChangeAfterText("alice", id, text))
}
const goad = (create: { name: string; rangeId: string } | null = null) =>
  ({ lab: "GOAD-Mini", extensions: [], args: "-t install", create, rules: [] })

describe("uploads to an existing range", () => {
  it.each([
    ["goad_deploy", goad()],
    ["range_create", { name: "lab", rangeId: "lab", create: false, lab: "GOAD-Mini" }],
    ["range_create", { name: "lab", rangeId: "lab", create: false, yaml: LAB }],
    ["range_config", LAB],
  ] as Array<[Kind, unknown]>)("%s refuses a config edited since the proposal", async (kind, after) => {
    const id = store(kind, "lab", STOCK, after)
    ranges.set("lab", "ludus:\n  - vm_name: edited\n")
    await expect(apply(id)).rejects.toThrow(/changed after this proposal/)
    expect(writes).toEqual([])
    expect(host.startGoadDeploy).not.toHaveBeenCalled()
  })

  it("applies a GOAD deploy when the config is the one it was based on, and can be retried", async () => {
    const id = store("goad_deploy", "lab", STOCK, goad())
    vi.mocked(host.startGoadDeploy).mockRejectedValueOnce(new Error("SSH down"))
    await expect(apply(id)).rejects.toThrow(/SSH down/)
    expect(await apply(id)).toContain("goad-1")
  })

  it("refuses a stored proposal that never recorded a baseline", async () => {
    await expect(apply(store("goad_deploy", "lab", "", goad()))).rejects.toThrow(/no record/)
    expect(writes).toEqual([])
  })

  it("does not replace the config with only the rules when the range cannot be read", async () => {
    const rules = [{ name: "a", vlanSrc: "10", vlanDst: "20", protocol: "tcp", ports: "443", action: "ACCEPT" }]
    const id = store("range_create", "lab", STOCK, { name: "lab", rangeId: "lab", create: false, rules })
    host.readConfig = async () => { throw new Error("Ludus offline") }
    await expect(apply(id)).rejects.toThrow(/offline/)
    expect(writes).toEqual([])
  })
})

describe("uploads to a range the proposal creates", () => {
  const cases: Array<[Kind, unknown]> = [
    ["range_create", { name: "New", rangeId: "new", create: true, yaml: LAB }],
    ["goad_deploy", goad({ name: "New", rangeId: "new" })],
  ]

  it.each(cases)("%s refuses a range that someone else created first", async (kind, after) => {
    const id = store(kind, "new", "", after)
    ranges.set("new", "ludus:\n  - vm_name: theirs\n")
    await expect(apply(id)).rejects.toThrow(/already exists/)
    await expect(apply(id)).rejects.toThrow(/already exists/)
    expect(writes).toEqual([])
  })

  it.each(cases)("%s retries a failed upload without creating the range again", async (kind, after) => {
    const id = store(kind, "new", "", after)
    failWrite = "upload failed"
    await expect(apply(id)).rejects.toThrow(/upload failed/)
    failWrite = ""
    await apply(id)
    expect(host.createRange).toHaveBeenCalledTimes(1)
    expect(ranges.get("new")?.trim()).toBe(LAB.trim())
  })

  it.each(cases)("%s uploads nothing when the new range cannot be read", async (kind, after) => {
    const id = store(kind, "new", "", after)
    const read = host.readConfig
    host.readConfig = async () => { throw new Error("Ludus offline") }
    await expect(apply(id)).rejects.toThrow(/was created, but its config could not be read.*offline/)
    host.readConfig = read
    ranges.set("new", "ludus:\n  - vm_name: edited\n")
    await expect(apply(id)).rejects.toThrow(/no record/)
    expect(writes).toEqual([])
  })

  it.each(cases)("%s uploads when Ludus says the new range has no config", async (kind, after) => {
    const read = host.readConfig
    host.readConfig = async (key, id) => {
      if (writes.length === 0) throw Object.assign(new Error("none"), { ludusStatus: 404 })
      return read(key, id)
    }
    await apply(store(kind, "new", "", after))
    expect(writes).toHaveLength(1)
  })

  it.each([
    ["has no marker", () => { descriptions.set("new", "theirs") }],
    ["hides its description", () => { descriptions.delete("new") }],
  ])("does not retry in a range that %s, although its config is the stock one", async (_why, replace) => {
    for (const [kind, after] of cases) {
      ranges.delete("new")
      const id = store(kind, "new", "", after)
      failWrite = "upload failed"
      await expect(apply(id)).rejects.toThrow(/upload failed/)
      failWrite = ""
      replace()
      await expect(apply(id)).rejects.toThrow(/cannot confirm that range new/)
    }
    expect(writes).toEqual([])
  })

  it.each(cases)("%s does not retry over an edit made after its own creation", async (kind, after) => {
    const id = store(kind, "new", "", after)
    failWrite = "upload failed"
    await expect(apply(id)).rejects.toThrow(/upload failed/)
    failWrite = ""
    ranges.set("new", "ludus:\n  - vm_name: edited\n")
    await expect(apply(id)).rejects.toThrow(/changed after this proposal/)
    expect(writes).toEqual([])
  })
})

describe("placeholders in a stored proposal", () => {
  const bad = "ludus:\n  - vm_name: dc01\n    windows:\n      password: [redacted-3]\n"
  it.each([
    ["range_config", "lab", bad],
    ["range_config", "lab", "ludus:\n  - vm_name: dc01\n    password:\n      - redacted\n"],
    ["range_create", "lab", { name: "lab", rangeId: "lab", create: false, yaml: bad }],
    ["range_create", "new", { name: "New", rangeId: "new", create: true, yaml: bad }],
  ] as Array<[Kind, string, unknown]>)("%s for %s is refused before anything changes", async (kind, rangeId, after) => {
    await expect(apply(store(kind, rangeId, rangeId === "lab" ? STOCK : "", after))).rejects.toThrow(/placeholder/)
    expect(writes).toEqual([])
    expect(host.createRange).not.toHaveBeenCalled()
  })

  it("is refused in a rendered GOAD config, a block-list placeholder, and a revert", async () => {
    host.renderGoadConfig = async () => bad
    await expect(apply(store("goad_deploy", "lab", STOCK, goad()))).rejects.toThrow(/placeholder/)
    const list = "ludus:\n  - vm_name: dc01\n    password:\n      - redacted-3\n"
    await expect(apply(store("range_config", "lab", STOCK, list))).rejects.toThrow(/placeholder/)
    await expect(revertStoredChange("range_config", "lab", bad, STOCK, host, "k")).rejects.toThrow(/placeholder/)
    expect(writes).toEqual([])
  })
})

it("a GOAD proposal for an existing range stores the config it was based on", async () => {
  const by = { host, apiKey: "k", username: "alice", sessionId: createSession("alice", "c").id }
  const spec = { lab: "GOAD-Mini", extensions: [], args: "-t install", summary: "s", preview: "p" }
  const existing = await proposeRangeChange(by, { ...spec, rangeId: "lab" })
  expect(getChangeForUser("alice", existing.id)?.beforeText).toBe(STOCK)
  expect(await apply(existing.id)).toContain("goad-1")
  const fresh = await proposeRangeChange(by, { ...spec, rangeId: "new", create: { name: "New", rangeId: "new" } })
  expect(await apply(fresh.id)).toContain("goad-1")
})

it("the live host does not count someone else's range as created", async () => {
  ludus.request.mockImplementation(async (path: string) => path === "/user"
    ? { status: 200, data: [{ userID: "AL", name: "alice" }] }
    : { status: 409, error: "Range ID new already in use" })
  ludus.get.mockResolvedValue({ status: 200, data: { rangeID: "new" } })
  const live = createLiveHost(
    { username: "alice", apiKey: "k", isAdmin: false } as Parameters<typeof createLiveHost>[0],
    {} as Parameters<typeof createLiveHost>[1],
  )
  await expect(live.createRange("k", "new", "New", "m")).rejects.toThrow(/already exists, and this proposal did not create it/)
})
