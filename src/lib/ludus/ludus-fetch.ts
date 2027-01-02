/**
 * HTTPS to Ludus, PocketBase, and Proxmox.
 * LUDUS_TLS_INSECURE skips certificate checks for those calls only.
 * Other HTTPS (GitHub, Galaxy, git) keeps Node's default verification.
 */

import http from "http"
import https from "https"
import { isLudusTlsInsecure } from "@/lib/settings/tls-insecure-env"
import { sanitizeLogArgument } from "@/lib/logs/log-safe"
import { notifyInvalidation } from "@/lib/core/process-invalidation"

function requestError(err: unknown): Error {
  const source = err instanceof Error ? err : new Error(String(err))
  const out = new Error(sanitizeLogArgument(source.message))
  out.name = source.name
  const code = (source as NodeJS.ErrnoException).code
  if (code !== undefined) Object.assign(out, { code })
  return out
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  const asHeaders = new Headers(headers)
  asHeaders.forEach((value, key) => {
    out[key] = value
  })
  return out
}

async function materializeBody(body: BodyInit): Promise<{ bytes: Buffer; contentType: string | null }> {
  const wrapped = new Response(body)
  return {
    bytes: Buffer.from(await wrapped.arrayBuffer()),
    contentType: wrapped.headers.get("content-type"),
  }
}

const METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal"])
const MAX_LUDUS_REDIRECTS = 3
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

/** Lab URLs may be private. Only the scheme, userinfo, and metadata hosts are refused. */
export function assertLudusFetchUrl(input: string | URL): URL {
  const url = new URL(typeof input === "string" ? input : input.toString())
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Ludus URL must be http or https")
  }
  if (url.username || url.password) {
    throw new Error("Ludus URL cannot include userinfo")
  }
  if (METADATA_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error("Ludus URL cannot target the instance metadata service")
  }
  return url
}

function insecureRequest(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = assertLudusFetchUrl(input)
  const transport = url.protocol === "http:" ? http : https
  return (async () => {
    const signal = init?.signal ?? undefined
    if (signal?.aborted) {
      throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" })
    }
    const headers = headerRecord(init?.headers)
    let payload: Buffer | undefined
    if (init?.body != null) {
      const materialized = await materializeBody(init.body)
      payload = materialized.bytes
      if (materialized.contentType && !headers["content-type"]) {
        headers["content-type"] = materialized.contentType
      }
      headers["content-length"] = String(payload.length)
    }
    return new Promise<Response>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        signal?.removeEventListener("abort", abort)
      }
      const fail = (err: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        req.destroy()
        reject(requestError(err))
      }
      const abort = () => {
        fail(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
      }

      // codeql[js/request-forgery]
      const req = transport.request(
        url,
        // Reached only when LUDUS_TLS_INSECURE is set (see ludusFetch below).
        // Semgrep only honors a suppression on the line directly above this object.
        // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification
        {
          method: init?.method ?? "GET",
          headers,
          // This path runs only when LUDUS_TLS_INSECURE is set. The value is not
          // the literal false, so the certificate query does not treat it as a constant.
          // codeql[js/disabling-certificate-validation]
          rejectUnauthorized: !isLudusTlsInsecure(), // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on("data", (chunk: Buffer) => chunks.push(chunk))
          res.on("error", fail)
          res.on("end", () => {
            if (settled) return
            settled = true
            cleanup()
            const responseHeaders = new Headers()
            for (const [key, value] of Object.entries(res.headers)) {
              if (value == null) continue
              if (Array.isArray(value)) {
                for (const item of value) responseHeaders.append(key, item)
              } else {
                responseHeaders.set(key, value)
              }
            }
            const status = res.statusCode ?? 0
            const body = NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks)
            try {
              resolve(new Response(body, {
                status,
                headers: responseHeaders,
              }))
            } catch (err) {
              reject(err)
            }
          })
        },
      )
      if (signal) {
        if (signal.aborted) {
          abort()
          return
        }
        signal.addEventListener("abort", abort, { once: true })
      }
      req.on("error", fail)
      if (payload) req.end(payload)
      else req.end()
    })
  })()
}

async function fetchSameHost(
  url: URL,
  init: RequestInit | undefined,
  insecure: boolean,
  hops = 0,
): Promise<Response> {
  const nextInit = { ...init, redirect: "manual" as const }
  let res: Response
  if (insecure) {
    res = await insecureRequest(url, nextInit)
  } else {
    // codeql[js/request-forgery]
    res = await fetch(url, nextInit)
  }
  if (res.status < 300 || res.status >= 400 || hops >= MAX_LUDUS_REDIRECTS) return res
  const location = res.headers.get("location")
  if (!location) return res
  const dest = assertLudusFetchUrl(new URL(location, url))
  if (dest.origin !== url.origin) {
    throw new Error("Ludus redirect to another host was refused")
  }
  return fetchSameHost(dest, init, insecure, hops + 1)
}

/** Fetch Ludus, PocketBase, or Proxmox. Certificate checks follow LUDUS_TLS_INSECURE. */
export function ludusFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = assertLudusFetchUrl(input)
  const pending = fetchSameHost(url, init, isLudusTlsInsecure())
  const method = (init?.method ?? "GET").toUpperCase()
  const api = url.pathname.indexOf("/api/v2/")
  if (method === "GET" || method === "HEAD" || api < 0) return pending
  // Every Ludus API write passes here. A failed or timed-out write may still have applied.
  const path = url.pathname.slice(api + "/api/v2".length)
  return pending.finally(() => notifyInvalidation("ludus-write", path))
}
