import { describe, expect, it } from "vitest"
import { sqliteNeedsDeleteJournal } from "@/lib/core/db"
import { publicRedirectUrl } from "@/lib/core/request-origin"

const NINEP = "E:\\134 /app/data 9p rw,noatime 0 0\n/dev/sda / ext4 rw 0 0\n"

describe("sqliteNeedsDeleteJournal", () => {
  it("uses a rollback journal on 9p and WAL on ext4", () => {
    expect(sqliteNeedsDeleteJournal("/app/data/ludus-ux.db", NINEP)).toBe(true)
    expect(sqliteNeedsDeleteJournal("/app/data/ludus-ux.db", "/dev/sda /app ext4 rw 0 0\n")).toBe(false)
  })
})

describe("publicRedirectUrl", () => {
  it("keeps a signed-out refresh on the host the browser opened", () => {
    const request = {
      url: "http://0.0.0.0:3000/dashboard",
      headers: {
        get(name: string) {
          if (name === "host") return "localhost"
          if (name === "x-forwarded-proto") return "https"
          return null
        },
      },
    }
    expect(publicRedirectUrl(request, "/login").href).toBe("https://localhost/login")
  })
})
