/** Written by the store when LUX restarted in the middle of an apply. */
export const applyInterrupted = (output: string): boolean => output.startsWith("Apply interrupted:")

/** What a failed card says. Only a guest command is known to have run. */
export function failedChangeNote(kind: string, output: string): string {
  if (applyInterrupted(output)) {
    return "LUX restarted before the host answered, so the result is unknown. Check the range. This card will not send it again."
  }
  if (kind === "guest_command") return "The command ran and failed. This card will not run it again."
  return "This was sent to the host and failed. This card will not send it again."
}

/** Ansible prints `failed=0` on a clean recap. That word is not a failed task. */
export function guestOutputFailed(output: string): boolean {
  if (applyInterrupted(output)) return true
  if (/\bfailed=[1-9]\d*\b/.test(output) || /\bunreachable=[1-9]\d*\b/.test(output)) return true
  return /\b(fatal:|FAILED!|exited [1-9]|non-zero|rc=[1-9])/i.test(output)
}
