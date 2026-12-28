import { hotcloneHelper, redirectPve } from "../../test-support/hotclone-helper"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { parseCleanup } from "@/lib/hotclone/host-parse"

/**
 * `hotclone-job-cleanup` runs as root and destroys VMs. The embedded Python runs here
 * against a fake /etc/pve, with stub `pvesh`, `qm`, and `hotclone` commands.
 */
const part = readFileSync(path.join(process.cwd(), "scripts/lux-host/src/45-hotclone-python.sh"), "utf8")
const program = part.split("<<'LUX_HC_PY' || true\n")[1]!.split("\nLUX_HC_PY\n")[0]!
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const MAC = (n: number) => `BC:24:11:00:00:0${n}`
type Vm = { vmid: number; name: string; mac: string; pool?: string }

function cleanup(opts: { plan: { vmid: number; name: string; mac: string }[]; vms: Vm[]; kind?: string; finalized?: boolean; tgt?: string; onStop?: string; resources?: string }) {
  const root = mkdtempSync(path.join(tmpdir(), "lux-job-cleanup-"))
  dirs.push(root)
  const pve = path.join(root, "pve")
  const confDir = path.join(pve, "nodes/ludus/qemu-server")
  const job = path.join(root, "job")
  const bin = path.join(root, "bin")
  for (const dir of [confDir, job, bin]) mkdirSync(dir, { recursive: true })
  for (const vm of opts.vms) {
    writeFileSync(path.join(confDir, `${vm.vmid}.conf`), `name: ${vm.name}\nnet0: virtio=${vm.mac},bridge=vmbr1005,tag=10\n[snap]\nname: old\n`)
  }
  writeFileSync(path.join(job, "plan.json"), JSON.stringify({
    ...(opts.kind ? { kind: opts.kind, target_range: "TGT1" } : {}),
    targets: opts.plan.map((t) => ({ source_vmid: 1, target_vmid: t.vmid, name: t.name, pool: "TGT1", net: [{ mac: t.mac }] })),
  }))
  if (opts.finalized) writeFileSync(path.join(job, "finalized"), "")
  const log = path.join(root, "log")
  writeFileSync(log, "")
  const resources = JSON.stringify(opts.vms.map((vm) => ({ type: "qemu", vmid: vm.vmid, ...(vm.pool ? { pool: vm.pool } : {}) })))
  const stub = (name: string, body: string) => writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  stub("pvesh", opts.resources ?? `printf '%s' '${resources}'`)
  stub("qm", `echo "qm $*" >> '${log}'\ncase "$1" in stop) ${opts.onStop ? opts.onStop.replaceAll("CONF", `${confDir}/$2.conf`) : ":"} ;; destroy) rm -f "${confDir}/$2.conf" ;; esac`)
  stub("hotclone", `echo "hotclone $*" >> '${log}'\nrm -f "${confDir}/$3.conf"\nprintf '[{"vmid":%s,"status":"destroyed"}]' "$3"`)
  const res = spawnSync(
    "python3",
    ["-c", redirectPve(program, pve), "job-cleanup", job, opts.tgt ?? "TGT1", path.join(bin, "hotclone"), "800000", "899999"],
    { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
  )
  return { status: res.status, stderr: res.stderr, rows: res.status === 0 ? parseCleanup(res.stdout) : [], log: readFileSync(log, "utf8") }
}

describe("hotclone-job-cleanup", () => {
  it("destroys only the VM that still matches the job plan", () => {
    const plan = [1, 2, 3, 4, 5].map((n) => ({ vmid: 800000 + n, name: `TGT1-vm${n}`, mac: MAC(n) }))
    const out = cleanup({
      plan,
      vms: [
        { ...plan[0]!, pool: "TGT1" },
        { ...plan[1]!, name: "TGT1-other" },
        { ...plan[2]!, mac: MAC(9), pool: "TGT1" },
        { ...plan[3]!, pool: "OTHER" },
        // In the target pool and the clone band, but not in the plan.
        { vmid: 800050, name: "TGT1-mine", mac: MAC(8), pool: "TGT1" },
      ],
    })
    expect(out.status, out.stderr).toBe(0)
    expect(out.log).toBe("hotclone cleanup --vmid 800001 --force --json\n")
    expect(Object.fromEntries(out.rows.map((r) => [r.vmid, r.status]))).toEqual({
      800001: "destroyed", 800002: "kept", 800003: "kept", 800004: "kept", 800005: "missing",
    })
    expect(out.rows.find((r) => r.vmid === 800003)!.error).toContain("MAC")
  })

  it("uses qm for a full-clone conversion, and keeps the VMs of a finalized one", () => {
    const plan = [{ vmid: 301, name: "TGT1-dc", mac: MAC(1) }]
    const vms = [{ ...plan[0]!, pool: "TGT1" }]
    const live = cleanup({ plan, vms, kind: "source_convert" })
    expect(live.status, live.stderr).toBe(0)
    expect(live.log).toMatch(/^qm destroy 301/m)
    expect(live.rows).toEqual([{ vmid: 301, status: "destroyed" }])
    const sealed = cleanup({ plan, vms, kind: "source_convert", finalized: true })
    expect(sealed.rows).toMatchObject([{ vmid: 301, status: "kept" }])
    expect(sealed.log).toBe("")
  })

  it("keeps a VM without a pool, with an unreadable pool, or that changed while it was stopped", () => {
    const plan = [{ vmid: 301, name: "TGT1-dc", mac: MAC(1) }]
    const kind = "source_convert"
    const pooled = [{ ...plan[0]!, pool: "TGT1" }]
    for (const out of [
      cleanup({ plan, vms: plan, kind }),
      cleanup({ plan, vms: pooled, kind, resources: "exit 1" }),
      cleanup({ plan, vms: pooled, kind, onStop: "printf 'name: theirs\\n' > CONF" }),
    ]) {
      expect(out.rows).toMatchObject([{ vmid: 301, status: "kept" }])
      expect(out.log).not.toContain("qm destroy")
    }
    const band = [{ vmid: 800001, name: "TGT1-dc", mac: MAC(1) }]
    const instant = cleanup({ plan: band, vms: band })
    expect(instant.rows).toMatchObject([{ vmid: 800001, status: "kept" }])
    expect(instant.log).toBe("")
  })

  it("refuses another range, and a VMID outside the band of the job kind", () => {
    const plan = [{ vmid: 301, name: "TGT1-dc", mac: MAC(1) }]
    expect(cleanup({ plan, vms: plan, kind: "source_convert", tgt: "TGT2" }).status).not.toBe(0)
    const band = cleanup({ plan, vms: plan })
    expect(band.status).not.toBe(0)
    expect(band.log).toBe("")
  })

  it("rejects bad arguments in the dispatcher", () => {
    const root = mkdtempSync(path.join(tmpdir(), "lux-cleanup-dispatch-"))
    dirs.push(root)
    const helper = hotcloneHelper(root)
    for (const args of [[], ["not-a-uuid", "TGT1"], ["0f8e2b9c-1d2a-4b3c-8d4e-5f6a7b8c9d0e", "../x"]]) {
      expect(spawnSync("bash", [helper, "hotclone-job-cleanup", ...args], { encoding: "utf8" }).status).not.toBe(0)
    }
  })
})
