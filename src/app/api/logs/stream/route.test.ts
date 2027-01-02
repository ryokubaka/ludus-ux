import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { GET } from "@/app/api/logs/stream/route"
import { resolveSession } from "@/lib/session/session"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { ludusGet } from "@/lib/ludus/ludus-client"
import { getSettings } from "@/lib/settings/settings-store"
import { isRootProxmoxSshConfigured } from "@/lib/ssh/root-ssh-auth"
import { readGoadLogTail } from "@/lib/logs/goad-log-tail-cache"
import {
  DEPLOY_LOG_ROTATE_COMMENT,
  parseDeployLogStreamCursor,
} from "@/lib/logs/deploy-log-stream-cursor"

vi.mock("@/lib/session/session", () => ({
  resolveSession: vi.fn(),
}))

vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: vi.fn(),
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusGet: vi.fn(),
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: vi.fn(),
}))

vi.mock("@/lib/ssh/proxmox-ssh", () => ({
  sshExec: vi.fn(),
}))

vi.mock("@/lib/ssh/root-ssh-auth", () => ({
  isRootProxmoxSshConfigured: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-wall-clock", () => ({
  refreshLudusWallClockFromSsh: vi.fn(async () => {}),
}))

vi.mock("@/lib/ludus/ludus-wall-clock-bridge", () => ({
  getCachedLudusWallHmsOrUtc: vi.fn(() => "12:00:00"),
}))

vi.mock("@/lib/logs/goad-log-tail-cache", () => ({
  readGoadLogTail: vi.fn(),
  readGoadHostLogTail: (...args: unknown[]) => (readGoadLogTail as (...a: unknown[]) => unknown)(...args),
}))

vi.mock("@/lib/goad/goad-ludus-reconcile", () => ({
  readLudusAnsibleLogMtimeMs: vi.fn(async () => null),
}))

async function readStreamText(res: Response): Promise<string> {
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let out = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += dec.decode(value, { stream: true })
  }
  out += dec.decode()
  return out
}

function parseSseFrames(text: string): {
  dataLines: string[]
  ids: string[]
  comments: string[]
} {
  const dataLines: string[] = []
  const ids: string[] = []
  const comments: string[] = []
  for (const raw of text.split("\n")) {
    if (raw.startsWith("data: ")) dataLines.push(raw.slice(6))
    else if (raw.startsWith("id: ")) ids.push(raw.slice(4).trim())
    else if (raw.startsWith(":")) comments.push(raw.trim())
  }
  return { dataLines, ids, comments }
}

describe("GET /api/logs/stream", () => {
  const origStreamMax = process.env.LOG_STREAM_MAX_MS

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.LOG_STREAM_MAX_MS = "50"
    vi.mocked(resolveSession).mockResolvedValue({
      userID: "hotclone",
      apiKey: "HOT.secret",
      isAdmin: true,
    } as never)
    vi.mocked(liveSessionIsAdmin).mockResolvedValue(true)
    vi.mocked(resolveAdminImpersonationFromRequest).mockResolvedValue({
      apiKey: null,
      userId: null,
    } as never)
    vi.mocked(getSettings).mockReturnValue({
      sshHost: "10.0.20.200",
      sshPort: 22,
      proxmoxSshUser: "root",
      proxmoxSshPassword: "pw",
    } as never)
    vi.mocked(isRootProxmoxSshConfigured).mockReturnValue(true)
    vi.mocked(readGoadLogTail).mockResolvedValue({ ok: true, lines: [] })
  })

  afterEach(() => {
    if (origStreamMax === undefined) delete process.env.LOG_STREAM_MAX_MS
    else process.env.LOG_STREAM_MAX_MS = origStreamMax
  })

  it("rotates on LOG_STREAM_MAX_MS with cursor and resumes without replaying earlier lines", async () => {
    const firstBatch = ["PLAY [Deploy VMs]", "TASK [Clone DC01]", "ok: [DC01]"]
    const secondBatch = [...firstBatch, "TASK [Install tools]", "changed: [DC01]"]
    const firstGoad = ["goad line 1"]
    const secondGoad = ["goad line 1", "goad line 2"]

    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { data: { cursor: 0, result: firstBatch.join("\n") }, status: 200 }
      }
      return { data: { rangeState: "DEPLOYING", rangeID: "HCGLZIBJ" }, status: 200 }
    })
    vi.mocked(readGoadLogTail).mockResolvedValue({ ok: true, lines: firstGoad })

    const res1 = await GET(new NextRequest("http://localhost/api/logs/stream?rangeId=HCGLZIBJ"))
    const frames1 = parseSseFrames(await readStreamText(res1))

    const ludus1 = frames1.dataLines.filter((l) => l.startsWith("[LUDUS] "))
    const goad1 = frames1.dataLines.filter((l) => l.startsWith("[GOAD] "))
    expect(ludus1).toHaveLength(3)
    expect(goad1).toHaveLength(1)
    expect(frames1.dataLines.some((l) => l.startsWith("[DONE] "))).toBe(false)
    expect(frames1.comments).toContain(DEPLOY_LOG_ROTATE_COMMENT)

    const lastCursor = parseDeployLogStreamCursor(frames1.ids[frames1.ids.length - 1] ?? "")
    expect(lastCursor).toEqual({ ludusOffset: 3, goadOffset: 1 })

    // Reconnect after rotation using the emitted cursor; only new lines should appear.
    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { data: { cursor: 0, result: secondBatch.join("\n") }, status: 200 }
      }
      return { data: { rangeState: "DEPLOYING", rangeID: "HCGLZIBJ" }, status: 200 }
    })
    vi.mocked(readGoadLogTail).mockResolvedValue({ ok: true, lines: secondGoad })

    const res2 = await GET(
      new NextRequest(
        `http://localhost/api/logs/stream?rangeId=HCGLZIBJ&ludusOffset=${lastCursor!.ludusOffset}&goadOffset=${lastCursor!.goadOffset}&wasDeploying=true`,
      ),
    )
    const frames2 = parseSseFrames(await readStreamText(res2))

    const ludus2 = frames2.dataLines.filter((l) => l.startsWith("[LUDUS] "))
    const goad2 = frames2.dataLines.filter((l) => l.startsWith("[GOAD] "))
    expect(ludus2).toEqual([
      "[LUDUS] [12:00:00] TASK [Install tools]",
      "[LUDUS] [12:00:00] changed: [DC01]",
    ])
    expect(goad2).toEqual(["[GOAD] [12:00:00] goad line 2"])
    expect(parseDeployLogStreamCursor(frames2.ids[frames2.ids.length - 1] ?? "")).toEqual({
      ludusOffset: 5,
      goadOffset: 2,
    })
  })

  it("emits skipped offset cursor on snapshotStart=true so rotation does not replay pre-existing lines", async () => {
    const preExisting = ["old line 1", "old line 2", "old line 3"]
    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { data: { cursor: 0, result: preExisting.join("\n") }, status: 200 }
      }
      return { data: { rangeState: "DEPLOYING", rangeID: "HCGLZIBJ" }, status: 200 }
    })
    vi.mocked(readGoadLogTail).mockResolvedValue({ ok: true, lines: ["old goad 1"] })

    const res1 = await GET(
      new NextRequest("http://localhost/api/logs/stream?rangeId=HCGLZIBJ&snapshotStart=true"),
    )
    const frames1 = parseSseFrames(await readStreamText(res1))
    expect(frames1.dataLines.filter((l) => l.startsWith("[LUDUS] ") || l.startsWith("[GOAD] "))).toEqual([])
    expect(frames1.comments).toContain(DEPLOY_LOG_ROTATE_COMMENT)
    const cursor = parseDeployLogStreamCursor(frames1.ids[frames1.ids.length - 1] ?? "")
    expect(cursor).toEqual({ ludusOffset: 3, goadOffset: 1 })

    // Reconnect with that cursor and one new line -> pre-existing lines stay skipped.
    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { data: { cursor: 0, result: [...preExisting, "fresh line 4"].join("\n") }, status: 200 }
      }
      return { data: { rangeState: "DEPLOYING", rangeID: "HCGLZIBJ" }, status: 200 }
    })

    const res2 = await GET(
      new NextRequest(
        `http://localhost/api/logs/stream?rangeId=HCGLZIBJ&ludusOffset=${cursor!.ludusOffset}&goadOffset=${cursor!.goadOffset}&wasDeploying=true`,
      ),
    )
    const frames2 = parseSseFrames(await readStreamText(res2))
    expect(frames2.dataLines.filter((l) => l.startsWith("[LUDUS] "))).toEqual([
      "[LUDUS] [12:00:00] fresh line 4",
    ])
  })

  it("resets offset to 0 if the remote log shrinks or starts a new deploy", async () => {
    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { data: { cursor: 0, result: "new deploy line 1\nnew deploy line 2" }, status: 200 }
      }
      return { data: { rangeState: "DEPLOYING", rangeID: "HCGLZIBJ" }, status: 200 }
    })
    vi.mocked(readGoadLogTail).mockResolvedValue({ ok: true, lines: ["fresh goad 1"] })

    const res = await GET(
      new NextRequest("http://localhost/api/logs/stream?rangeId=HCGLZIBJ&ludusOffset=500&goadOffset=50"),
    )
    const frames = parseSseFrames(await readStreamText(res))
    expect(frames.dataLines.filter((l) => l.startsWith("[LUDUS] "))).toEqual([
      "[LUDUS] [12:00:00] new deploy line 1",
      "[LUDUS] [12:00:00] new deploy line 2",
    ])
    expect(frames.dataLines.filter((l) => l.startsWith("[GOAD] "))).toEqual([
      "[GOAD] [12:00:00] fresh goad 1",
    ])
  })

  it("emits [DONE] cleanly when a resumed wasDeploying stream sees a settled range", async () => {
    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { data: { cursor: 0, result: "line 1\nline 2\nPLAY RECAP" }, status: 200 }
      }
      return { data: { rangeState: "SUCCESS", rangeID: "HCGLZIBJ" }, status: 200 }
    })

    const res = await GET(
      new NextRequest("http://localhost/api/logs/stream?rangeId=HCGLZIBJ&ludusOffset=2&goadOffset=0&wasDeploying=true"),
    )
    const frames = parseSseFrames(await readStreamText(res))
    expect(frames.dataLines.filter((l) => l.startsWith("[LUDUS] "))).toEqual([
      "[LUDUS] [12:00:00] PLAY RECAP",
    ])
    expect(frames.dataLines).toContain("[DONE] SUCCESS")
    expect(frames.comments).not.toContain(DEPLOY_LOG_ROTATE_COMMENT)
  })

  it("does not emit : rotate when the stream terminates with [ERROR]", async () => {
    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { error: "Upstream 502", status: 502 }
      }
      return { data: { rangeState: "DEPLOYING", rangeID: "HCGLZIBJ" }, status: 200 }
    })

    const res = await GET(new NextRequest("http://localhost/api/logs/stream?rangeId=HCGLZIBJ"))
    const frames = parseSseFrames(await readStreamText(res))
    expect(frames.dataLines.some((l) => l.startsWith("[ERROR] "))).toBe(true)
    expect(frames.comments).not.toContain(DEPLOY_LOG_ROTATE_COMMENT)
  })

  it("uses the admin session key and ignores impersonation when adminScope=1", async () => {
    vi.mocked(resolveAdminImpersonationFromRequest).mockResolvedValue({
      apiKey: "IMP.other",
      userId: "ALICE",
    } as never)
    vi.mocked(ludusGet).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith("/range/logs")) {
        return { data: { cursor: 0, result: "nexus task ok" }, status: 200 }
      }
      return { data: { rangeState: "SUCCESS", rangeID: "admin-shared" }, status: 200 }
    })

    const res = await GET(
      new NextRequest("http://localhost/api/logs/stream?rangeId=admin-shared&adminScope=1&wasDeploying=true"),
    )
    expect(res.status).toBe(200)
    await readStreamText(res)
    expect(resolveAdminImpersonationFromRequest).not.toHaveBeenCalled()
    expect(ludusGet).toHaveBeenCalledWith(
      "/range/logs?rangeID=admin-shared",
      expect.objectContaining({ apiKey: "HOT.secret" }),
    )
  })

  it("rejects adminScope=1 with 403 for non-admin callers", async () => {
    vi.mocked(liveSessionIsAdmin).mockResolvedValue(false)

    const res = await GET(
      new NextRequest("http://localhost/api/logs/stream?rangeId=admin-shared&adminScope=1"),
    )
    expect(res.status).toBe(403)
    expect(ludusGet).not.toHaveBeenCalled()
  })
})
