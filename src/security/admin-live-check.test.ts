/**
 * Policy lint, not a behavior test. It scans route and library source for
 * reads of the cookie's isAdmin and proves nothing about revocation at run
 * time; session-admin-check.test.ts and the route tests cover that.
 *
 * An admin branch must use the live Ludus check. The cookie's isAdmin is up to
 * 8 hours old, so a demoted admin keeps any handler that reads it directly.
 * Each exception is written down with its reason. The check is per handler, so
 * a POST that calls requireAdmin does not hide a cookie read in GET.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const API_ROOT = path.join(process.cwd(), "src", "app", "api")

/** Reads of the cookie flag. */
const COOKIE_ADMIN = /\b(session|gate\.session|resolved)\??\.isAdmin\b/
/** Live checks against Ludus. */
const LIVE_ADMIN = /\b(requireAdmin|resolveLudusIsAdmin|liveSessionIsAdmin)\s*\(/

const EXCEPTIONS: Record<string, string> = {
  "auth/login": "Sets the flag from the live Ludus profile.",
  "auth/session": "Re-checks Ludus and re-signs the cookie when the flag changed.",
}

/** src/lib files that read the cookie flag, and why each one is safe. */
const LIB_READS: Record<string, string> = {
  "session/session-admin-check.ts": "The live check itself.",
  "session/require-admin.ts": "Compares the cookie with the live answer.",
  "session/require-admin-page.ts": "Compares the cookie with the live answer.",
  "session/session-node.ts": "Copies the flag when it re-signs the cookie.",
  "admin/admin-impersonation-request.ts": "cookieImpersonation is for logs; requests go through the live check.",
  "blueprints/blueprint-delete-authz.ts": "The route passes the live flag in.",
  "blueprints/blueprint-global-install.ts": "Only selects the caller's own API key, which Ludus authorizes.",
  "ludus/ludus-share-picker-server.ts": "Only selects the caller's own API key, which Ludus authorizes.",
  "sources/source-publication.ts": "Only selects the caller's own API key, which Ludus authorizes.",
  "sources/list-visible-ludus-sources.ts": "An admin flag adds nothing to the caller's own list.",
  "core/server-prefetch.ts": "Admin pages pass the session from requireAdminPage.",
}

function routeFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) out.push(...routeFiles(full))
    else if (name === "route.ts") out.push(full)
  }
  return out
}

function localFunctions(source: string): Map<string, string> {
  const fns = new Map<string, string>()
  const starts = [...source.matchAll(/^(?:async\s+)?function\s+(\w+)\s*[(<]|^const\s+(\w+)\s*=\s*(?:async\s*)?\(/gm)]
  for (let i = 0; i < starts.length; i++) {
    const match = starts[i]
    const end = i + 1 < starts.length ? starts[i + 1].index : source.length
    fns.set(match[1] ?? match[2], source.slice(match.index, end))
  }
  return fns
}

function delegated(code: string, locals: Map<string, string>, seen = new Set<string>()): string {
  let out = code
  for (const [name, body] of locals) {
    const delegates = new RegExp(`\\b${name}\\s*\\(|=\\s*${name}\\s*$`, "m")
    if (seen.has(name) || !delegates.test(code)) continue
    seen.add(name)
    out += `\n${delegated(body, locals, seen)}`
  }
  return out
}

describe("policy lint: admin branches use a live admin check", () => {
  it("no route trusts the cookie's isAdmin alone", () => {
    const offenders: string[] = []
    for (const file of routeFiles(API_ROOT)) {
      const source = readFileSync(file, "utf8").replace(/\r\n/g, "\n")
      const route = path.relative(API_ROOT, path.dirname(file)).split(path.sep).join("/")
      if (route in EXCEPTIONS) continue
      const locals = localFunctions(source)
      const exportsRe = /^export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD)\b|^export\s+const\s+(GET|POST|PUT|PATCH|DELETE|HEAD)\s*=/gm
      const found = [...source.matchAll(exportsRe)]
      found.forEach((match, index) => {
        const end = index + 1 < found.length ? found[index + 1].index : source.length
        const body = source.slice(match.index, end)
        const code = delegated(body, locals)
        if (COOKIE_ADMIN.test(code) && !LIVE_ADMIN.test(code)) {
          offenders.push(`${route} ${match[1] ?? match[2]}`)
        }
      })
    }
    expect(offenders.sort()).toEqual([])
  })

  it("a library helper that reads the cookie flag is listed with its reason", () => {
    const LIB = path.join(process.cwd(), "src", "lib")
    const reads = readdirSync(LIB, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) => COOKIE_ADMIN.test(readFileSync(path.join(LIB, f), "utf8")))
      .map((f) => f.split(path.sep).join("/"))
    const unlisted = reads.filter((f) => !(f in LIB_READS))
    expect(unlisted, "check Ludus with liveSessionIsAdmin, or add the reason to LIB_READS").toEqual([])
    expect(Object.keys(LIB_READS).filter((f) => !reads.includes(f)), "remove stale LIB_READS rows").toEqual([])
  })
})
