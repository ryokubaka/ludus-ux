import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  sshExec: vi.fn(),
}))

vi.mock("@/lib/goad/goad-ssh", () => ({
  sshExec: mocks.sshExec,
  isGoadConfigured: vi.fn(() => true),
}))

vi.mock("@/lib/core/runtime-paths", () => ({
  resolveLudushoundPath: () => "/opt/LudusHound",
}))

import {
  ensureLudushoundWorkspace,
  probeNeo4jFromHost,
  writeLudushoundRangeId,
} from "@/lib/ludushound/ludushound-ssh"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sshExec.mockResolvedValue({ stdout: "200", stderr: "", code: 0 })
})

describe("ludushound-ssh security guards", () => {
  it("rejects traversal workspaceIds in ensureLudushoundWorkspace and writeLudushoundRangeId", async () => {
    for (const bad of ["..", ".", ".hidden", "../etc", "foo..bar", "a/b", "a\\b"]) {
      await expect(ensureLudushoundWorkspace(bad, { username: "u", password: "p" })).rejects.toThrow()
      await expect(writeLudushoundRangeId(bad, "range-1", { username: "u", password: "p" })).rejects.toThrow()
    }
    expect(mocks.sshExec).not.toHaveBeenCalled()
  })

  it("rejects SSRF/URL injection in probeNeo4jFromHost without calling sshExec", async () => {
    for (const bad of [
      "127.0.0.1:8081/api/v2#",
      "http://10.0.0.5",
      "user@10.0.0.5",
      "10.0.0.5/path",
      "10.0.0.5?x=1",
      "10.0.0.5#frag",
      "10.0.0.5 extra",
    ]) {
      const res = await probeNeo4jFromHost(bad, "neo4j", "pw", { username: "u", password: "p" })
      expect(res.ok, bad).toBe(false)
    }
    expect(mocks.sshExec).not.toHaveBeenCalled()
  })

  it("writes curl output to /dev/null instead of a predictable /tmp file", async () => {
    const res = await probeNeo4jFromHost("10.0.0.5", "neo4j", "pw", { username: "u", password: "p" })
    expect(res.ok).toBe(true)
    const [cmd] = mocks.sshExec.mock.calls[0]
    expect(String(cmd)).toContain("-o /dev/null")
    expect(String(cmd)).not.toContain("/tmp/")
    expect(String(cmd)).toContain("http://10.0.0.5:7474/db/neo4j/tx/commit")
  })

  it("brackets IPv6 literals cleanly in the Neo4j URL", async () => {
    const res = await probeNeo4jFromHost("2001:db8::5", "neo4j", "pw", { username: "u", password: "p" })
    expect(res.ok).toBe(true)
    const [cmd] = mocks.sshExec.mock.calls[0]
    expect(String(cmd)).toContain("http://[2001:db8::5]:7474/db/neo4j/tx/commit")
  })
})
