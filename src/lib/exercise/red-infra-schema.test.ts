import { describe, expect, it } from "vitest"
import {
  buildAdaptixAgentGenerateConfig,
  buildBeaconHttpListenerConfig,
  DEFAULT_BEACON_USER_AGENTS,
  isValidArtifactFileName,
  isValidArtifactId,
  isValidListenerName,
  normalizeArtifactManifest,
  normalizeDomainInput,
  parseAllowedPathsInput,
  publishNameForArtifact,
  slotArtifactDirName,
  validateDomainInput,
  validateJitter,
  validateListenerPort,
  validateRedirectUrl,
  validateSleepSeconds,
} from "@/lib/exercise/red-infra-schema"

const HASH = "a".repeat(64)
const KEY = "0123456789abcdef".repeat(2)

describe("red-infra schema helpers", () => {
  it("normalizes and validates redirector domains", () => {
    expect(normalizeDomainInput("HTTPS://CDN-Updates.Example:443/path?x=1")).toBe("cdn-updates.example")
    expect(normalizeDomainInput("  cdn.example.  ")).toBe("cdn.example")
    expect(normalizeDomainInput(null)).toBe("")

    expect(validateDomainInput("cdn-updates.example")).toEqual({ ok: true, domain: "cdn-updates.example" })
    expect(validateDomainInput("https://CDN.Example/foo").ok).toBe(true)
    expect(validateDomainInput("localhost").ok).toBe(false)
    expect(validateDomainInput("not a host").ok).toBe(false)
    expect(validateDomainInput("").ok).toBe(false)
  })

  it("parses allowed paths, rejects reserved/invalid paths, and caps the list", () => {
    expect(parseAllowedPathsInput("/api/v1/status, updates/check.php\n/api/v1/status")).toEqual({
      ok: true,
      paths: ["/api/v1/status", "/updates/check.php"],
    })
    expect(parseAllowedPathsInput(["/a", "/b"]).ok).toBe(true)

    expect(parseAllowedPathsInput("").ok).toBe(false)
    expect(parseAllowedPathsInput("/_dl/file").ok).toBe(false)
    expect(parseAllowedPathsInput("/_dl").ok).toBe(false)
    expect(parseAllowedPathsInput("/favicon.ico").ok).toBe(false)
    expect(parseAllowedPathsInput("/api?x=1").ok).toBe(false)
    expect(parseAllowedPathsInput("/api/v1/").ok).toBe(false)
    expect(parseAllowedPathsInput(Array.from({ length: 17 }, (_, i) => `/p${i}`)).ok).toBe(false)
  })

  it("validates listener port, redirect URL, sleep, and jitter bounds", () => {
    expect(validateListenerPort(undefined)).toEqual({ ok: true, port: 8080 })
    expect(validateListenerPort("8080")).toEqual({ ok: true, port: 8080 })
    expect(validateListenerPort(8099).ok).toBe(true)
    expect(validateListenerPort(8079).ok).toBe(false)
    expect(validateListenerPort(8100).ok).toBe(false)
    // The blueprint firewall drops 8443 between the redirector and the listener.
    expect(validateListenerPort(8443).ok).toBe(false)
    expect(validateListenerPort(8080.5).ok).toBe(false)

    expect(validateRedirectUrl("https://example.com/landing").ok).toBe(true)
    expect(validateRedirectUrl("http://example.com").ok).toBe(true)
    expect(validateRedirectUrl("javascript:alert(1)").ok).toBe(false)
    expect(validateRedirectUrl("ftp://example.com").ok).toBe(false)
    expect(validateRedirectUrl("https://example.com/\"bad").ok).toBe(false)

    expect(validateSleepSeconds(undefined)).toEqual({ ok: true, seconds: 3 })
    expect(validateSleepSeconds(1).ok).toBe(true)
    expect(validateSleepSeconds(3600).ok).toBe(true)
    expect(validateSleepSeconds(0).ok).toBe(false)
    expect(validateSleepSeconds(3601).ok).toBe(false)

    expect(validateJitter(undefined)).toEqual({ ok: true, jitter: 10 })
    expect(validateJitter(0).ok).toBe(true)
    expect(validateJitter(80).ok).toBe(true)
    expect(validateJitter(81).ok).toBe(false)
    expect(validateJitter(-1).ok).toBe(false)
  })

  it("validates artifact/listener identifiers and collision-free publish names", () => {
    expect(isValidArtifactId("20261231-abc123")).toBe(true)
    expect(isValidArtifactId("../escape")).toBe(false)
    expect(isValidArtifactId("")).toBe(false)
    expect(isValidArtifactFileName("stub.exe")).toBe(true)
    expect(isValidArtifactFileName("../stub.exe")).toBe(false)
    expect(isValidArtifactFileName("bad/name")).toBe(false)
    expect(isValidListenerName("cdn-edge_1")).toBe(true)
    expect(isValidListenerName("bad name")).toBe(false)

    expect(publishNameForArtifact("art-1", "stub.exe")).toBe("art-1-stub.exe")
    const sanitized = slotArtifactDirName("slot/../../x")
    expect(sanitized).not.toContain("/")
    expect(sanitized).not.toContain("..")
    expect(slotArtifactDirName("....")).toBe("_")
    expect(slotArtifactDirName("")).toBe("slot")
  })

  it("builds a BeaconHTTP listener config with the redirector callback and default User-Agents", () => {
    const built = buildBeaconHttpListenerConfig({
      domain: "https://CDN.Example",
      listenerPort: 8080,
      allowedPaths: "/api/v1/status,/updates/check.php",
      encryptKey: KEY,
      userAgents: "",
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.config).toMatchObject({
      host_bind: "0.0.0.0",
      port_bind: 8080,
      callback_addresses: ["cdn.example:443"],
      encrypt_key: KEY,
      ssl: true,
      http_method: "POST",
      uri: ["/api/v1/status", "/updates/check.php"],
      host_header: ["cdn.example"],
      protocol: "http",
    })
    expect(built.config.user_agent).toEqual(DEFAULT_BEACON_USER_AGENTS)

    const custom = buildBeaconHttpListenerConfig({
      domain: "cdn.example",
      allowedPaths: ["/a"],
      encryptKey: KEY,
      userAgents: "UA-1\n\n UA-2 ",
    })
    expect(custom.ok && custom.config.user_agent).toEqual(["UA-1", "UA-2"])

    expect(
      buildBeaconHttpListenerConfig({
        domain: "cdn.example",
        allowedPaths: ["/favicon.ico"],
        encryptKey: KEY,
      }).ok,
    ).toBe(false)
    expect(
      buildBeaconHttpListenerConfig({
        domain: "cdn.example",
        allowedPaths: ["/a"],
        encryptKey: "not-hex",
      }).ok,
    ).toBe(false)
    expect(
      buildBeaconHttpListenerConfig({
        domain: "cdn.example",
        listenerPort: 9000,
        allowedPaths: ["/a"],
        encryptKey: KEY,
      }).ok,
    ).toBe(false)
  })

  it("builds an Adaptix Windows x64 DLL beacon config", () => {
    const built = buildAdaptixAgentGenerateConfig({
      sleepSeconds: 5,
      jitter: 20,
      userAgent: "  Custom-UA  ",
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.config).toMatchObject({
      os: "windows",
      arch: "x64",
      format: "DLL",
      sleep: "5s",
      jitter: 20,
      user_agent: "Custom-UA",
    })
    expect(buildAdaptixAgentGenerateConfig({ sleepSeconds: 0 }).ok).toBe(false)
    expect(buildAdaptixAgentGenerateConfig({ jitter: 90 }).ok).toBe(false)
  })

  it("normalizes manifest records and rejects malformed, duplicate, or out-of-slot data", () => {
    const valid = normalizeArtifactManifest(
      {
        id: "art-1",
        slotId: "slot-1",
        createdAt: 1234,
        listenerName: "cdn-edge",
        domain: "https://CDN.Example/",
        adaptixFileName: "beacon.dll",
        source: { name: "payload.dll", size: 100, sha256: HASH.toUpperCase() },
        files: [
          { name: "stub.exe", size: 200, sha256: HASH },
          { name: "stub.exe", size: 999, sha256: HASH },
          { name: "../bad", size: 10, sha256: HASH },
          { name: "rules.yar", size: 50, sha256: "not-a-hash" },
        ],
        reflectra: { durationMs: 1234.6 },
      },
      { slotId: "slot-1", artifactId: "art-1" },
    )
    expect(valid).toEqual({
      id: "art-1",
      slotId: "slot-1",
      createdAt: 1234,
      listenerName: "cdn-edge",
      domain: "cdn.example",
      adaptixFileName: "beacon.dll",
      source: { name: "payload.dll", size: 100, sha256: HASH },
      files: [{ name: "stub.exe", size: 200, sha256: HASH }],
      reflectra: { durationMs: 1235 },
    })

    expect(
      normalizeArtifactManifest(
        { id: "art-1", slotId: "slot-1", files: [{ name: "stub.exe", size: 1, sha256: HASH }] },
        { slotId: "slot-2" },
      ),
    ).toBeNull()
    expect(
      normalizeArtifactManifest(
        { id: "art-1", slotId: "slot-1", files: [{ name: "stub.exe", size: 1, sha256: HASH }] },
        { slotId: "slot-1", artifactId: "art-2" },
      ),
    ).toBeNull()
    expect(
      normalizeArtifactManifest(
        { id: "art-1", slotId: "slot-1", files: [{ name: "../bad", size: 1, sha256: HASH }] },
        { slotId: "slot-1" },
      ),
    ).toBeNull()
    expect(normalizeArtifactManifest(null, { slotId: "slot-1" })).toBeNull()
  })
})
