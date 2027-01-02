import { beforeEach, describe, expect, it, vi } from "vitest"

const LINUX_HOSTNAME = "configure-ip-and-hostname-linux.yml"

/** The file each lux-host operation rewrites, read from scripts/lux-host/lux-host. `*` is every playbook. */
const FILE_BY_OP: Record<string, string> = {
  "patch-debian11-apt": LINUX_HOSTNAME,
  "patch-linux-reboot-wait": LINUX_HOSTNAME,
  "patch-chocolatey-openssh": "add-additional-windows-tools.yml",
  "patch-adws-wait": "configure-dc.yml",
  "patch-dns-cache": "configure-dc.yml",
  "patch-dns-server": "configure-dc.yml",
  "patch-windows-static-ip": "configure-ip-and-hostname-windows.yml",
  "patch-windows-sysprep-netnative": "sysprep.yml",
  "patch-windows-sysprep-verify": "sysprep.yml",
  "patch-windows-fact-timeout": "ludus.yml",
  "patch-adguard-host-dns": "AdGuardHome.yaml.j2",
  "patch-router-single-clone": "*",
}

const host = vi.hoisted(() => ({
  running: new Set<string>(),
  started: [] as string[],
  overlaps: [] as Array<[string, string]>,
  maxRunning: 0,
  failOps: new Set<string>(),
}))

vi.mock("@/lib/goad/goad-ssh", () => ({
  sshExecAccount: vi.fn(async () => ({ stdout: "1.0\n", stderr: "", code: 0 })),
  sshExec: vi.fn(async ([op]: string[]) => {
    for (const other of host.running) host.overlaps.push([other, op!])
    host.running.add(op!)
    host.started.push(op!)
    host.maxRunning = Math.max(host.maxRunning, host.running.size)
    await new Promise((resolve) => setTimeout(resolve, 5))
    host.running.delete(op!)
    if (host.failOps.has(op!)) return { stdout: "", stderr: "disk full", code: 1 }
    return { stdout: "status=ok\nchanged=yes\n", stderr: "", code: 0 }
  }),
}))
vi.mock("@/lib/lux/lux-host-sync", () => ({
  ensureLuxHostCurrent: async () => ({ ok: true, updated: false, detail: "current" }),
}))
vi.mock("@/lib/ludus/ludus-ansible-speedups", () => ({
  applyLudusAnsibleSpeedups: async () => ({ ok: true }),
  applyLudusChocolateyChecksums: async () => ({ ok: true }),
  applyLudusWinAsyncTimeout: async () => ({ ok: true }),
}))
vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: () => ({ sshHost: "ludus.test", sshPort: 22, proxmoxSshUser: "root", useLudusHostDns: true }),
}))

import { ensureRangeDeployHostPatches, invalidateHostPatchCache } from "@/lib/range/range-deploy-host-patches"

beforeEach(() => {
  invalidateHostPatchCache()
  host.running.clear()
  host.started = []
  host.overlaps = []
  host.maxRunning = 0
  host.failOps.clear()
})

function startOrder(...ops: string[]): string[] {
  return host.started.filter((op) => ops.includes(op))
}

describe("ensureRangeDeployHostPatches scheduling", () => {
  it("runs every edit once and never two at a time on the same playbook", async () => {
    const result = await ensureRangeDeployHostPatches({})

    expect(result).toMatchObject({ ok: true, changed: true, warning: undefined })
    expect([...host.started].sort()).toEqual(Object.keys(FILE_BY_OP).sort())

    const sameFile = host.overlaps.filter(([a, b]) => {
      const [fa, fb] = [FILE_BY_OP[a], FILE_BY_OP[b]]
      return fa === fb || fa === "*" || fb === "*"
    })
    expect(sameFile).toEqual([])
  })

  it("applies the edits to one playbook in order", async () => {
    await ensureRangeDeployHostPatches({})

    expect(startOrder("patch-adws-wait", "patch-dns-cache", "patch-dns-server")).toEqual([
      "patch-adws-wait",
      "patch-dns-cache",
      "patch-dns-server",
    ])
    expect(startOrder("patch-windows-sysprep-netnative", "patch-windows-sysprep-verify")).toEqual([
      "patch-windows-sysprep-netnative",
      "patch-windows-sysprep-verify",
    ])
  })

  it("still edits independent playbooks three at a time", async () => {
    await ensureRangeDeployHostPatches({})
    expect(host.maxRunning).toBe(3)
  })

  it("continues with the next edit to a playbook when one fails, and names the failed one", async () => {
    host.failOps.add("patch-dns-cache")
    const result = await ensureRangeDeployHostPatches({})

    expect(host.started).toContain("patch-dns-server")
    expect(result).toMatchObject({
      ok: true,
      warning: "DNS cache module edit skipped (disk full). Deploy is continuing.",
    })
  })
})
