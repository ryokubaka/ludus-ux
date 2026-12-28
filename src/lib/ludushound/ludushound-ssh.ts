/**
 * LudusHound SSH helpers — reuses GOAD SSH transport; no Ludus CLI PATH wrapper.
 */

import "server-only"

import {
  buildWorkspaceSshExecPlan,
  isGoadConfigured,
  runWorkspaceSshPlan,
  sshExec,
  sshExecAccountOrUser,
  type SSHCreds,
  type SshExecResult,
} from "@/lib/goad/goad-ssh"
import { resolveLudushoundPath } from "@/lib/core/runtime-paths"
import { ensureLuxHostCurrent } from "@/lib/lux/lux-host-sync"
import { getSettings } from "@/lib/settings/settings-store"
import { isRootProxmoxSshConfigured } from "@/lib/ssh/root-ssh-auth"
import { effectivePrivilegedSshUser } from "@/lib/ssh/root-ssh-preflight"
import {
  LUDUSHOUND_COLLECTION_TARBALL,
  LUDUSHOUND_GO_VERSION,
  assertValidLudushoundWorkspaceId,
  parseValidNeo4jHost,
  shellQuote,
  type LudushoundGenerateArgs,
  buildLudushoundCommand,
} from "@/lib/ludushound/ludushound-wizard-args"

export { type SSHCreds }

/** Whose files a workspace command touches. No `creds` means an admin is impersonating `linuxUser`. */
export interface LudushoundActor {
  creds?: SSHCreds
  linuxUser: string
}

/** Run a workspace command as its owner, never as the host account. */
async function execAsActor(command: string, actor: LudushoundActor): Promise<SshExecResult> {
  const settings = getSettings()
  const plan = buildWorkspaceSshExecPlan({
    owner: actor.linuxUser,
    innerCommand: command,
    ownerSshCreds: actor.creds,
    privilegedSshConfigured: isRootProxmoxSshConfigured(settings),
    // The session gate gives a caller without their own credentials an actor only when an admin impersonates.
    callerIsAdmin: !actor.creds,
    hostSshUser: effectivePrivilegedSshUser(settings.proxmoxSshUser),
  })
  if (!plan.ok) throw new Error(plan.error)
  return runWorkspaceSshPlan(plan)
}

/** Run a lux-host operation this LUX release added, updating the helper on the host first. */
async function runHostOperation(args: readonly string[]): Promise<SshExecResult> {
  let sync = await ensureLuxHostCurrent()
  if (!sync.ok) sync = await ensureLuxHostCurrent({ force: true })
  const result = await sshExec(args)
  if (result.code !== 0 && !sync.ok) {
    return { ...result, stderr: `lux-host on the Ludus host could not be updated: ${sync.detail}` }
  }
  return result
}

function failureText(result: SshExecResult, fallback: string): string {
  return result.stderr.trim() || result.stdout.trim() || `${fallback} (exit ${result.code})`
}

export function isLudushoundSshConfigured(): boolean {
  return isGoadConfigured()
}

export interface LudushoundHostProbe {
  configured: boolean
  ludushoundPath: string
  repoPresent: boolean
  binaryPresent: boolean
  goAvailable: boolean
  collectionTarballPresent: boolean
  collectionTarballPath: string
  error?: string
}

function safePath(p: string): string {
  return p.replace(/'/g, "")
}

export async function probeLudushoundHost(creds?: SSHCreds): Promise<LudushoundHostProbe> {
  const ludushoundPath = resolveLudushoundPath()
  if (!isLudushoundSshConfigured()) {
    return {
      configured: false,
      ludushoundPath,
      repoPresent: false,
      binaryPresent: false,
      goAvailable: false,
      collectionTarballPresent: false,
      collectionTarballPath: `${ludushoundPath}/Collections/${LUDUSHOUND_COLLECTION_TARBALL}`,
      error: "SSH not configured. Set LUDUS_SSH_HOST.",
    }
  }

  const root = safePath(ludushoundPath)
  const tarball = `${root}/Collections/${LUDUSHOUND_COLLECTION_TARBALL}`
  const cmd = [
    `ROOT=${shellQuote(root)}`,
    `TB=${shellQuote(tarball)}`,
    `export PATH="/usr/local/go/bin:$PATH"`,
    `echo REPO:$( [ -d "$ROOT" ] && echo 1 || echo 0 )`,
    `echo BIN:$( [ -x "$ROOT/LudusHound" ] && echo 1 || echo 0 )`,
    `echo GO:$( command -v go >/dev/null 2>&1 && echo 1 || echo 0 )`,
    `echo TB:$( [ -f "$TB" ] && echo 1 || echo 0 )`,
  ].join("; ")

  try {
    const { stdout, stderr, code } = await sshExecAccountOrUser(cmd, creds)
    if (code !== 0 && !stdout.includes("REPO:")) {
      return {
        configured: true,
        ludushoundPath,
        repoPresent: false,
        binaryPresent: false,
        goAvailable: false,
        collectionTarballPresent: false,
        collectionTarballPath: tarball,
        error: stderr || `probe exit ${code}`,
      }
    }
    const flag = (key: string) => new RegExp(`${key}:(\\d)`).exec(stdout)?.[1] === "1"
    return {
      configured: true,
      ludushoundPath,
      repoPresent: flag("REPO"),
      binaryPresent: flag("BIN"),
      goAvailable: flag("GO"),
      collectionTarballPresent: flag("TB"),
      collectionTarballPath: tarball,
    }
  } catch (err) {
    return {
      configured: true,
      ludushoundPath,
      repoPresent: false,
      binaryPresent: false,
      goAvailable: false,
      collectionTarballPresent: false,
      collectionTarballPath: tarball,
      error: (err as Error).message,
    }
  }
}

/** Clone LudusHound under LUDUSHOUND_PATH, or fast-forward an existing clone. */
export async function cloneLudushoundRepo(): Promise<{ ok: boolean; detail: string }> {
  const root = resolveLudushoundPath()
  try {
    const result = await runHostOperation(["ludushound-repo", root])
    if (result.code !== 0 || !result.stdout.includes("CLONE_OK")) {
      return { ok: false, detail: failureText(result, "git clone or pull failed") }
    }
    const action = result.stdout.includes("CLONE_OK pull") ? "updated (git pull)" : "cloned"
    return { ok: true, detail: `LudusHound ${action} at ${root}` }
  } catch (err) {
    return { ok: false, detail: (err as Error).message }
  }
}

/**
 * Install official Go toolchain under /usr/local/go on the Ludus host (root SSH).
 * Idempotent when `go` is already on PATH (including /usr/local/go/bin).
 */
export async function installGoToolchain(opts?: {
  version?: string
}): Promise<{ ok: boolean; detail: string; stdout: string; stderr: string }> {
  const version = (opts?.version || LUDUSHOUND_GO_VERSION).replace(/[^0-9.]/g, "")
  if (!version) {
    return { ok: false, detail: "Invalid Go version", stdout: "", stderr: "" }
  }

  try {
    const { stdout, stderr, code } = await sshExec(["install-go", version])
    if (code !== 0 || !stdout.includes("GO_OK")) {
      return {
        ok: false,
        detail: stderr || stdout || `Go install failed (exit ${code})`,
        stdout,
        stderr,
      }
    }
    const line = stdout.split("\n").find((l) => l.includes("GO_OK")) || "GO_OK"
    return { ok: true, detail: line.replace(/^GO_OK\s*/, "").trim() || `Go ${version} ready`, stdout, stderr }
  } catch (err) {
    return {
      ok: false,
      detail: (err as Error).message,
      stdout: "",
      stderr: (err as Error).message,
    }
  }
}

/**
 * Ensure Go is on the Ludus host (install official tarball under /usr/local if missing).
 * Uses root SSH.
 */
export async function ensureGoToolchain(): Promise<{ ok: boolean; detail: string }> {
  const probe = await probeLudushoundHost(undefined)
  if (probe.goAvailable) {
    return { ok: true, detail: "Go already available" }
  }
  const installed = await installGoToolchain()
  return { ok: installed.ok, detail: installed.detail }
}

/** Build the LudusHound binary on the Ludus host. Installs Go if needed. */
export async function buildLudushoundBinary(): Promise<{ ok: boolean; error?: string }> {
  try {
    const go = await ensureGoToolchain()
    if (!go.ok) {
      return { ok: false, error: go.detail || "Go is not installed on the Ludus host, so LudusHound cannot be built." }
    }
    const result = await runHostOperation(["ludushound-build", resolveLudushoundPath()])
    if (result.code !== 0 || !result.stdout.includes("BUILD_OK")) {
      return { ok: false, error: failureText(result, "go build failed") }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

export async function ensureLudushoundWorkspace(
  workspaceId: string,
  actor: LudushoundActor,
): Promise<string> {
  const root = resolveLudushoundPath()
  const safeId = assertValidLudushoundWorkspaceId(workspaceId)
  const dir = `${root}/workspaces/${safeId}`
  const result = await execAsActor(
    `mkdir -p ${shellQuote(`${dir}/uploads`)} ${shellQuote(`${dir}/out`)}`,
    actor,
  )
  if (result.code !== 0) {
    throw new Error(
      `${failureText(result, `Could not create ${dir}`)}. A LUX admin can fix folder access with Update repo on the LudusHound page.`,
    )
  }
  return dir
}

export async function writeLudushoundRangeId(
  workspaceId: string,
  rangeId: string,
  actor: LudushoundActor,
): Promise<void> {
  const root = resolveLudushoundPath()
  const safeId = assertValidLudushoundWorkspaceId(workspaceId)
  const dir = `${root}/workspaces/${safeId}`
  const file = `${dir}/.ludushound_range_id`
  await execAsActor(
    `mkdir -p ${shellQuote(dir)} && printf '%s' ${shellQuote(rangeId)} > ${shellQuote(file)}`,
    actor,
  )
}

/** Linux limits one command argument to 128 KiB, and this grows by a third as Base64. */
const WRITE_CHUNK_BYTES = 48 * 1024

export async function writeRemoteTextFile(
  remotePath: string,
  content: string,
  actor: LudushoundActor,
): Promise<void> {
  const bytes = Buffer.from(content, "utf8")
  const dir = remotePath.includes("/") ? remotePath.slice(0, remotePath.lastIndexOf("/")) : "."
  const part = shellQuote(`${remotePath}.part`)
  for (let at = 0; at === 0 || at < bytes.length; at += WRITE_CHUNK_BYTES) {
    const b64 = bytes.subarray(at, at + WRITE_CHUNK_BYTES).toString("base64")
    const steps = [`printf '%s' ${shellQuote(b64)} | base64 -d ${at === 0 ? ">" : ">>"} ${part}`]
    if (at === 0) steps.unshift(`mkdir -p ${shellQuote(dir)}`)
    if (at + WRITE_CHUNK_BYTES >= bytes.length) steps.push(`mv -f ${part} ${shellQuote(remotePath)}`)
    const { code, stderr } = await execAsActor(steps.join(" && "), actor)
    if (code !== 0) throw new Error(stderr || `Failed to write ${remotePath}`)
  }
}

export async function readRemoteTextFile(
  remotePath: string,
  actor: LudushoundActor,
): Promise<string> {
  const { stdout, stderr, code } = await execAsActor(
    `cat ${shellQuote(remotePath)} 2>/dev/null || true`,
    actor,
  )
  if (code !== 0) throw new Error(stderr || `Failed to read ${remotePath}`)
  return stdout
}

export async function runLudushoundGenerate(
  args: LudushoundGenerateArgs,
  workspaceDir: string,
  actor: LudushoundActor,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  const root = resolveLudushoundPath()
  const cmd = buildLudushoundCommand(root, args, workspaceDir)
  const result = await execAsActor(cmd, actor)
  return {
    ok: result.code === 0,
    stdout: result.stdout,
    stderr: result.stderr,
    code: result.code,
  }
}

/** Probe Neo4j HTTP transactional endpoint from the Ludus host. */
export async function probeNeo4jFromHost(
  server: string,
  user: string,
  pass: string,
  creds?: SSHCreds,
): Promise<{ ok: boolean; detail: string }> {
  const parsed = parseValidNeo4jHost(server)
  if (!parsed) {
    return {
      ok: false,
      detail: "Invalid Neo4j server host. Provide a bare hostname or IPv4/IPv6 address.",
    }
  }
  const url = `http://${parsed.urlHost}:7474/db/neo4j/tx/commit`
  const body = JSON.stringify({
    statements: [{ statement: "MATCH (n:Domain) RETURN n.name AS name LIMIT 5" }],
  })
  const b64 = Buffer.from(body, "utf8").toString("base64")
  const auth = Buffer.from(`${user}:${pass}`, "utf8").toString("base64")
  const cmd = [
    `BODY=$(echo ${shellQuote(b64)} | base64 -d)`,
    `curl -sS -m 15 -o /dev/null -w '%{http_code}' ` +
      `-H 'Content-Type: application/json' ` +
      `-H @- ` +
      `-d "$BODY" ${shellQuote(url)}`,
  ].join("; ")

  try {
    const { stdout, stderr, code } = await sshExecAccountOrUser(cmd, creds, { stdin: `Authorization: Basic ${auth}\n` })
    const httpCode = stdout.trim().slice(-3)
    const ok = code === 0 && (httpCode === "200" || httpCode === "201")
    const detail = ok
      ? `Neo4j OK (HTTP ${httpCode})`
      : `Neo4j probe failed (HTTP ${httpCode || "?"}): ${stderr || stdout}`
    return { ok, detail }
  } catch (err) {
    return { ok: false, detail: (err as Error).message }
  }
}

export async function listLudushoundWorkspaces(creds?: SSHCreds): Promise<
  Array<{ id: string; rangeId?: string; mtime?: string }>
> {
  const root = resolveLudushoundPath()
  const cmd = [
    `W=${shellQuote(`${root}/workspaces`)}`,
    `if [ ! -d "$W" ]; then exit 0; fi`,
    `for d in "$W"/*/; do`,
    `  [ -d "$d" ] || continue`,
    `  id=$(basename "$d")`,
    `  rid=""`,
    `  [ -f "$d/.ludushound_range_id" ] && rid=$(cat "$d/.ludushound_range_id" 2>/dev/null)`,
    `  mt=$(stat -c %Y "$d" 2>/dev/null || stat -f %m "$d" 2>/dev/null || echo 0)`,
    `  echo "$id|$rid|$mt"`,
    `done`,
  ].join("\n")

  const { stdout, stderr, code } = await sshExecAccountOrUser(cmd, creds)
  if (code !== 0) throw new Error(stderr || `Could not list workspaces (exit ${code})`)
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, rangeId, mtime] = line.split("|")
      return {
        id,
        rangeId: rangeId || undefined,
        mtime: mtime || undefined,
      }
    })
}
