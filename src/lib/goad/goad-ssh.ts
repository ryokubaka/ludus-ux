/**
 * GOAD SSH integration - runs server-side only.
 * Connects to the Ludus server via SSH and runs goad commands.
 *
 * All public GOAD functions accept an optional SSHCreds parameter.
 * When provided (user-facing operations), the logged-in user's own
 * SSH credentials are used so that GOAD runs in their personal context.
 * When omitted (e.g. admin/root operations like change-password), the
 * root credentials from the settings store are used as fallback.
 *
 * This file streams GOAD runs and re-exports the rest of the GOAD SSH API:
 * - goad-ssh-transport.ts: connection settings and one-shot commands
 * - goad-ssh-workspace.ts: account switching and the 0600 env file
 * - goad-ssh-catalog.ts: instances, labs, extensions, inventories
 * - goad-ssh-scripts.ts: scripts that run on the host
 */

import { randomUUID } from "crypto"
import { Client as SSHClient, type ClientChannel } from "ssh2"
import { getSettings } from "@/lib/settings/settings-store"
import { effectivePrivilegedSshUser } from "@/lib/ssh/root-ssh-preflight"
import { filterLudusDeployTags } from "@/lib/ludus/ludus-deploy-tags"
import { ensureUserDefinedRolesTag } from "@/lib/ludus/ludus-deploy-only-roles"
import { stripAnsi } from "@/lib/logs/strip-ansi"
import { buildEnsureGoadVenvShell, buildGoadGitSafeDirectoryShell } from "@/lib/goad/goad-ansible-env"
import {
  buildAnsibleCpPreamble,
  resolveGoadLinuxUser,
} from "@/lib/ludus/ludus-ansible-preflight"
import { ensureAnsibleHomeLayoutAsRoot } from "@/lib/ansible/ansible-home-repair"
import { resolveGoadPath, resolveLudusInstallPath } from "@/lib/core/runtime-paths"
import { stripLuxGoadArgsMeta } from "@/lib/lux/lux-goad-args-meta"
import { goadLogShowsFailure, goadLogShowsInterrupt } from "@/lib/goad/goad-task-outcome"
import { attachSshHostVerifier, explainSshHostKeyError } from "@/lib/ssh/ssh-host-key"
import { extractGoadInstanceIdFromOutput } from "@/lib/goad/goad-wizard-args"
import { extractUseInstanceIdFromReplParts, trySplitReplForExtensionProvision } from "@/lib/goad/goad-repl-split"
import {
  GOAD_INI_DISABLE_IMPERSONATION_B64,
  goadIniSeedCmd,
  LUDUS_WRAPPER_B64,
} from "@/lib/goad/goad-ssh-scripts"
import {
  buildConnectConfig,
  sshExec,
  SSH_NO_EXIT_STATUS,
  SSH_READ_TIMEOUT_MS,
  type SSHCreds,
} from "@/lib/goad/goad-ssh-transport"
import {
  buildGoadEnvFileStep,
  GOAD_ENV_FILE_PATTERN,
  sourceGoadEnvFile,
  wrapImpersonatedGoadCommand,
} from "@/lib/goad/goad-ssh-workspace"

export { LUDUS_WRAPPER_SH } from "@/lib/goad/goad-ssh-scripts"
export {
  isGoadConfigured,
  sshExec,
  sshExecAccount,
  sshExecAccountOrUser,
  type SSHCreds,
  type SshExecOptions,
  type SshExecResult,
} from "@/lib/goad/goad-ssh-transport"
export * from "@/lib/goad/goad-ssh-workspace"
export * from "@/lib/goad/goad-ssh-catalog"

/** Bound for the submodule checkout, which clones over the network. */
const SUBMODULE_PREP_TIMEOUT_MS = 10 * 60_000
/** Exit code of a stopped run, as a shell reports Ctrl+C. */
const ABORTED_EXIT_CODE = 130

/**
 * Stream a goad command over SSH, yielding lines as they appear.
 * @param apiKey  - the user's Ludus API key (injected as LUDUS_API_KEY env var)
 * @param creds   - the user's SSH credentials from the session (run goad as them)
 */
export async function streamGoadCommand(
  goadArgs: string,
  apiKey: string | null | undefined,
  onData: (line: string) => void,
  onClose: (code: number) => void,
  onError: (err: Error) => void,
  creds?: SSHCreds,
  /** When set, a LUX admin runs as this user. Root uses `sudo -H -u`. Any other
   *  host account uses lux-host `run-as-user`. The SSH connection uses the host
   *  account (creds is ignored). */
  impersonateAs?: { username: string; apiKey: string },
  /** Ludus session username for ~/.ansible ownership repair when SSH is root-only. */
  ludusLinuxUser?: string,
  /** Dedicated Ludus rangeID for this GOAD instance. When set, LUDUS_RANGE_ID
   *  is injected into the GOAD environment so Ludus operations target only
   *  this range — leaving other ranges completely untouched. */
  rangeId?: string,
  /** When non-empty, Ludus wrapper appends `--tags` to every `ludus range deploy`
   *  in this session (comma-joined allowlist from {@link filterLudusDeployTags}). */
  ludusDeployTags?: string[],
  /** When set, Ludus wrapper replaces workspace config.yml before `range config set`. */
  workspaceConfigYaml?: string,
  /** When non-empty, Ludus wrapper appends `--only-roles` to every `ludus range deploy`
   *  in this session (comma-joined list). */
  ludusOnlyRoles?: string[],
  /** Required when `impersonateAs` is set. A non-admin never switches users. */
  callerIsAdmin = false,
): Promise<() => void> {
  // Keep full args (incl. --lux-install-extension=…) on the task row for history
  // titles; never pass LUX meta flags into goad.sh.
  goadArgs = stripLuxGoadArgsMeta(goadArgs)
  if (impersonateAs && !callerIsAdmin) {
    onError(new Error("Admin session required to run GOAD as another Linux user."))
    return () => {}
  }
  const conn = new SSHClient();
  // Impersonation: use the target user's API key; connect as root (creds ignored).
  const effectiveCreds = impersonateAs ? undefined : creds;
  const ludusApiKey = impersonateAs?.apiKey || apiKey || process.env.LUDUS_API_KEY || "";
  const goadPath = resolveGoadPath();
  const ansibleLinuxUser = resolveGoadLinuxUser({
    impersonateAs,
    creds: effectiveCreds,
    sessionUsername: ludusLinuxUser,
  })

  if (ludusApiKey.trim()) {
    try {
      const { ensureLudusPlatformAnsibleRequirements } = await import(
        "@/lib/ludus/ludus-platform-ansible-requirements"
      )
      const platformResult = await ensureLudusPlatformAnsibleRequirements(
        ludusApiKey,
        effectiveCreds,
        onData,
        undefined,
        ansibleLinuxUser ?? undefined,
      )
      if (!platformResult.ok) {
        onError(new Error(platformResult.error ?? "Ludus platform Ansible dependency install failed"))
        return () => {}
      }

      const { ensureGoadAnsibleRequirements } = await import("@/lib/goad/goad-ansible-requirements")
      const depResult = await ensureGoadAnsibleRequirements(
        ludusApiKey,
        effectiveCreds,
        onData,
        goadPath,
        ansibleLinuxUser ?? undefined,
      )
      if (!depResult.ok) {
        onError(new Error(depResult.error ?? "GOAD Ansible dependency install failed"))
        return () => {}
      }
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)))
      return () => {}
    }
  }

  const linuxUser = ansibleLinuxUser
  if (linuxUser) {
    await ensureAnsibleHomeLayoutAsRoot(linuxUser, { verify: true })
  }

  // --repl "cmd1;cmd2" → pipe semicolon-separated commands to goad.py via stdin
  // PYTHONUNBUFFERED=1 prevents Python from block-buffering stdout when stdin is a pipe,
  // ensuring ansible output is flushed to the SSH stream line-by-line in real time.
  // LUDUS_RANGE_ID is passed as an env var so the ludus wrapper (see below) can
  // inject --range into every ludus CLI call made by GOAD subprocesses.
  //
  // LUDUS_API_KEY is only injected when we actually have a key.  Passing an
  // empty string causes the ludus CLI to reject it with "Malformed API Key"
  // instead of falling back to reading the key from ~/.config/ludus/config.yml
  // (which is set up correctly during `goad -t install`).
  const safeRangeId = rangeId ? rangeId.replace(/'/g, "") : ""
  const safeOnlyRoles = (ludusOnlyRoles ?? []).map((r) => r.trim()).filter(Boolean)
  const safeDeployTags = filterLudusDeployTags(
    ensureUserDefinedRolesTag(ludusDeployTags ?? [], safeOnlyRoles.length > 0 ? safeOnlyRoles : undefined) ?? [],
  )
  const deployTagsJoined = safeDeployTags.join(",")
  const onlyRolesJoined = safeOnlyRoles.join(",")

  let luxWizardConfigPath = ""
  const trimmedWizardYaml = workspaceConfigYaml?.trim()
  if (trimmedWizardYaml) {
    const wizardId = randomUUID()
    luxWizardConfigPath = `/tmp/lux-wizard-config-${wizardId}.yml`
    try {
      await sshExec(["wizard-reap"], undefined, { timeoutMs: SSH_READ_TIMEOUT_MS })
      await sshExec(["wizard-yaml", wizardId], undefined, {
        stdin: trimmedWizardYaml,
        timeoutMs: SSH_READ_TIMEOUT_MS,
      })
    } catch {
      luxWizardConfigPath = ""
    }
  }

  // GOAD provision does not get the PROXMOX_* vars Ludus injects for range
  // deploy. Load those creds from the Ludus host when host SSH works.
  let proxmoxEnvExports: string[] = []
  try {
    const { readLudusProxmoxDeployEnv, proxmoxDeployEnvExports } = await import(
      "@/lib/ludus/ludus-proxmox-deploy-env"
    )
    const pve = await readLudusProxmoxDeployEnv()
    if (pve) {
      proxmoxEnvExports = proxmoxDeployEnvExports(pve)
      onData(
        "[+] Injecting Proxmox API env for GOAD ansible (PROXMOX_URL / TOKEN)…\n",
      )
    }
  } catch {
    // non-fatal — roles that need Proxmox will fail with a clear message
  }

  const pyEnvParts = [
    "PYTHONUNBUFFERED=1",
    "LUDUS_VERSION=2",
    ...(ludusApiKey ? [`LUDUS_API_KEY='${ludusApiKey.replace(/'/g, "'\\''")}'`] : []),
    ...(safeRangeId ? [`LUDUS_RANGE_ID='${safeRangeId}'`] : []),
    ...(deployTagsJoined
      ? [`GOAD_LUDUS_DEPLOY_TAGS='${deployTagsJoined.replace(/'/g, "'\\''")}'`]
      : []),
    ...(onlyRolesJoined
      ? [`GOAD_LUDUS_ONLY_ROLES='${onlyRolesJoined.replace(/'/g, "'\\''")}'`]
      : []),
    ...(getSettings().ludusAnsibleVerbose ? ["GOAD_LUDUS_VERBOSE_ANSIBLE=1"] : []),
    ...(luxWizardConfigPath
      ? [`LUX_WIZARD_CONFIG_YML='${luxWizardConfigPath.replace(/'/g, "")}'`]
      : []),
    ...proxmoxEnvExports,
  ]

  // ── Pre-flight: ensure workspace is writable (as root, separate SSH) ────────
  //
  // The GOAD workspace directory is typically owned by root after installation.
  // Non-root SSH users cannot create instance sub-directories in it, which
  // causes goad.py to crash with "Instance dir creation error".
  //
  // We open a separate SSH connection as PROXMOX_SSH_USER and create+chmod the
  // directory before the user's command starts. Root runs it directly; any other
  // account runs it with passwordless sudo.
  //
  // The await adds ~1-2 s of setup latency, which is negligible for a GOAD deployment.
  // GOAD deployment.  Failure is silenced here; the preamble below still checks
  // writability and prints a clear actionable error if it isn't writable.
  const GOAD_WORKSPACE = `${goadPath}/workspace`;
  try {
    await sshExec(["mkdir-goad-workspace", goadPath], undefined, { timeoutMs: SSH_READ_TIMEOUT_MS });
  } catch {
    // Root SSH may not be configured; writability check in preamble below handles it
  }

  // Checkout extension submodules as root, then give the GOAD user the
  // submodule gitdir and worktrees. Otherwise provision_extension's
  // `git submodule update` cannot lock .git/modules/.../config (Permission
  // denied) and LUX records that failure as a user abort.
  const prepareGoadSubmodules = async (): Promise<void> => {
    if (
      !ansibleLinuxUser ||
      ansibleLinuxUser === "root" ||
      !/^[a-z_][a-z0-9_-]{0,31}$/.test(ansibleLinuxUser)
    ) {
      return
    }
    try {
      await import("@/lib/lux/lux-host-sync").then((m) => m.ensureLuxHostCurrent())
      const prep = await sshExec(["prepare-goad-submodule", goadPath, ansibleLinuxUser], undefined, {
        timeoutMs: SUBMODULE_PREP_TIMEOUT_MS,
      })
      if (prep.code !== 0) {
        const detail = (prep.stderr || prep.stdout || "").trim()
        onData(`[!] LUX: could not prepare GOAD submodules (${detail || "exit " + prep.code})\n`)
      }
    } catch {
      // Privileged SSH missing; GOAD will report a missing role if it cannot update.
    }
  }
  await prepareGoadSubmodules()

  // range-deploy-host-patches imports sshExec from this module, so the import
  // stays inside the function. `provide` / `install` call `ludus range deploy`
  // on the host; the playbook edit has to be on disk before that session starts.
  // Other GOAD commands do not run that play.
  if (/(?:^|[;\s"])(provide|install|install_extension)\b/.test(goadArgs)) {
    const { ensureRangeDeployHostPatches } = await import("@/lib/range/range-deploy-host-patches")
    const patches = await ensureRangeDeployHostPatches(undefined, {
      configText: trimmedWizardYaml || null,
    })
    if (!patches.ok) {
      onData(`[~] LUX: ${patches.error} Deploy is continuing.\n`)
    } else if (patches.warning) {
      onData(`[~] LUX: ${patches.warning}\n`)
    }
    if (patches.ok && patches.changed) {
      onData("[+] LUX: deploy playbooks were updated for this Ludus host\n")
    }
  }

  // ── ludus CLI wrapper ────────────────────────────────────────────────────────
  //
  // The Ludus CLI's --range flag is NOT readable from any environment variable
  // (confirmed from ludus-client/cmd/root.go: viper.BindPFlag is never called for
  // the "range" flag).  Without the wrapper, every `ludus range rm / deploy /
  // status` call inside GOAD targets the user's DEFAULT Ludus range regardless of
  // what LUDUS_RANGE_ID is set to — causing destructive cross-range contamination.
  //
  // Solution: when a rangeId is known, create a tiny sh wrapper script at a
  // temporary path and prepend that path to $PATH.  GOAD's Python code does
  // `env = os.environ.copy()` before every subprocess.run(), so the modified PATH
  // (and LUDUS_RANGE_ID) propagate into every `ludus` call inside GOAD.
  //
  // The wrapper does two things:
  //
  // 1. **Range scoping** — rewrites `ludus …` to `ludus --range $LUDUS_RANGE_ID …`
  //    unless --range/-r was already supplied.
  //
  // 2. **Firewall + ludus_extensions preservation** — when GOAD calls
  //    `ludus range config set -f <file>`, which is the first Ludus command of
  //    provide and the config `range deploy` then applies:
  //    - Wizard review YAML is copied over the file. That YAML already has the
  //      existing range rules plus extension rules, so the network sidecar is
  //      not applied on top of it.
  //    - Otherwise `.lux-network-snapshot.json` (written by sync-network before
  //      the session) keeps the range's rules in their storage order and places
  //      rules that exist only on the rendered file so they evaluate after
  //      those rules. `.lux-extensions-snapshot.json` is still written through.
  //
  // The wrapper is base64-encoded and decoded on the remote to avoid shell
  // quoting nightmares (nested single/double quotes, Python inside sh, etc.).
  const ludusWrapSetup = safeRangeId
    ? `_LUDUS_REAL=$(command -v ludus 2>/dev/null || true);` +
      ` if [ -n "$_LUDUS_REAL" ]; then` +
      ` _LUDUS_WRAP=$(mktemp -d 2>/dev/null || true);` +
      ` if [ -n "$_LUDUS_WRAP" ]; then` +
      // Runs on success, failure, and Ctrl+C, so no run leaves its directory in /tmp.
      ` trap 'rm -rf -- "$_LUDUS_WRAP"' EXIT;` +
      ` echo '${LUDUS_WRAPPER_B64}' | base64 -d | sed "s#REAL_LUDUS_PATH#$_LUDUS_REAL#" > "$_LUDUS_WRAP/ludus" 2>/dev/null &&` +
      ` chmod +x "$_LUDUS_WRAP/ludus" 2>/dev/null &&` +
      ` export PATH="$_LUDUS_WRAP:$PATH";` +
      ` fi; fi`
    : "";

  // Dedicated-range deploys: force [ludus] use_impersonation=no (see GOAD_LUDUS_* comment above).
  const goadIniPatchCmd = safeRangeId
    ? `echo '${GOAD_INI_DISABLE_IMPERSONATION_B64}' | base64 -d | python3`
    : ""
  // Run again after goad.sh — catches configs written without seed or with use_impersonation=yes.
  const goadIniPatchPostfix = goadIniPatchCmd ? `; ${goadIniPatchCmd}` : ""

  // ── Per-command preamble (runs in the user's SSH context) ────────────────────
  //
  // 1. Idempotent bashrc check — ensures LUDUS_VERSION=2 is set for interactive
  //    and UI-triggered commands alike.
  // 2. Writability gate — emits a clear, actionable message if root SSH above
  //    didn't succeed (e.g. root creds not configured).
  // 3. Ludus Ansible env — collections/roles live under Ludus user tree (installed
  //    via Ludus API before SSH — see ensureGoadAnsibleRequirements).
  // 4. venv activation — activates $HOME/.goad/.venv for PATH (python3, ansible-playbook).
  // 5. First-run ~/.goad/goad.ini — if missing, seed full GOAD-compatible template
  //    with use_impersonation=no before goad.py starts (GOAD skips create_config_file
  //    when the file exists and does not overwrite it).
  // 6. When LUX passes a dedicated rangeId — patch existing goad.ini to enforce
  //    use_impersonation=no; runs again after goad.sh for edge cases.
  // 7. ludus wrapper — prepends a range-scoping shim to $PATH (only when
  //    a dedicated rangeId is known for this operation).
  const ensureGoadVenv = buildEnsureGoadVenvShell(
    goadPath,
    resolveLudusInstallPath(),
    ansibleLinuxUser ?? undefined,
    { speedups: getSettings().ludusAnsibleSpeedups },
  )
  const pythonEnvSetup =
    `if [ ! -f "$HOME/.goad/.venv/bin/activate" ]; then echo "[-] GOAD venv missing ($HOME/.goad/.venv/bin/activate)."; exit 1; fi; . "$HOME/.goad/.venv/bin/activate"`

  const goadGitSafeDir = buildGoadGitSafeDirectoryShell(goadPath)
  const safeGoadPath = goadPath.replace(/'/g, "'\\''")

  const setupPreamble = [
    `grep -qxF 'export LUDUS_VERSION=2' ~/.bashrc 2>/dev/null || echo 'export LUDUS_VERSION=2' >> ~/.bashrc 2>/dev/null || true`,
    `if [ ! -d '${GOAD_WORKSPACE}' ] || [ ! -w '${GOAD_WORKSPACE}' ]; then echo "[-] GOAD workspace '${GOAD_WORKSPACE}' is not writable by $(whoami). Set PROXMOX_SSH_PASSWORD or mount a private key for PROXMOX_SSH_USER (./ssh) for workspace setup."; exit 1; fi`,
    ...(goadGitSafeDir ? [goadGitSafeDir] : []),
    ensureGoadVenv,
    buildAnsibleCpPreamble(),
    pythonEnvSetup,
    goadIniSeedCmd,
    ...(goadIniPatchCmd ? [goadIniPatchCmd] : []),
    ...(ludusWrapSetup ? [ludusWrapSetup] : []),
  ].join("; ");

  // ── pyEnv as an exported env file ────────────────────────────────────────────
  //
  // The pyEnv vars are needed by goad.sh, python3 goad.py, and all subprocesses
  // (including the ludus CLI called by GOAD's provide command). They are
  // exported before the pipeline, because `VAR=value printf ... | bash goad.sh`
  // would set them only for printf.
  //
  // LUDUS_API_KEY and the Proxmox token must not appear in the pty command:
  // that string is the remote shell's argv, readable with ps for the whole
  // deploy. A non-pty exec first writes them to a 0600 file from stdin, and
  // the pty command sources and removes that file.
  let envFileStep: { command: string; stdin: string }
  try {
    envFileStep = buildGoadEnvFileStep({
      exportLines: pyEnvParts.map((kv) => `export ${kv}`),
      impersonateAs: impersonateAs?.username,
      hostUser: effectivePrivilegedSshUser(getSettings().proxmoxSshUser),
    })
  } catch (err) {
    onError(err instanceof Error ? err : new Error(String(err)))
    return () => {}
  }

  // Preserve goad.sh exit status — cleanup/`|| true` must not wipe failures (EXIT 0 bug).
  const wizardCleanupCmd = luxWizardConfigPath
    ? `rm -f '${luxWizardConfigPath.replace(/'/g, "")}' 2>/dev/null || true`
    : ""
  const afterGoad = (goadCmd: string, opts?: { cleanup?: boolean }) => {
    const parts = [goadCmd, "_LUX_GOAD_EC=$?"]
    if (goadIniPatchCmd) parts.push(goadIniPatchCmd)
    if (opts?.cleanup !== false && wizardCleanupCmd) parts.push(wizardCleanupCmd)
    parts.push("exit $_LUX_GOAD_EC")
    return parts.join("; ")
  }

  const wrapInnerForSudo = (inner: string) =>
    impersonateAs
      ? wrapImpersonatedGoadCommand(
          inner,
          impersonateAs.username,
          effectivePrivilegedSshUser(getSettings().proxmoxSshUser),
        )
      : inner

  // Build the inner goad command.
  //
  // Both paths go through goad.sh rather than invoking python3 goad.py directly.
  // This is critical: goad.sh creates $HOME/.goad/.venv on first run and activates
  // it on every run (source $venv/bin/activate).  The venv contains the correct
  // versions of ansible-playbook and all Python deps.  If we bypass goad.sh and
  // call python3 directly, the system ansible at /usr/local/bin/ansible-playbook
  // (which may have a broken/incompatible installation) is used instead.
  //
  // For REPL mode we pipe the GOAD REPL commands to goad.sh via stdin.  bash
  // propagates stdin to child processes, so goad.sh → python3 goad.py all see
  // the piped input.  goad.py reads from stdin when no args are given, entering
  // interactive REPL mode where our commands are executed.
  //
  // When the REPL runs `provision_lab`/`provide` followed by `provision_extension`
  // lines, split into two piped goad.sh invocations on one SSH connection.
  // Phase 2 runs only when phase 1 exits 0 (gates Install Extension Ansible on
  // successful provide without a second LUX task).
  let replSplitTail: { extensionLines: string[]; allParts: string[] } | null = null
  let buildInnerCommand: (envFile: string) => string
  if (goadArgs.startsWith("--repl ")) {
    const rawCmds = goadArgs.slice(7).replace(/^"|"$/g, "")
    const split = trySplitReplForExtensionProvision(rawCmds)
    if (split) {
      const esc1 = [...split.phase1Parts, "exit"].join("\n").replace(/'/g, "'\\''")
      buildInnerCommand = (envFile) => [
        setupPreamble,
        sourceGoadEnvFile(envFile),
        `cd '${safeGoadPath}'`,
        afterGoad(`printf '${esc1}\n' | bash '${safeGoadPath}/goad.sh'`, { cleanup: false }),
      ].join("; ")
      replSplitTail = { extensionLines: split.extensionLines, allParts: split.allParts }
    } else {
      const stdinCmds = rawCmds.split(";").join("\n")
      const escaped = stdinCmds.replace(/'/g, "'\\''")
      buildInnerCommand = (envFile) => [
        setupPreamble,
        sourceGoadEnvFile(envFile),
        `cd '${safeGoadPath}'`,
        afterGoad(`printf '${escaped}\nexit\n' | bash '${safeGoadPath}/goad.sh'`),
      ].join("; ")
    }
  } else {
    buildInnerCommand = (envFile) => [
      setupPreamble,
      sourceGoadEnvFile(envFile),
      `cd '${safeGoadPath}'`,
      afterGoad(`bash '${safeGoadPath}/goad.sh' ${goadArgs}`),
    ].join("; ")
  }

  // Captured once the exec channel is open; used to send Ctrl+C on abort.
  let channelStream: ClientChannel | null = null

  // Set by the returned cleanup. Every step that starts another remote command
  // checks it, so a Stop between the two phases cannot start the second one.
  let aborted = false
  let settled = false
  const finishClose = (code: number) => {
    if (settled) return
    settled = true
    conn.end()
    onClose(code)
  }
  const finishError = (err: Error) => {
    if (settled) return
    settled = true
    conn.end()
    onError(err)
  }

  conn.on("ready", () => {
    const ptyOpts = { term: "xterm-256color" as const, rows: 50, cols: 220, width: 0, height: 0 }

    const runPtySession = (
      cmdStr: string,
      opts: { captureStrippedLines?: string[] },
      onSessionEnd: (exitCode: number) => void,
    ) => {
      if (aborted) {
        finishClose(ABORTED_EXIT_CODE)
        return
      }
      conn.exec(cmdStr, { pty: ptyOpts }, (err, stream) => {
        if (err) {
          finishError(err)
          return
        }
        channelStream = stream
        // Stop can land while the channel is opening, before cleanup could see it.
        if (aborted) stream.write("\x03\x03")

        let lineBuffer = ""

        function flushBuffer(raw: string) {
          const trimmed = raw.trim()
          if (/\([yY]\/[nN]\)[:\s]*$/.test(trimmed) || /\bDo you want to continue\?\s*$/i.test(trimmed)) {
            try {
              stream.write("y\n")
            } catch {
              /* ignore */
            }
          }
          const text = stripAnsi(lineBuffer + raw)
          const parts = text.split(/\r?\n/)
          lineBuffer = parts.pop() ?? ""
          for (const line of parts) {
            opts.captureStrippedLines?.push(line)
            onData(line)
          }
        }

        stream.on("close", (code: number | null | undefined) => {
          channelStream = null
          if (lineBuffer.trim()) {
            opts.captureStrippedLines?.push(stripAnsi(lineBuffer))
            onData(lineBuffer)
          }
          lineBuffer = ""
          onSessionEnd(code ?? SSH_NO_EXIT_STATUS)
        })

        stream.on("data", (data: Buffer) => {
          flushBuffer(data.toString())
        })

        stream.stderr.on("data", (data: Buffer) => {
          flushBuffer(data.toString())
        })
      })
    }

    const writeEnvFile = (onReady: (envFile: string) => void) => {
      if (aborted || settled) {
        finishClose(ABORTED_EXIT_CODE)
        return
      }
      conn.exec(envFileStep.command, (err, stream) => {
        if (err) {
          finishError(err)
          return
        }
        let out = ""
        let errOut = ""
        stream.on("data", (data: Buffer) => { out += data.toString() })
        stream.stderr.on("data", (data: Buffer) => { errOut += data.toString() })
        stream.on("close", (code: number | null | undefined) => {
          const envFile = out.trim().split("\n").pop()?.trim() ?? ""
          if (code !== 0 || !GOAD_ENV_FILE_PATTERN.test(envFile)) {
            if (aborted) finishClose(ABORTED_EXIT_CODE)
            else finishError(new Error(`Could not prepare the GOAD environment on the Ludus host: ${errOut.trim() || `exit ${code}`}`))
            return
          }
          if (aborted) {
            // Nothing will source this file now, and it holds the API key.
            try {
              conn.exec(wrapInnerForSudo(`rm -f '${envFile}'`), (rmErr, rmStream) => {
                if (rmErr) {
                  finishClose(ABORTED_EXIT_CODE)
                  return
                }
                rmStream.on("close", () => finishClose(ABORTED_EXIT_CODE))
                rmStream.resume()
              })
            } catch {
              // The connection is already gone.
              finishClose(ABORTED_EXIT_CODE)
            }
            return
          }
          onReady(envFile)
        })
        stream.end(envFileStep.stdin)
      })
    }

    if (replSplitTail) {
      const captured: string[] = []
      writeEnvFile((envFile) => runPtySession(wrapInnerForSudo(buildInnerCommand(envFile)), { captureStrippedLines: captured }, (code1) => {
        const phase1Text = captured.join("\n")
        // A PTY close often reports exit 0 after Ctrl+C. Do not start the
        // extension phase on a killed or failed provide.
        if (aborted) {
          finishClose(code1 > 0 ? code1 : ABORTED_EXIT_CODE)
          return
        }
        if (code1 !== 0 || goadLogShowsInterrupt(phase1Text) || goadLogShowsFailure(phase1Text)) {
          finishClose(code1 > 0 ? code1 : 1)
          return
        }
        const id =
          extractUseInstanceIdFromReplParts(replSplitTail.allParts) ??
          extractGoadInstanceIdFromOutput(captured.join("\n"))
        if (!id) {
          onData(
            "[ERROR] LUX: could not resolve GOAD instance id after provide/provision_lab; extension phase skipped.",
          )
          finishClose(1)
          return
        }
        const esc2 = ["unload", "use " + id, ...replSplitTail.extensionLines, "exit"]
          .join("\n")
          .replace(/'/g, "'\\''")
        const captured2: string[] = []
        // Re-ensure submodule ownership right before Phase 2 in case another
        // user ran GOAD during a long Phase 1 lab deploy.
        void prepareGoadSubmodules().then(() => {
          writeEnvFile((envFile2) => {
            const inner2 = [
              setupPreamble,
              sourceGoadEnvFile(envFile2),
              `cd '${safeGoadPath}'`,
              afterGoad(`printf '${esc2}\n' | bash '${safeGoadPath}/goad.sh'`),
            ].join("; ")
            runPtySession(wrapInnerForSudo(inner2), { captureStrippedLines: captured2 }, (code2) => {
              const failed = goadLogShowsFailure(captured2.join("\n"))
              finishClose(failed && code2 === 0 ? 1 : code2)
            })
          })
        }).catch((err: unknown) => finishError(err instanceof Error ? err : new Error(String(err))))
      }))
    } else {
      writeEnvFile((envFile) => runPtySession(wrapInnerForSudo(buildInnerCommand(envFile)), {}, (code) => finishClose(code)))
    }
  })

  const connectConfig = buildConnectConfig(effectiveCreds)
  conn.on("error", (err) => {
    finishError(new Error(`SSH connection error: ${explainSshHostKeyError(err.message, connectConfig.host, connectConfig.port)}`));
  });
  // A connection that closes with no command running (Stop between phases, or a
  // dropped link) would otherwise leave the task without an end.
  conn.on("close", () => finishClose(aborted ? ABORTED_EXIT_CODE : SSH_NO_EXIT_STATUS));

  // When impersonating, connect as root (effectiveCreds = undefined → root fallback).
  conn.connect(attachSshHostVerifier(connectConfig));

  // ansible-playbook explicitly ignores SIGHUP (which is what conn.end() triggers via
  // the SSH daemon). We must send Ctrl+C (\x03) to the PTY instead — this delivers
  // SIGINT to the entire foreground process group and ansible handles it correctly.
  return (): void => {
    aborted = true
    if (channelStream) {
      try { channelStream.write("\x03\x03"); } catch {}
    }
    // Give ansible ~600 ms to react to SIGINT before tearing down the connection.
    setTimeout(() => { try { conn.end(); } catch {} }, 600);
  };
}
