import { describe, expect, it } from "vitest"
import { parseLudusJsonBody } from "@/lib/ludus/ludus-json"

describe("parseLudusJsonBody", () => {
  it("reads one JSON object", () => {
    expect(parseLudusJsonBody('{"result":"ok"}')).toEqual({ result: "ok" })
  })

  it("keeps the assign result when Ludus writes another line after it", () => {
    const result = {
      result: "Range luxai-ludus assigned to user smeowden successfully",
    }
    const body = `${JSON.stringify(result)}\nPLAY [Access control]`
    expect(() => JSON.parse(body)).toThrow(/after JSON at position \d+ \(line 2 column 1\)/)
    expect(parseLudusJsonBody(body)).toEqual(result)
  })

  it("uses the last JSON value when a second object follows the first", () => {
    const body = '{"result":"partial"}\n{"error":"User smeowden already has access to range luxai-ludus"}'
    const parsed = JSON.parse(body.slice(0, body.indexOf("\n")))
    expect(parsed).toEqual({ result: "partial" })
    expect(parseLudusJsonBody(body)).toEqual({
      error: "User smeowden already has access to range luxai-ludus",
    })
  })

  it("still rejects a body that is not JSON", () => {
    expect(() => parseLudusJsonBody("PLAY [Access control]")).toThrow(SyntaxError)
  })
})
