import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { assertLudusFetchUrl, ludusFetch } from "@/lib/ludus/ludus-fetch"

describe("assertLudusFetchUrl", () => {
  it("rejects file, userinfo, and metadata hosts and still allows a private lab URL", () => {
    expect(() => assertLudusFetchUrl("file:///etc/passwd")).toThrow(/http or https/)
    expect(() => assertLudusFetchUrl("https://user:pass@10.1.1.1/")).toThrow(/userinfo/)
    expect(() => assertLudusFetchUrl("http://169.254.169.254/latest/meta-data")).toThrow(/metadata/)
    expect(() => assertLudusFetchUrl("http://metadata.google.internal/computeMetadata/v1/")).toThrow(/metadata/)
    expect(assertLudusFetchUrl("https://10.2.0.5:8080/api").hostname).toBe("10.2.0.5")
  })
})

describe("ludusFetch over a real socket", () => {
  let server: Server
  let base = ""
  const prevInsecure = process.env.LUDUS_TLS_INSECURE

  beforeAll(async () => {
    // The node:http transport is the one that builds the Response by hand.
    process.env.LUDUS_TLS_INSECURE = "true"
    server = createServer((req, res) => {
      if (req.url === "/204") res.writeHead(204).end()
      else if (req.url === "/304") res.writeHead(304).end()
      else if (req.url === "/cut") {
        res.writeHead(200, { "content-length": "100" })
        res.write("partial")
        setTimeout(() => res.destroy(), 20)
      } else if (req.url === "/slow-body") {
        res.writeHead(200)
        res.write("{")
      } else res.end("ok")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    if (prevInsecure === undefined) delete process.env.LUDUS_TLS_INSECURE
    else process.env.LUDUS_TLS_INSECURE = prevInsecure
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  it("returns 204 and 304 without a body", async () => {
    expect((await ludusFetch(`${base}/204`, { method: "DELETE" })).status).toBe(204)
    expect((await ludusFetch(`${base}/304`)).status).toBe(304)
  })

  it("rejects when the connection drops in the middle of a body", async () => {
    await expect(ludusFetch(`${base}/cut`).then((r) => r.text())).rejects.toThrow()
  })

  it("aborts a body that never ends, and leaves no listener after a normal reply", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)
    await expect(
      ludusFetch(`${base}/slow-body`, { signal: controller.signal }).then((r) => r.text()),
    ).rejects.toMatchObject({ name: "AbortError" })

    const signal = new AbortController().signal
    const removed = vi.spyOn(signal, "removeEventListener")
    await (await ludusFetch(`${base}/ok`, { signal })).text()
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function))
  })
})
