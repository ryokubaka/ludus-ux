import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  ludusPost: vi.fn(),
  sshExec: vi.fn(),
  revalidate: vi.fn(),
  repairHome: vi.fn(async () => undefined),
}))

vi.mock("@/lib/ansible/ansible-requirements-server", () => ({ fetchInstalledAnsibleServer: vi.fn() }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusPost: mocks.ludusPost }))
vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: mocks.revalidate }))
vi.mock("@/lib/ansible/ansible-home-repair", () => ({ ensureAnsibleHomeLayoutAsRoot: mocks.repairHome }))
vi.mock("@/lib/goad/goad-ssh", () => ({ sshExec: mocks.sshExec, sshExecAccount: mocks.sshExec }))
vi.mock("@/lib/core/runtime-paths", () => ({ resolveLudushoundPath: () => "/opt/LudusHound" }))

import { installLudushoundCollectionFromTarball } from "@/lib/ludushound/ludushound-ansible-requirements"

const tarball = "/opt/LudusHound/Collections/bagelByt3s-ludushound-1.0.0.tar.gz"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.ludusPost.mockResolvedValue({ data: { result: "ok" }, status: 201 })
})

describe("installLudushoundCollectionFromTarball", () => {
  it("gives the key to the Ludus API only, never to a host command", async () => {
    const result = await installLudushoundCollectionFromTarball({ apiKey: "alice.key", linuxUser: "alice" })
    expect(result.ok).toBe(true)
    const [path, body, opts] = mocks.ludusPost.mock.calls[0]
    expect(path).toBe("/ansible/collection")
    expect(body).toEqual({ collection: tarball, action: "install", force: true })
    expect(opts.apiKey).toBe("alice.key")
    expect(mocks.sshExec).not.toHaveBeenCalled()
    expect(opts.timeout).toBeGreaterThan(5 * 60_000)
    expect(mocks.repairHome).toHaveBeenCalledWith("alice")
  })

  it("reports every failure, so an old collection is never taken for the new one", async () => {
    for (const error of ["Collection already installed.", "Unable to install"]) {
      mocks.ludusPost.mockResolvedValue({ error, status: 409 })
      expect(await installLudushoundCollectionFromTarball({ apiKey: "k" })).toEqual({ ok: false, detail: error })
    }
  })
})
