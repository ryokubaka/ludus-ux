import { EventEmitter } from "node:events"
import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ connect: vi.fn(), readPrivateKey: vi.fn() }))

vi.mock("ssh2", () => ({
  Client: class extends EventEmitter {
    connect(cfg: unknown) {
      m.connect(cfg)
      this.emit("error", new Error("stop"))
    }
    end() {}
  },
}))
vi.mock("@/lib/ssh/root-ssh-auth", () => ({
  readPrivateKey: m.readPrivateKey,
  getSshKeyPassphrase: () => undefined,
}))
vi.mock("@/lib/ssh/ssh-host-key", () => ({
  attachSshHostVerifier: (cfg: unknown) => cfg,
  explainSshHostKeyError: (message: string) => message,
}))

import { sshExec } from "@/lib/ssh/proxmox-ssh"

describe("sshExec key selection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.readPrivateKey.mockImplementation((s?: { proxmoxSshKeyPath: string }) =>
      Buffer.from(s ? `draft:${s.proxmoxSshKeyPath}` : "saved"))
  })

  it("uses the draft key when a key path is passed", async () => {
    await expect(sshExec("h", 22, "root", "", "true", { keyPath: "/app/ssh/new" })).rejects.toThrow("stop")
    expect(String(m.connect.mock.calls[0][0].privateKey)).toBe("draft:/app/ssh/new")
  })

  it("uses the saved key otherwise", async () => {
    await expect(sshExec("h", 22, "root", "", "true")).rejects.toThrow("stop")
    expect(String(m.connect.mock.calls[0][0].privateKey)).toBe("saved")
  })
})
