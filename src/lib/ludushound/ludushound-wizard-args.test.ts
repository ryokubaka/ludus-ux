import { describe, expect, it } from "vitest"
import {
  assertValidLudushoundWorkspaceId,
  buildLudushoundArgv,
  buildLudushoundCommand,
  isValidLudushoundWorkspaceId,
  isValidNeo4jHost,
  parseValidNeo4jHost,
  validateLudushoundArgs,
} from "@/lib/ludushound/ludushound-wizard-args"

describe("ludushound-wizard-args", () => {
  it("validates full neo4j args", () => {
    expect(
      validateLudushoundArgs({
        mode: "full",
        source: "external",
        server: "10.0.0.5",
        user: "neo4j",
        pass: "x",
        aliveComputers: ["DC01.GHOST.LOCAL"],
        output: "/tmp/out.yml",
      }),
    ).toBeNull()
    expect(
      validateLudushoundArgs({
        mode: "full",
        source: "external",
        server: "",
        user: "neo4j",
        pass: "x",
        aliveComputers: ["DC01.GHOST.LOCAL"],
        output: "/tmp/out.yml",
      }),
    ).toMatch(/server/i)
    expect(
      validateLudushoundArgs({
        mode: "full",
        source: "external",
        server: "127.0.0.1:8081/api#",
        user: "neo4j",
        pass: "x",
        aliveComputers: ["DC01.GHOST.LOCAL"],
        output: "/tmp/out.yml",
      }),
    ).toMatch(/invalid/i)
  })

  it("validates workspaceId strictly and rejects traversal", () => {
    expect(isValidLudushoundWorkspaceId("lh-a1b2c3d4")).toBe(true)
    expect(isValidLudushoundWorkspaceId("ws_1.2-test")).toBe(true)
    expect(assertValidLudushoundWorkspaceId("lh-a1b2c3d4")).toBe("lh-a1b2c3d4")
    for (const bad of ["", ".", "..", ".hidden", "../etc", "a/b", "a\\b", "foo..bar", "lh 1"]) {
      expect(isValidLudushoundWorkspaceId(bad), bad).toBe(false)
      expect(() => assertValidLudushoundWorkspaceId(bad)).toThrow()
    }
  })

  it("validates Neo4j host strictly as bare hostname or IPv4/IPv6 literal", () => {
    expect(parseValidNeo4jHost("10.0.0.5")).toEqual({ host: "10.0.0.5", urlHost: "10.0.0.5" })
    expect(parseValidNeo4jHost("neo4j.lab.local")).toEqual({ host: "neo4j.lab.local", urlHost: "neo4j.lab.local" })
    expect(parseValidNeo4jHost("2001:db8::1")).toEqual({ host: "2001:db8::1", urlHost: "[2001:db8::1]" })
    expect(parseValidNeo4jHost("[::1]")).toEqual({ host: "::1", urlHost: "[::1]" })
    for (const bad of [
      "",
      "127.0.0.1:8081",
      "http://10.0.0.5",
      "10.0.0.5/path",
      "10.0.0.5#frag",
      "user@10.0.0.5",
      "10.0.0.5?q=1",
      "10.0.0.5 extra",
      "10.0.0.5\n",
      "0177.0.0.1",
      "2130706433",
      "0x7f000001",
    ]) {
      expect(isValidNeo4jHost(bad), bad).toBe(false)
    }
  })

  it("builds attackpath argv", () => {
    const argv = buildLudushoundArgv({
      mode: "attackpath",
      attackPath: "/tmp/graph.json",
      domainController: "TITAN.GHOST.LOCAL",
      output: "/tmp/ap.yml",
      localRoles: true,
    })
    expect(argv).toEqual([
      "-LocalRoles",
      "-AttackPath",
      "/tmp/graph.json",
      "-DomainController",
      "TITAN.GHOST.LOCAL",
      "-Output",
      "/tmp/ap.yml",
    ])
  })

  it("builds shell command with quoted paths", () => {
    const cmd = buildLudushoundCommand("/opt/LudusHound", {
      mode: "full",
      source: "filesmap",
      filesMapJson: "/opt/LudusHound/workspaces/a/filesMap.json",
      aliveComputers: ["a.b.local", "c.d.local"],
      output: "/opt/LudusHound/workspaces/a/out.yml",
    }, "/opt/LudusHound/workspaces/a")
    expect(cmd).toContain("cd '/opt/LudusHound/workspaces/a' && ")
    expect(cmd).toContain("'/opt/LudusHound/LudusHound'")
    expect(cmd).toContain("-FilesMapJson")
    expect(cmd).toContain("a.b.local,c.d.local")
  })
})
