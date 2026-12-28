import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  ludusRequest: vi.fn(),
  ludusFetch: vi.fn(),
  setOwnership: vi.fn(),
  removeOwnership: vi.fn(),
  insertLuxDeployTagRun: vi.fn(() => "run1"),
  updateLuxDeployTagRunLudusLogId: vi.fn(),
  correlate: vi.fn(async () => null),
  settings: { ludusUrl: "https://ludus:8080", rootApiKey: "" },
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: mocks.ludusRequest,
  ludusRangeCreateApiKey: (session: string | undefined, root: string | undefined) => (session || "").trim() || (root || "").trim(),
}))
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: mocks.ludusFetch }))
vi.mock("@/lib/range/range-ownership-store", () => ({ setOwnership: mocks.setOwnership, removeOwnership: mocks.removeOwnership }))
vi.mock("@/lib/logs/range-log-markers-store", () => ({
  insertLuxDeployTagRun: mocks.insertLuxDeployTagRun,
  updateLuxDeployTagRunLudusLogId: mocks.updateLuxDeployTagRunLudusLogId,
}))
vi.mock("@/lib/range/range-ludus-log-correlate", () => ({ correlateLudusLogIdAfterRangeAction: mocks.correlate }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => mocks.settings }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn() }))
vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: vi.fn() }))

import {
  createRangeForOwner,
  deleteRangeAndWait,
  deleteRangeVmsAndWait,
  deployRange,
  extractLudusLogFailureTail,
  getRange,
  getRangeConfigYaml,
  isLudusNotFound,
  ludusRangeTiming,
  powerRange,
  putRangeConfigYaml,
  readRangeLogsTail,
  waitRangeSettled,
} from "@/lib/hotclone/ludus-range"
import { HotcloneError } from "@/lib/hotclone/errors"

/** `confirm` that lets the delete go ahead. */
const yes = { confirm: async () => {} }
const idle = () => ({ status: 200, data: { rangeNumber: 7, rangeState: "SUCCESS", VMs: [] } })

type Res = { data?: unknown; error?: string; status: number }
/** Routes `ludusRequest(path, opts)` to a handler keyed by "METHOD path-prefix". */
function route(table: Array<[string, (path: string, opts: { method?: string; body?: unknown }) => Res]>) {
  mocks.ludusRequest.mockImplementation(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
    const method = opts.method ?? "GET"
    for (const [key, fn] of table) {
      const [m, prefix] = key.split(" ")
      if (m === method && path.startsWith(prefix!)) return fn(path, opts)
    }
    throw new Error(`unrouted ${method} ${path}`)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.settings.rootApiKey = ""
  ludusRangeTiming.pollMs = 1
  ludusRangeTiming.settleGraceMs = 60_000
  ludusRangeTiming.deleteMaxMs = 2_000
  ludusRangeTiming.settleMaxMs = 2_000
})

describe("createRangeForOwner", () => {
  it("resolves the owner from GET /user, creates, assigns, and records ownership", async () => {
    route([
      ["GET /user", () => ({ status: 200, data: [{ userID: "AL1", name: "alice", isAdmin: true }] })],
      ["POST /ranges/create", () => ({ status: 200, data: { rangeNumber: 7 } })],
      ["POST /ranges/assign/AL1/LAB7", () => ({ status: 200, data: {} })],
    ])
    const out = await createRangeForOwner({ apiKey: "k", rangeId: "LAB7", name: "Lab", ownerHint: "alice", assignedBy: "admin" })
    expect(out).toEqual({ userId: "AL1", rangeNumber: 7 })
    const create = mocks.ludusRequest.mock.calls.find((c) => c[0] === "/ranges/create")!
    expect(create[1]).toMatchObject({ useAdminEndpoint: true, body: { rangeID: "LAB7", name: "Lab", userID: ["AL1"] } })
    expect(mocks.setOwnership).toHaveBeenCalledWith("LAB7", "AL1", "admin")
  })

  it("assigns a hotclone-owned range with the admin key, not ROOT or the owner key", async () => {
    mocks.settings.rootApiKey = "ROOT.not-for-assign"
    route([
      ["GET /user", () => ({ status: 200, data: [{ userID: "hotclone", name: "hotclone", isAdmin: false }] })],
      ["POST /ranges/create", () => ({ status: 200, data: { rangeNumber: 2 } })],
      ["POST /ranges/assign/hotclone/HCGLDTB6", () => ({ status: 201, data: {} })],
    ])
    await createRangeForOwner({
      apiKey: "hotclone-key",
      adminApiKey: "admin-key",
      rangeId: "HCGLDTB6",
      name: "Source",
      ownerHint: "hotclone",
      assignedBy: "ludusadmin",
    })
    const assignCalls = mocks.ludusRequest.mock.calls.filter((c) => String(c[0]).startsWith("/ranges/assign/"))
    expect(assignCalls).toHaveLength(1)
    expect(assignCalls[0]![1]).toMatchObject({ method: "POST", apiKey: "admin-key" })
  })

  it("does not assign with the hotclone key or ROOT when no admin key is available", async () => {
    mocks.settings.rootApiKey = "ROOT.not-for-assign"
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    route([
      ["GET /user", () => ({ status: 200, data: [{ userID: "hotclone", name: "hotclone", isAdmin: false }] })],
      ["POST /ranges/create", () => ({ status: 200, data: { rangeNumber: 2 } })],
    ])
    await createRangeForOwner({
      apiKey: "hotclone-key",
      rangeId: "HCGLDTB6",
      name: "Source",
      ownerHint: "hotclone",
      assignedBy: "ludusadmin",
    })
    expect(mocks.ludusRequest.mock.calls.some((c) => String(c[0]).startsWith("/ranges/assign/"))).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("assign HCGLDTB6 to hotclone skipped"))
    warn.mockRestore()
  })

  it("maps a conflict to target_exists", async () => {
    route([
      ["GET /user", () => ({ status: 200, data: [{ userID: "AL1", name: "alice" }] })],
      ["POST /ranges/create", () => ({ status: 409, error: "range already exists" })],
    ])
    await expect(
      createRangeForOwner({ apiKey: "k", rangeId: "LAB7", name: "Lab", ownerHint: "alice", assignedBy: "admin" }),
    ).rejects.toMatchObject({ code: "target_exists" })
  })
})

describe("reads", () => {
  it("getRange flags a 404 as not found", async () => {
    route([["GET /range?", () => ({ status: 404, error: "not found" })]])
    const err = await getRange("k", "LAB7").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HotcloneError)
    expect(isLudusNotFound(err)).toBe(true)
  })

  it("getRangeConfigYaml unwraps { result }", async () => {
    route([["GET /range/config", () => ({ status: 200, data: { result: "ludus: []\n" } })]])
    expect(await getRangeConfigYaml("k", "LAB7")).toBe("ludus: []\n")
  })
})

describe("putRangeConfigYaml", () => {
  it("uploads multipart with force", async () => {
    mocks.ludusFetch.mockResolvedValue(new Response("{}", { status: 200 }))
    await putRangeConfigYaml("k", "LAB 7", "ludus: []\n")
    const [url, init] = mocks.ludusFetch.mock.calls[0]!
    expect(url).toBe("https://ludus:8080/api/v2/range/config?rangeID=LAB%207")
    expect(init.method).toBe("PUT")
    expect(init.headers).toEqual({ "X-API-KEY": "k" })
    const form = init.body as FormData
    expect(form.get("force")).toBe("true")
    expect(await (form.get("file") as Blob).text()).toBe("ludus: []\n")
  })

  it("throws ludus_error on failure", async () => {
    mocks.ludusFetch.mockResolvedValue(new Response(JSON.stringify({ error: "bad yaml" }), { status: 400 }))
    await expect(putRangeConfigYaml("k", "LAB7", "x")).rejects.toMatchObject({ code: "ludus_error" })
  })
})

describe("deployRange", () => {
  it("records a tag deploy for Range Logs", async () => {
    route([["POST /range/deploy", () => ({ status: 200, data: {} })]])
    const { requestedAt } = await deployRange("k", "LAB7", "network,assign-ip,dns-rewrites", "alice")
    expect(mocks.ludusRequest.mock.calls[0]![1]).toMatchObject({ body: { tags: "network,assign-ip,dns-rewrites" } })
    expect(mocks.insertLuxDeployTagRun).toHaveBeenCalledWith({
      rangeId: "LAB7",
      username: "alice",
      tagsCsv: "network,assign-ip,dns-rewrites",
      requestedAt,
    })
  })

  it("sends no body and no marker for a full deploy", async () => {
    route([["POST /range/deploy", () => ({ status: 200, data: {} })]])
    await deployRange("k", "LAB7", null, "alice")
    expect(mocks.ludusRequest.mock.calls[0]![1].body).toBeUndefined()
    expect(mocks.insertLuxDeployTagRun).not.toHaveBeenCalled()
  })
})

describe("waitRangeSettled", () => {
  it("ignores the previous terminal state until the deploy is seen in flight", async () => {
    const states = ["SUCCESS", "DEPLOYING", "DEPLOYING", "ERROR"]
    route([["GET /range?", () => ({ status: 200, data: { rangeState: states.shift() ?? "ERROR" } })]])
    expect(await waitRangeSettled("k", "LAB7", { requestedAt: Date.now() })).toBe("ERROR")
    expect(states).toHaveLength(0)
  })

  it("accepts a terminal state whose lastDeployment is after the request", async () => {
    const requestedAt = Date.now()
    route([["GET /range?", () => ({ status: 200, data: { rangeState: "SUCCESS", lastDeployment: new Date(requestedAt + 1000).toISOString() } })]])
    expect(await waitRangeSettled("k", "LAB7", { requestedAt })).toBe("SUCCESS")
  })

  it("returns ABORTED when cancelled", async () => {
    route([["GET /range?", () => ({ status: 200, data: { rangeState: "DEPLOYING" } })]])
    expect(await waitRangeSettled("k", "LAB7", { requestedAt: Date.now(), cancelled: () => true })).toBe("ABORTED")
  })
})

describe("powerRange and deleteRangeAndWait", () => {
  it("powers the range's VMs by name", async () => {
    route([
      ["GET /range?", () => ({ status: 200, data: { rangeNumber: 7, VMs: [{ name: "LAB7-dc" }, { name: "LAB7-ws" }] } })],
      ["PUT /range/poweroff", () => ({ status: 200, data: {} })],
    ])
    await powerRange("k", "LAB7", false)
    const put = mocks.ludusRequest.mock.calls.find((c) => String(c[0]).startsWith("/range/poweroff"))!
    expect(put[1].body).toEqual({ machines: ["LAB7-dc", "LAB7-ws"] })
  })

  it("treats a 404 as already deleted", async () => {
    route([["GET /range?", () => ({ status: 404, error: "gone" })]])
    await deleteRangeAndWait("k", "LAB7", yes)
    expect(mocks.ludusRequest.mock.calls.some((c) => c[1]?.method === "DELETE")).toBe(false)
    expect(mocks.removeOwnership).toHaveBeenCalledWith("LAB7")
  })

  it("deletes with force and waits until the range is gone", async () => {
    let deleted = false
    route([
      ["GET /range?", () => (deleted ? { status: 404, error: "gone" } : { status: 200, data: { rangeState: "SUCCESS" } })],
      ["DELETE /range?", (path) => {
        expect(path).toBe("/range?rangeID=LAB7&force=true")
        deleted = true
        return { status: 200, data: {} }
      }],
    ])
    await deleteRangeAndWait("k", "LAB7", yes)
    expect(deleted).toBe(true)
    expect(mocks.removeOwnership).toHaveBeenCalledWith("LAB7")
  })
})

describe("the confirm of a delete", () => {
  const deletes = () => mocks.ludusRequest.mock.calls.filter((c) => c[1]?.method === "DELETE")
  const no = { confirm: async () => { throw new HotcloneError("target_exists", "changed") } }

  it("stops both deletes when it rejects", async () => {
    route([["GET /range?", idle], ["DELETE /range", () => ({ status: 200, data: {} })]])
    await expect(deleteRangeAndWait("k", "LAB7", no)).rejects.toMatchObject({ code: "target_exists" })
    await expect(deleteRangeVmsAndWait("k", "LAB7", no)).rejects.toMatchObject({ code: "target_exists" })
    expect(deletes()).toEqual([])
  })

  it.each([
    ["Ludus never answers", { status: 0, error: "timeout" }],
    ["the state stays in flight", { status: 200, data: { rangeState: "DEPLOYING" } }],
    ["the state is missing", { status: 200, data: { rangeNumber: 7 } }],
    ["the key may not read the range", { status: 403, error: "forbidden" }],
  ])("sends no delete when %s", async (_why, answer) => {
    ludusRangeTiming.deleteMaxMs = 10
    route([["GET /range?", () => answer], ["DELETE /range?", () => ({ status: 200, data: {} })]])
    await expect(deleteRangeAndWait("k", "LAB7", yes)).rejects.toMatchObject({ code: "ludus_error" })
    expect(deletes()).toEqual([])
  })
})

describe("deleteRangeVmsAndWait", () => {
  it("destroys range VMs and waits until only router or zero VMs remain", async () => {
    const snapshots = [
      { rangeState: "SUCCESS", VMs: [{ name: "LAB7-dc01" }] },
      { rangeState: "DESTROYING", VMs: [{ name: "LAB7-router-debian13-x64" }, { name: "LAB7-dc01" }] },
      { rangeState: "DESTROYING", VMs: [{ name: "LAB7-router-debian13-x64" }] },
      { rangeState: "SUCCESS", VMs: [{ name: "LAB7-router-debian13-x64" }] },
    ]
    let calledDelete = false
    route([
      ["DELETE /range/LAB7/vms", () => {
        calledDelete = true
        return { status: 200, data: {} }
      }],
      ["GET /range?", () => ({ status: 200, data: snapshots.shift() ?? { rangeState: "SUCCESS", VMs: [] } })],
    ])
    await deleteRangeVmsAndWait("k", "LAB7", yes)
    expect(calledDelete).toBe(true)
    expect(snapshots).toHaveLength(0)
  })

  it("handles 404 from DELETE gracefully", async () => {
    route([["GET /range?", idle], ["DELETE /range/LAB7/vms", () => ({ status: 404, error: "not found" })]])
    await deleteRangeVmsAndWait("k", "LAB7", yes)
  })

  it("throws when Ludus rejects the destroy request", async () => {
    route([["GET /range?", idle], ["DELETE /range/LAB7/vms", () => ({ status: 500, error: "proxmox locked" })]])
    await expect(deleteRangeVmsAndWait("k", "LAB7", yes)).rejects.toMatchObject({ code: "ludus_error" })
  })

  it("throws on timeout if non-router VMs remain", async () => {
    ludusRangeTiming.deleteMaxMs = 10
    route([
      ["DELETE /range/LAB7/vms", () => ({ status: 200, data: {} })],
      ["GET /range?", () => ({ status: 200, data: { rangeState: "SUCCESS", VMs: [{ name: "LAB7-stuck" }] } })],
    ])
    await expect(deleteRangeVmsAndWait("k", "LAB7", yes)).rejects.toMatchObject({ code: "ludus_error" })
  })
})

describe("extractLudusLogFailureTail and readRangeLogsTail", () => {
  it("strips ANSI escapes and picks the fatal Ansible error line", () => {
    const raw = [
      "PLAY [Configure range network] ****",
      "\x1b[0;31mfatal: [HCBPDESD-router]: FAILED! => {\"msg\": \"role missing\"}\x1b[0m",
      "PLAY RECAP ****",
    ].join("\n")
    const out = extractLudusLogFailureTail(raw, 5)
    expect(out.lines).toHaveLength(3)
    expect(out.summary).toBe('fatal: [HCBPDESD-router]: FAILED! => {"msg": "role missing"}')
  })

  // Shape of a real log: one VM fails, Ansible finishes the others, and the
  // recap ends with localhost, which did not fail.
  const failedVm = `fatal: [LAB-W11]: FAILED! => {"msg": "'ansible_system' is undefined"}`
  const rest = Array.from({ length: 30 }, (_, i) => `ok: [LAB-DC0${i % 2}]`)
  const recap = [
    "PLAY RECAP ****",
    "LAB-W11    : ok=2   changed=0  unreachable=0  failed=1  skipped=0  rescued=0  ignored=0",
    "localhost  : ok=50  changed=18 unreachable=0  failed=0  skipped=14 rescued=0  ignored=0",
  ]

  it("reports a failure that is further back than the tail, and logs it", () => {
    const out = extractLudusLogFailureTail(["TASK [Include tasks for macOS] ***", failedVm, ...rest, ...recap].join("\n"))
    expect(out.summary).toBe(failedVm)
    expect(out.lines).toHaveLength(21)
    expect(out.lines[0]).toBe(failedVm)
    expect(out.lines.at(-1)).toMatch(/^localhost/)
  })

  it("does not blame an ignored failure or a retry", () => {
    const out = extractLudusLogFailureTail(
      [
        "TASK [Configure] ***",
        failedVm,
        "TASK [Set static IP] ***",
        'fatal: [LAB-DC01]: FAILED! => {"msg": "async timeout"}',
        "...ignoring",
        "FAILED - RETRYING: [localhost]: Wait for VM to acquire an IP address (30 retries left).",
        ...recap,
      ].join("\n"),
    )
    expect(out.summary).toBe(failedVm)
  })

  it("names the VM that failed in the recap when the log has no failure line", () => {
    expect(extractLudusLogFailureTail([...rest, ...recap].join("\n")).summary).toMatch(/^LAB-W11 .*failed=1/)
  })

  it("adds the message when the log format puts it on its own line", () => {
    const out = extractLudusLogFailureTail(
      ["fatal: [LAB-W11]: FAILED! =>", "    changed: false", "    msg: role missing", ...recap].join("\n"),
    )
    expect(out.summary).toBe("fatal: [LAB-W11]: FAILED! => msg: role missing")
  })

  it("reads /range/logs?rangeID=… and returns empty on failure", async () => {
    route([["GET /range/logs?", () => ({ status: 200, data: { result: "TASK [x]\nERROR! the role 'foo' was not found\n" } })]])
    const ok = await readRangeLogsTail("k", "HCBPDESD")
    expect(ok.summary).toBe("ERROR! the role 'foo' was not found")

    route([["GET /range/logs?", () => ({ status: 500, error: "boom" })]])
    expect(await readRangeLogsTail("k", "HCBPDESD")).toEqual({ lines: [], summary: null })
  })
})
