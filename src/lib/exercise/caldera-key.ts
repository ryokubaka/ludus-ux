import "server-only"
import { logInfo } from "@/lib/logs/log-safe"

import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"
import { cachedControlManifest } from "@/lib/exercise/platform/manifest-cache"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { getExerciseControlCalderaApiKey, getExerciseRecord, updateExerciseSettings } from "@/lib/exercise/store"

const readKeyScript = (path = "/opt/caldera/conf/local.yml", field = "api_key_red") => [
  "import re, pathlib",
  `for p in ['${path}', '/opt/caldera/conf/default.yml']:`,
  "  fp = pathlib.Path(p)",
  "  if fp.exists():",
  "    txt = fp.read_text('utf-8', 'ignore')",
  "    m = re.search(r'^\\s*" + field + "\\s*:\\s*[\"\\']?([^\\s\"\\'#]+)', txt, re.M)",
  "    if m:",
  "      print(m.group(1))",
  "      break",
].join("\n")

/** The red API key from Caldera's config on its VM, or null when it cannot be read. */
export async function readCalderaKeyFromGuest(vmid: number, onlyPool?: string): Promise<string | null> {
  try {
    const contract = cachedControlManifest()?.controlCaldera
    const script = readKeyScript(contract?.configPath, contract?.apiKeyField)
    const res = await proxmoxGuestExec(resolveExerciseProxmoxCredentials({ onlyPool }), vmid, ["/usr/bin/python3", "-c", script], {
      timeoutMs: 12_000,
    })
    return res.ok && res.stdout.trim() ? res.stdout.trim().split(/\s+/)[0] || null : null
  } catch {
    return null
  }
}

const RETRY_FIRST_MS = 30_000
const RETRY_MAX_MS = 10 * 60_000

type Attempt = { rejected: string; nextAt: number; wait: number; running?: Promise<string | null> }
const g = globalThis as typeof globalThis & { __luxCalderaKeyAttempts?: Map<string, Attempt> }
const attempts = () => (g.__luxCalderaKeyAttempts ??= new Map())

export function resetCalderaKeyRecoveryForTests(): void {
  attempts().clear()
}

/**
 * Caldera rejected the saved key of an exercise's Control Zone. Read the key from the VM again
 * and return it when it differs. Concurrent callers share one read, and a read that finds
 * nothing new holds off the next one, longer each time.
 */
export async function recoverControlCalderaKey(exerciseId: string, rejected: string): Promise<string | null> {
  const saved = getExerciseControlCalderaApiKey(exerciseId)
  if (!saved) return null
  if (saved !== rejected) return saved
  const vmid = getExerciseRecord(exerciseId)?.controlCalderaVmProxmoxId
  if (vmid == null) return null

  const last = attempts().get(exerciseId)
  if (last?.rejected === rejected) {
    if (last.running) return last.running
    if (Date.now() < last.nextAt) return null
  }
  const wait = last?.rejected === rejected ? Math.min(last.wait * 2, RETRY_MAX_MS) : RETRY_FIRST_MS
  const attempt: Attempt = { rejected, nextAt: 0, wait }
  attempt.running = (async () => {
    const found = await readCalderaKeyFromGuest(vmid)
    attempt.running = undefined
    attempt.nextAt = Date.now() + wait
    const current = getExerciseControlCalderaApiKey(exerciseId)
    if (getExerciseRecord(exerciseId)?.controlCalderaVmProxmoxId !== vmid || !current) return null
    if (current !== rejected) return current
    if (!found || found === rejected) return null
    updateExerciseSettings(exerciseId, { controlCalderaApiKey: found })
    attempts().delete(exerciseId)
    logInfo(`[exercise] ${exerciseId}: read a new Caldera key from its VM`)
    return found
  })()
  attempts().set(exerciseId, attempt)
  return attempt.running
}
