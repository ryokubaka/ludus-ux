import { stripAnsi } from "@/lib/logs/strip-ansi"

/** One host that a deploy gave up on, with the task that stopped it. */
export interface DeployTaskFailure {
  /** Empty when the error is not about one host. */
  host: string
  task: string | null
  message: string
  unreachable: boolean
}

/** What `GET /api/exercise/[id]/slots/[slotId]/deploy-log` returns. */
export interface SlotDeployReport {
  rangeId: string
  deploy: { status: string; startedAt: number | null; endedAt: number | null } | null
  failures: DeployTaskFailure[]
  /** End of the raw log. LUX admins only. */
  excerpt: string[]
  /** Why there is no log to read. */
  note: string | null
}

const MESSAGE_LIMIT = 600

const TASK_LINE = /(?:TASK|RUNNING HANDLER) \[(.*)\] \**\s*$/
const FAILURE_LINE = /(?:^|\s)(?:fatal|failed): \[([^\]]+)\]:?(?: (FAILED|UNREACHABLE)!)?(?: \(item=.*?\))? => (.*)$/
const RECAP_LINE = /(?:^|\s)(\S+)\s+: ok=\d+\s+changed=\d+\s+unreachable=(\d+)\s+failed=(\d+)/
const TOP_LEVEL_ERROR = /^\s*(?:ERROR!|\[ERROR\]:?)\s+(.*)$/
const BARE_EXIT = /^(?:non-zero return code|MODULE FAILURE[\s\S]*)$/i
const LOOP_SUMMARY = /^(One or more items failed|All items completed)$/i

interface LoggedFailure {
  host: string
  /** What this host had recorded before it. */
  before: DeployTaskFailure | undefined
}

function shorten(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > MESSAGE_LIMIT ? `${flat.slice(0, MESSAGE_LIMIT - 1)}…` : flat
}

function failureMessage(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>
    const texts = [parsed.msg, parsed.stderr, parsed.module_stderr, parsed.reason, parsed.stdout].filter(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    )
    // A failed command says only "non-zero return code" in `msg`. What it printed says why.
    const detail = texts.find((value) => !BARE_EXIT.test(value.trim())) ?? texts[0]
    if (detail) return shorten(detail)
  } catch {
    // Not one line of JSON. Show it as it is.
  }
  return shorten(payload)
}

/**
 * Read an Ansible log and list the hosts the deploy failed on.
 * Failures Ansible ignored or rescued do not count: the play recap has the final say,
 * and for each host it counts, the last failure logged is the one that stopped it.
 */
export function parseDeployFailures(log: string): DeployTaskFailure[] {
  const last = new Map<string, DeployTaskFailure>()
  const failedHosts = new Map<string, boolean>()
  const errors: string[] = []
  let sawRecap = false
  let task: string | null = null
  /** The failure just logged, so a following `...ignoring` can take it back. */
  let latest = null as LoggedFailure | null

  for (const line of stripAnsi(log).split("\n")) {
    const header = TASK_LINE.exec(line)
    if (header) {
      task = header[1]!.trim()
      latest = null
      continue
    }
    const failure = FAILURE_LINE.exec(line)
    if (failure) {
      const host = failure[1]!.split(" -> ")[0]!.trim()
      const message = failureMessage(failure[3]!)
      const before: DeployTaskFailure | undefined = latest?.host === host ? latest.before : last.get(host)
      latest = { host, before }
      // A failed loop ends with a summary line. The item's own message says more.
      if (LOOP_SUMMARY.test(message) && last.get(host)?.task === task) continue
      last.set(host, { host, task, message, unreachable: failure[2] === "UNREACHABLE" })
      continue
    }
    if (line.trim() === "...ignoring" && latest) {
      if (latest.before) last.set(latest.host, latest.before)
      else last.delete(latest.host)
      latest = null
      continue
    }
    const recap = RECAP_LINE.exec(line)
    if (recap) {
      sawRecap = true
      const unreachable = Number(recap[2]) > 0
      if (unreachable || Number(recap[3]) > 0) failedHosts.set(recap[1]!, unreachable)
      continue
    }
    const error = TOP_LEVEL_ERROR.exec(line)
    if (error) errors.push(shorten(error[1]!))
  }

  const failures = sawRecap
    ? Array.from(failedHosts, ([host, unreachable]) =>
        last.get(host) ?? {
          host,
          task: null,
          message: "Ansible counted a failure for this host but logged no message for it.",
          unreachable,
        },
      )
    : Array.from(last.values())
  if (failures.length > 0) return failures
  return errors.slice(-3).map((message) => ({ host: "", task: null, message, unreachable: false }))
}
