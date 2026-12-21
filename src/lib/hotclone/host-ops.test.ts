import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/goad/goad-ssh", () => ({ sshExec: vi.fn() }))
vi.mock("@/lib/lux/lux-host-sync", () => ({ ensureLuxHostCurrent: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getLuxHostUpdateKey: vi.fn(() => "") }))

import { sshExec } from "@/lib/goad/goad-ssh"
import { ensureLuxHostCurrent } from "@/lib/lux/lux-host-sync"
import { getLuxHostUpdateKey } from "@/lib/settings/settings-store"
import { HotcloneError } from "@/lib/hotclone/errors"
import { hostOps, redactHostText, resetHostOpsForTests } from "@/lib/hotclone/host-ops"
import type { HotclonePlanDraft } from "@/lib/hotclone/types"

const ssh = vi.mocked(sshExec)
const sync = vi.mocked(ensureLuxHostCurrent)
const updateKey = vi.mocked(getLuxHostUpdateKey)
const JOB = "0f8e2b9c-1d2a-4b3c-8d4e-5f6a7b8c9d0e"

function reply(stdout: string, code = 0, stderr = "") {
  ssh.mockResolvedValueOnce({ stdout, stderr, code })
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (err) {
    if (err instanceof HotcloneError) return err.code
    throw err
  }
  throw new Error("expected a HotcloneError")
}

const DRAFT: HotclonePlanDraft = {
  version: 1,
  node: "ludus",
  storage: "local",
  targets: [
    { source_vmid: 212, name: "LAB7-elk", description: "{}", net: [{ model: "virtio", bridge: "vmbr1007", tag: 10, mac: "BC:24:11:3A:9F:02" }] },
    { source_vmid: 213, name: "LAB7-win", description: "{}", net: [{ model: "e1000", bridge: "vmbr1007", tag: 10, mac: "BC:24:11:3A:9F:03" }] },
  ],
}

beforeEach(() => {
  ssh.mockReset()
  sync.mockReset()
  sync.mockResolvedValue({ ok: true, updated: false, detail: "current" })
  updateKey.mockReset()
  updateKey.mockReturnValue("")
  resetHostOpsForTests()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("hostOps", () => {
  it("sends every operation as an argv array with no SSH user credentials", async () => {
    reply("installed=no\ncli=missing\nlux_host_version=10\ncheck_json=\n")
    await hostOps.status()
    reply('{"node":"ludus","rangeId":"HC1A2B3C","pool":"HC1A2B3C","vms":[],"storage":[],"memAvailableMb":1,"collectedAt":1}')
    await hostOps.facts("HC1A2B3C")
    reply("pool=yes\npool_vms=\nbridge_vmbr=yes\nbridge_sdn=no\nmem_available_mb=1\nnode=ludus\n")
    await hostOps.targetProbe("LAB7", 7)
    reply("started\nvmids=800000,800001\n")
    await hostOps.cloneStart(JOB, "HC1A2B3C", "LAB7", DRAFT)
    reply("state=running\nrc=-\nbytes=10\n---\nfreeze\n")
    await hostOps.cloneStatus(JOB, 0)
    reply('[{"vmid":800000,"status":"destroyed"}]')
    await hostOps.cleanup("LAB7", [800000])
    reply("reboot=reboot\nagent=ok\nmacs=bc:24:11:3a:9f:02\n")
    await hostOps.guestReboot("LAB7", 800000, 120)
    reply('{"dependents":[],"layer_bytes":0}')
    await hostOps.dependents([212, 213])
    reply("vmid=212 status=running action=none\n")
    await hostOps.sourceHeal("HC1A2B3C")
    reply("freed_bytes=0\nremoved=0\nskipped=\n")
    await hostOps.sourceGc([212])
    reply("instance=c0ffee\nfiles_rewritten=4\n")
    await hostOps.goadCloneWorkspace({
      goadPath: "/opt/goad-mod", srcInstance: "85ba0a", dstInstance: "c0ffee", dstUser: "alice",
      srcRangeId: "HC1A2B3C", dstRangeId: "LAB7", srcOctet: 26, dstOctet: 7, jobUuid: JOB,
    })
    reply("removed=yes\n")
    await hostOps.goadRemoveWorkspace("/opt/goad-mod", "c0ffee", JOB)
    reply("exit=0\n---\nok\n")
    await hostOps.guestExec("LAB7", 800000, "sh", "echo ok\n")
    reply("vmid=800000 agent=ok ips=10.7.10.11\n")
    await hostOps.guestAddresses("LAB7", [800000])
    reply("installed=yes\n")
    await hostOps.repair()
    reply("installed=no\n")
    await hostOps.uninstall()
    reply("installed=yes\nversion=0.2.0\n")
    await hostOps.installPinned("v0.2.0", "bc1e397c9780dad88c3e432032227602e8df4e18")
    reply("converted=1\nvmid=118\nrestarted=yes\nagent_ready=yes\n")
    const efiRes = await hostOps.convertEfiDisk("HC1A2B3C", 118, "local")
    expect(efiRes).toEqual({
      converted: 1,
      vmid: 118,
      restarted: true,
      agentReady: true,
    })

    expect(ssh).toHaveBeenCalledTimes(18)
    for (const call of ssh.mock.calls) {
      expect(Array.isArray(call[0])).toBe(true)
      expect(call[1]).toBeUndefined()
      for (const arg of call[0] as string[]) expect(typeof arg).toBe("string")
    }
    const ops = ssh.mock.calls.map((call) => (call[0] as string[])[0])
    expect(ops).toEqual([
      "hotclone-status", "hotclone-facts", "hotclone-target-probe", "hotclone-clone-start", "hotclone-clone-status",
      "hotclone-cleanup", "hotclone-guest-reboot", "hotclone-dependents", "hotclone-source-heal", "hotclone-source-gc",
      "goad-clone-workspace", "goad-remove-workspace", "hotclone-guest-exec", "hotclone-guest-addrs", "hotclone-repair",
      "hotclone-uninstall", "hotclone-install", "hotclone-convert-efi",
    ])
    expect(ssh.mock.calls[3][0]).toEqual(["hotclone-clone-start", JOB, "HC1A2B3C", "LAB7"])
    expect(JSON.parse(ssh.mock.calls[3][2]?.stdin ?? "")).toEqual(DRAFT)
    expect(ssh.mock.calls[5][0]).toEqual(["hotclone-cleanup", "LAB7", "800000"])
    expect(ssh.mock.calls[10][0]).toEqual([
      "goad-clone-workspace", "/opt/goad-mod", "85ba0a", "c0ffee", "alice", "HC1A2B3C", "LAB7", "26", "7", JOB,
    ])
    expect(ssh.mock.calls[12][0]).toEqual(["hotclone-guest-exec", "LAB7", "800000", "sh", "120"])
    expect(ssh.mock.calls[12][2]).toEqual({ stdin: "echo ok\n" })
    expect(ssh.mock.calls[16][0]).toEqual([
      "hotclone-install", "pinned", "v0.2.0", "bc1e397c9780dad88c3e432032227602e8df4e18",
    ])
    expect(ssh.mock.calls[16][2]).toBeUndefined()
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it("never imports the shell-string SSH helpers", () => {
    const source = readFileSync(path.join(process.cwd(), "src/lib/hotclone/host-ops.ts"), "utf8")
    // Split so `grep -rn` over src/lib/hotclone (spec §8.1) stays empty.
    for (const banned of ["sshExec" + "Account", "asPrivileged" + "Shell"]) expect(source).not.toContain(banned)
  })

  it("refuses to call the host when lux-host cannot be synced, and retries later", async () => {
    sync.mockResolvedValueOnce({ ok: false, updated: false, detail: "no key" })
    expect(await codeOf(hostOps.status())).toBe("helper_outdated")
    expect(ssh).not.toHaveBeenCalled()
    reply("installed=no\nlux_host_version=10\n")
    await hostOps.status()
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it("maps an unknown operation to helper_outdated", async () => {
    reply("", 2, "lux-host: operation not allowed: hotclone-status\n")
    const err = await hostOps.status().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HotcloneError)
    expect((err as HotcloneError).code).toBe("helper_outdated")
    expect((err as HotcloneError).message).toMatch(/Settings → Host Tools/)
  })

  it("maps busy, not installed, and other failures, with secrets redacted", async () => {
    reply("", 2, "lux-host: busy\n")
    expect(await codeOf(hostOps.repair())).toBe("plugin_busy")
    reply("", 2, "lux-host: not installed\n")
    expect(await codeOf(hostOps.cleanup("LAB7", [800000]))).toBe("plugin_not_installed")
    const fakeKey = ["alice", "SECRETKEY123"].join(".")
    reply("", 3, `curl: header X-API-KEY: ${fakeKey} rejected\n`)
    const err = (await hostOps.facts("LAB7").catch((e: unknown) => e)) as HotcloneError
    expect(err.code).toBe("host_op_failed")
    expect(err.httpStatus).toBe(502)
    expect(err.message).toMatch(/exit 3/)
    expect(err.message).not.toContain("SECRETKEY123")
    ssh.mockRejectedValueOnce(new Error("SSH connection error: ECONNREFUSED"))
    expect(await codeOf(hostOps.status())).toBe("host_op_failed")
  })

  it("rejects with host_timeout when the host does not answer in time", async () => {
    vi.useFakeTimers()
    ssh.mockReturnValueOnce(new Promise(() => undefined))
    const pending = hostOps.cloneStatus(JOB, 0).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(60_001)
    const err = (await pending) as HotcloneError
    expect(err.code).toBe("host_timeout")
  })

  it("gives guest reboot and guest exec room for their own waits", async () => {
    vi.useFakeTimers()
    ssh.mockReturnValueOnce(new Promise(() => undefined))
    let settled = false
    const pending = hostOps.guestReboot("LAB7", 800000, 300).catch((e: unknown) => {
      settled = true
      return e
    })
    await vi.advanceTimersByTimeAsync(300_000 + 149_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(((await pending) as HotcloneError).code).toBe("host_timeout")
  })

  it("signs a custom install source with the update key and keeps the key out of argv and the log", async () => {
    const source = { repo: "https://example.com/me/pve-hotclone", tag: "v0.2.0", commit: "a".repeat(40) }
    expect(await codeOf(hostOps.installSigned(source))).toBe("update_key_missing")
    expect(ssh).not.toHaveBeenCalled()

    const key = "ab".repeat(32)
    updateKey.mockReturnValue(key)
    reply(`hotclone: installing pve-hotclone 0.2.0 key=${key}\ninstalled=yes\nversion=0.2.0\n`)
    const log = await hostOps.installSigned(source)
    const [argv, creds, opts] = ssh.mock.calls[0]
    expect(argv).toEqual(["hotclone-install", "signed", "v0.2.0"])
    expect(creds).toBeUndefined()
    const body = `repo=${source.repo}\ncommit=${source.commit}\ntag=${source.tag}\n`
    expect(opts?.stdin).toBe(`${createHmac("sha256", key).update(body).digest("hex")}\n${body}`)
    expect((argv as string[]).join(" ")).not.toContain(key)
    expect(log).toContain("installed=yes")
    expect(log).not.toContain(key)
  })

  it("validates arguments locally before calling the host", async () => {
    expect(await codeOf(hostOps.installPinned("v9.9.9", "a".repeat(40)))).toBe("bad_request")
    expect(await codeOf(hostOps.installPinned("v0.1.0", "a".repeat(40)))).toBe("bad_request")
    expect(await codeOf(hostOps.installPinned("v0.3.0", "a".repeat(40)))).toBe("bad_request")
    expect(await codeOf(hostOps.installPinned("v0.2.0", "abc"))).toBe("bad_request")
    expect(await codeOf(hostOps.installSigned({ repo: "http://example.com/x", tag: "v0.2.0", commit: "a".repeat(40) }))).toBe("bad_request")
    expect(await codeOf(hostOps.cleanup("LAB7", [150]))).toBe("bad_request")
    expect(await codeOf(hostOps.guestExec("LAB7", 150, "sh", "echo"))).toBe("bad_request")
    expect(await codeOf(hostOps.guestExec("LAB7", 800000, "sh", "a".repeat(16385)))).toBe("bad_request")
    expect(await codeOf(hostOps.guestExec("LAB7", 800000, "sh", ""))).toBe("bad_request")
    expect(await codeOf(hostOps.guestReboot("LAB7", 800000, 10))).toBe("bad_request")
    expect(await codeOf(hostOps.facts("../etc"))).toBe("bad_request")
    expect(await codeOf(hostOps.cloneStatus("not-a-uuid", 0))).toBe("bad_request")
    expect(ssh).not.toHaveBeenCalled()
    await hostOps.cleanup("LAB7", [])
    expect(await hostOps.guestAddresses("LAB7", [])).toEqual([])
    expect(await hostOps.dependents([])).toEqual({ dependents: [], layerBytes: 0 })

    // Source conversion ops: reject non-HC* target range, band VMIDs, and same source/target.
    const uuid = "11111111-1111-4111-8111-111111111111"
    expect(await codeOf(hostOps.sourceCloneStart(uuid, "LAB7", "LAB8", DRAFT))).toBe("bad_request")
    expect(await codeOf(hostOps.sourceCloneStart(uuid, "HCBP1234", "HCBP1234", DRAFT))).toBe("bad_request")
    expect(await codeOf(hostOps.sourceCleanup(uuid, "LAB7", [150]))).toBe("bad_request")
    expect(await codeOf(hostOps.sourceCleanup(uuid, "HCBP1234", [800000]))).toBe("bad_request")
    expect(await codeOf(hostOps.sourceGuestExec(uuid, "LAB7", 150, "sh", "echo ok"))).toBe("bad_request")
    expect(await codeOf(hostOps.sourceGuestExec(uuid, "HCBP1234", 800000, "sh", "echo ok"))).toBe("bad_request")
    expect(await codeOf(hostOps.sourceGuestAddresses(uuid, "HCBP1234", [800000]))).toBe("bad_request")
    expect(await codeOf(hostOps.sourceFinalize(uuid, "LAB7"))).toBe("bad_request")
    expect(ssh).not.toHaveBeenCalled()

    reply("started\nvmids=150,151\n")
    expect(await hostOps.sourceCloneStart(uuid, "LAB7", "HCBP1234", DRAFT)).toEqual({ vmids: [150, 151] })
    expect(ssh.mock.calls.at(-1)?.[0]).toEqual(["hotclone-source-clone-start", uuid, "LAB7", "HCBP1234"])

    reply("finalized=yes\n")
    await hostOps.sourceFinalize(uuid, "HCBP1234")
    expect(ssh.mock.calls.at(-1)?.[0]).toEqual(["hotclone-source-finalize", uuid, "HCBP1234"])
  })

  it("fails a cleanup that left a VM and a clone start with the wrong VMID count", async () => {
    reply('[{"vmid":800000,"status":"destroyed"},{"vmid":800001,"status":"error"}]')
    const err = (await hostOps.cleanup("LAB7", [800000, 800001]).catch((e: unknown) => e)) as HotcloneError
    expect(err.code).toBe("host_op_failed")
    expect(err.message).toContain("800001")
    reply("started\nvmids=800000\n")
    expect(await codeOf(hostOps.cloneStart(JOB, "HC1A2B3C", "LAB7", DRAFT))).toBe("host_op_failed")
    reply("not a facts document")
    expect(await codeOf(hostOps.facts("LAB7"))).toBe("host_op_failed")
  })
})

describe("redactHostText", () => {
  it("masks API key headers, LUDUS_API_KEY assignments, and listed secrets", () => {
    expect(redactHostText("X-API-KEY: abc.def\nx-api-key:zzz")).toBe("X-API-KEY: [redacted]\nx-api-key:[redacted]")
    expect(redactHostText("export LUDUS_API_KEY=alice.123 done")).toBe("export LUDUS_API_KEY=[redacted] done")
    expect(redactHostText("key ab12cd34 used twice ab12cd34", ["ab12cd34"])).toBe("key [redacted] used twice [redacted]")
  })
})
