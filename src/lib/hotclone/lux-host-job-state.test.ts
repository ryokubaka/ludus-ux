/**
 * The real helper, with only its state and lock paths moved into a temp directory. systemd,
 * Proxmox, and `hotclone` are stub commands. `flock` is real.
 */
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { bashPath } from "../../test-support/bash-path"
import { parseCloneStatus, parseTargetProbe } from "@/lib/hotclone/host-parse"

const JOB = "0f8e2b9c-1d2a-4b3c-8d4e-5f6a7b8c9d0e"
const source = readFileSync(path.join(process.cwd(), "scripts/lux-host/lux-host"), "utf8")
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function host(stubs: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "lux-job-state-"))
  dirs.push(root)
  const bin = path.join(root, "bin")
  const job = path.join(root, "state/jobs", JOB)
  mkdirSync(bin)
  mkdirSync(path.join(root, "state/jobs"), { recursive: true })
  const helper = path.join(root, "lux-host")
  let moved = source
  for (const [from, to] of [
    ["HC_STATE=/var/lib/lux-hotclone\n", `HC_STATE=${root}/state\n`],
    ["HC_LOCK=/run/lock/lux-hotclone.lock\n", `HC_LOCK=${root}/hc.lock\n`],
    ["HC_BIN=/usr/local/bin/hotclone\n", `HC_BIN=${bin}/hotclone\n`],
  ]) {
    if (!moved.includes(from)) throw new Error(`lux-host no longer sets ${from.trim()}; the test would use the real path`)
    moved = moved.replace(from, to)
  }
  writeFileSync(helper, moved)
  const all: Record<string, string> = {
    id: "echo 0",
    hostname: "echo ludus",
    // `unit` holds the ActiveState. Without the file systemd does not answer.
    systemctl: `[ -f '${root}/unit' ] || exit 1
case "$1" in
  show) cat '${root}/unit' ;;
  list-units) grep -qx -e inactive -e failed '${root}/unit' || echo "lux-hotclone-${JOB}.service loaded" ;;
esac`,
    python3: 'exec /usr/bin/python3 "$@"',
    pvesh: "exit 1",
    hotclone: `echo "$*" >> '${root}/log'`,
    qm: `echo "$*" >> '${root}/log'`,
    ...stubs,
  }
  for (const [name, body] of Object.entries(all)) writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  writeFileSync(path.join(root, "log"), "")
  const env = { ...process.env, PATH: bashPath(bin) }
  const run = (...args: string[]) => {
    const res = spawnSync("bash", [helper, ...args], { encoding: "utf8", env })
    return { status: res.status, stdout: res.stdout, stderr: res.stderr }
  }
  return {
    root, job, run, env,
    unit: (state: string) => writeFileSync(path.join(root, "unit"), `${state}\n`),
    dir: (...files: string[]) => {
      mkdirSync(job, { recursive: true })
      for (const file of files) writeFileSync(path.join(job, file), file === "exit" ? "0\n" : "")
    },
    state: () => {
      const res = run("hotclone-clone-status", JOB, "0")
      expect(res.status, res.stderr).toBe(0)
      return parseCloneStatus(res.stdout)
    },
    log: () => readFileSync(path.join(root, "log"), "utf8"),
  }
}

/** Holds the start lock the way a running `hotclone-clone-start` does. */
async function holdStartLock(h: ReturnType<typeof host>): Promise<() => Promise<void>> {
  const child = spawn("flock", [`${h.root}/hc.lock.start-${JOB}`, "sh", "-c", "echo held; read _"], { stdio: ["pipe", "pipe", "inherit"] })
  await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()))
  return () => new Promise((resolve) => {
    child.once("close", () => resolve())
    child.stdin.end("\n")
  })
}

describe("hotclone-clone-status startup state", () => {
  it("says starting, not done or missing, while the start still runs", async () => {
    const h = host()
    h.unit("inactive")
    const release = await holdStartLock(h)
    expect(h.state().state).toBe("starting")
    h.dir("start")
    expect(h.state().state).toBe("starting")
    await release()
    expect(h.state()).toMatchObject({ state: "done", rc: 137 })
  })

  it("does not take a job directory that proves nothing for a finished job", () => {
    const h = host()
    h.unit("inactive")
    expect(h.state().state).toBe("missing")
    h.dir()
    expect(h.state().state).toBe("starting")
  })

  it("does not take a silent systemd for a stopped unit", () => {
    const h = host()
    h.dir("start")
    expect(h.state().state).toBe("starting")
  })

  it("reports a running, a deactivating, and a finished job", () => {
    const h = host()
    h.dir("start")
    h.unit("active")
    expect(h.state().state).toBe("waiting")
    writeFileSync(path.join(h.job, "clone.out"), "freeze 2 VMs\n")
    expect(h.state().state).toBe("running")
    h.unit("deactivating")
    expect(h.state().state).toBe("running")
    h.dir("exit")
    expect(h.state()).toMatchObject({ state: "done", rc: 0 })
  })
})

describe("cleanup operations wait for a positive end", () => {
  const plan = JSON.stringify({ targets: [{ source_vmid: 1, target_vmid: 800001, name: "LAB7-dc", pool: "LAB7", net: [{ mac: "BC:24:11:00:00:01" }] }] })

  it("refuses while the start lock is held, a unit is listed, or systemd does not answer", async () => {
    const h = host()
    h.dir("start")
    writeFileSync(path.join(h.job, "plan.json"), plan)
    const both = () => [h.run("hotclone-job-cleanup", JOB, "LAB7"), h.run("hotclone-cleanup", "LAB7", "800001")]
    for (const res of both()) expect(res).toMatchObject({ status: 2, stderr: expect.stringContaining("busy") })
    h.unit("active")
    for (const res of both()) expect(res.status).toBe(2)
    h.unit("inactive")
    const release = await holdStartLock(h)
    expect(h.run("hotclone-job-cleanup", JOB, "LAB7").status).toBe(2)
    await release()
    const done = h.run("hotclone-job-cleanup", JOB, "LAB7")
    expect(done.status, done.stderr).toBe(0)
    expect(JSON.parse(done.stdout)).toEqual([{ vmid: 800001, status: "missing" }])
    expect(h.log()).toBe("")
  })
})

describe("hotclone-target-probe pool evidence", () => {
  const pvesh = (table: Record<string, unknown>) =>
    `case "$2" in\n${Object.entries(table).map(([p, v]) => `'${p}') printf '%s' '${JSON.stringify(v)}' ;;`).join("\n")}\n*) exit 1 ;;\nesac`
  const probe = (table: Record<string, unknown>) => {
    const res = host({ pvesh: pvesh(table) }).run("hotclone-target-probe", "LAB7", "28")
    expect(res.status, res.stderr).toBe(0)
    return parseTargetProbe(res.stdout)
  }
  const pools = [{ poolid: "LAB7" }]

  it("tells an absent and an empty pool from one it could not read", () => {
    expect(probe({ "/pools": [] })).toMatchObject({ poolExists: false, poolRead: "ok", poolVms: [] })
    expect(probe({ "/pools": pools, "/pools/LAB7": { members: [] }, "/cluster/resources": [] }))
      .toMatchObject({ poolExists: true, poolRead: "ok", poolVms: [], otherMembers: 0 })
    for (const table of [
      {},
      { "/pools": pools },
      { "/pools": pools, "/pools/LAB7": { members: [] } },
      { "/pools": pools, "/pools/LAB7": { members: [{ type: "qemu", vmid: 7 }] }, "/cluster/resources": [] },
    ]) expect(probe(table).poolRead).toBe("failed")
  })

  it("lists every VM either source knows, and counts a container", () => {
    const out = probe({
      "/pools": pools,
      "/pools/LAB7": { members: [{ type: "qemu", vmid: 7, name: "a" }, { type: "lxc", vmid: 8 }, { type: "storage", storage: "local" }] },
      "/cluster/resources": [{ type: "qemu", vmid: 9, name: "b", pool: "LAB7" }],
    })
    expect(out).toMatchObject({ poolRead: "ok", otherMembers: 1, poolVms: [{ name: "a", vmid: 7 }, { name: "b", vmid: 9 }] })
  })
})

it("hotclone-job-cleanup with valid arguments reaches the job's plan", () => {
  const h = host()
  h.unit("inactive")
  const res = h.run("hotclone-job-cleanup", JOB, "TGT1")
  expect(res.status).not.toBe(0)
  expect(res.stderr).toContain("clone job not found")
  expect(res.stderr).not.toContain("operation not allowed")
  expect(existsSync(`${h.root}/hc.lock.start-${JOB}`)).toBe(true)
})
