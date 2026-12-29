import { describe, expect, it } from "vitest"
import { normalizeLudusApiKeyInput } from "@/lib/users/resolve-root-api-key"

describe("normalizeLudusApiKeyInput", () => {
  it("strips CRLF and BOM", () => {
    expect(normalizeLudusApiKeyInput("ROOT.k\r\n")).toBe("ROOT.k")
    expect(normalizeLudusApiKeyInput("\uFEFFROOT.k")).toBe("ROOT.k")
  })

  it("strips matching quotes", () => {
    expect(normalizeLudusApiKeyInput('"ROOT.secret"')).toBe("ROOT.secret")
    expect(normalizeLudusApiKeyInput("'ROOT.secret'")).toBe("ROOT.secret")
  })
})
