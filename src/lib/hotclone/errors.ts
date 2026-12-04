import { NextResponse } from "next/server"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

export type HotcloneErrorCode =
  | "plugin_not_installed" | "plugin_needs_repair" | "plugin_busy" | "host_incompatible"
  | "helper_outdated" | "update_key_missing" | "host_op_failed" | "host_timeout"
  | "source_not_found" | "source_not_ready" | "source_not_published" | "source_protected"
  | "source_has_dependents" | "source_incompatible"
  | "forbidden" | "impersonation_not_allowed"
  | "target_invalid" | "target_busy" | "target_not_empty" | "target_exists"
  | "insufficient_memory" | "clone_failed" | "guest_mac_mismatch" | "guest_readdress_failed"
  | "ludus_error" | "ludus_deploy_failed" | "guest_cleanup_failed" | "goad_workspace_failed"
  | "job_not_found" | "cancelled" | "api_key_unavailable" | "bad_request"

/** HTTP status a code maps to when the thrower does not pass one. */
export function hotcloneDefaultStatus(code: HotcloneErrorCode): number {
  switch (code) {
    case "source_not_found":
    case "job_not_found":
      return 404
    case "forbidden":
    case "impersonation_not_allowed":
      return 403
    case "bad_request":
    case "target_invalid":
      return 400
    case "host_op_failed":
    case "host_timeout":
    case "ludus_error":
      return 502
    default:
      return 409
  }
}

export class HotcloneError extends Error {
  readonly httpStatus: number

  /**
   * @param httpStatus Omit to use `hotcloneDefaultStatus(code)`.
   * @param details Extra JSON fields for the response body, for example `{ dependents }`.
   *   Never put a secret here. `error` and `code` cannot be overridden.
   */
  constructor(
    readonly code: HotcloneErrorCode,
    message: string,
    httpStatus?: number,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = "HotcloneError"
    this.httpStatus = httpStatus ?? hotcloneDefaultStatus(code)
  }
}

export function isHotcloneError(err: unknown): err is HotcloneError {
  return err instanceof HotcloneError
}

/**
 * Route helper: HotcloneError → `{ error, code, ...details }` with its status.
 * Anything else is logged and answered as a 500 with a safe message and no `code`.
 */
export function hotcloneErrorResponse(scope: string, err: unknown): NextResponse {
  if (err instanceof HotcloneError) {
    return NextResponse.json(
      { ...(err.details ?? {}), error: err.message, code: err.code },
      { status: err.httpStatus },
    )
  }
  return NextResponse.json({ error: logAndSafeError(scope, err) }, { status: 500 })
}
