import "server-only"

import { inflateSync } from "zlib"
import { proxmoxGuestExec, type ProxmoxGuestExecResult } from "@/lib/proxmox/proxmox-guest-agent"
import type { ExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"

/** Most characters one relay call prints, well under the guest agent's 1 MiB output limit. */
export const RELAY_PAGE_CHARS = 400_000
const MAX_PAGES = 40
const MAX_INFLATED_BYTES = 128 * 1024 * 1024

/**
 * Python `emit(obj)`. Small answers print as plain JSON. Larger ones are compressed, and what
 * does not fit in one page waits in a private temp file for the next calls.
 */
export const PY_EMIT = [
  "import base64, glob, json, os, tempfile, time, zlib",
  `PAGE = ${RELAY_PAGE_CHARS}`,
  "def emit(obj):",
  "  text = json.dumps(obj, separators=(',', ':'))",
  "  if len(text) <= 65536:",
  "    print(text)",
  "    return",
  "  packed = base64.b64encode(zlib.compress(text.encode('utf-8'), 6)).decode('ascii')",
  "  out = {'z': packed[:PAGE]}",
  "  if len(packed) > PAGE:",
  "    for old in glob.glob(os.path.join(tempfile.gettempdir(), 'lux-relay-*')):",
  "      try:",
  "        if time.time() - os.path.getmtime(old) > 600: os.remove(old)",
  "      except OSError: pass",
  "    fd, path = tempfile.mkstemp(prefix='lux-relay-')",
  "    with os.fdopen(fd, 'w') as fh: fh.write(packed)",
  "    out.update(spill=os.path.basename(path), total=len(packed))",
  "  print(json.dumps(out))",
]

const PAGE_SCRIPT = [
  "import os, sys, tempfile",
  "name, offset, size = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])",
  "path = os.path.join(tempfile.gettempdir(), name)",
  "with open(path) as fh:",
  "  fh.seek(offset)",
  "  part = fh.read(size)",
  "  if not fh.read(1): os.remove(path)",
  "print(part)",
].join("\n")

/** Run a relay script that answers through `emit` and return its JSON text in `stdout`. */
export async function execRelay(
  creds: ExerciseProxmoxCredentials,
  vmid: number,
  script: string,
  options: { inputData: string; timeoutMs: number },
): Promise<ProxmoxGuestExecResult> {
  const res = await proxmoxGuestExec(creds, vmid, ["/usr/bin/python3", "-c", script], options)
  if (!res.ok || !res.stdout.startsWith('{"z"')) return res
  const fail = (error: string): ProxmoxGuestExecResult => ({ ...res, ok: false, stdout: "", error })
  try {
    const head = JSON.parse(res.stdout) as { z: string; spill?: string; total?: number }
    const parts = [head.z]
    let have = head.z.length
    if (head.spill) {
      const total = head.total ?? 0
      if (!/^lux-relay-[A-Za-z0-9_]+$/.test(head.spill) || total > RELAY_PAGE_CHARS * MAX_PAGES) {
        return fail("Caldera returned more data than LUX can read.")
      }
      while (have < total) {
        const page = await proxmoxGuestExec(
          creds,
          vmid,
          ["/usr/bin/python3", "-c", PAGE_SCRIPT, head.spill, String(have), String(RELAY_PAGE_CHARS)],
          { timeoutMs: 20_000 },
        )
        const part = page.ok && page.exitCode === 0 ? page.stdout.trim() : ""
        if (!part) return fail(page.error || "Could not read the rest of Caldera's answer.")
        parts.push(part)
        have += part.length
      }
    }
    const body = inflateSync(Buffer.from(parts.join(""), "base64"), { maxOutputLength: MAX_INFLATED_BYTES })
    return { ...res, stdout: body.toString("utf8") }
  } catch {
    return fail("Unreadable compressed answer from the Caldera relay.")
  }
}
