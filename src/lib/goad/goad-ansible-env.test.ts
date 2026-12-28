import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { assertBashScript } from "@/test-support/assert-bash"
import {
  buildEnsureGoadVenvShell,
  buildGoadGitSafeDirectoryShell,
  buildLudusAnsibleEnvShell,
  buildVerifyGoadCollectionsShell,
} from "@/lib/goad/goad-ansible-env"
import { goadPathFromEnv, ludusInstallPathFromEnv } from "@/lib/settings/install-path-env"

describe("buildLudusAnsibleEnvShell", () => {
  it("exports Ludus per-user Ansible paths for GOAD playbook lookup", () => {
    const ludusRoot = ludusInstallPathFromEnv()
    const sh = buildLudusAnsibleEnvShell(ludusRoot)
    expect(sh).toContain(`_LUX_LUDUS_ROOT='${ludusRoot}'`)
    expect(sh).toContain('export ANSIBLE_HOME="$_LUX_LUDUS_ROOT/users/$_LUX_ANSIBLE_USER/.ansible"')
    expect(sh).toContain('export ANSIBLE_COLLECTIONS_PATH="$_LUX_LUDUS_COLLECTIONS:')
    expect(sh).toContain("/users/$_LUX_ANSIBLE_USER/.ansible/collections")
    expect(sh).toContain('export ANSIBLE_SSH_CONTROL_PATH_DIR="$HOME/.goad/ansible-cp"')
    expect(sh).toContain('export ANSIBLE_LOCAL_TEMP="$HOME/.goad/ansible-local"')
    expect(sh).toContain('"$HOME/.goad/ansible-remote"')
    expect(sh).toContain("termios.TIOCGWINSZ")
    expect(sh).toContain('struct.pack("HHHH", 24, 80, 0, 0)')
    expect(sh).toContain('"$HOME/.goad/py"')
    expect(sh).not.toContain(".ansible/cp")
    expect(sh).not.toContain(".goad/ansible_collections")
  })

  it("prepends GOAD shared ansible/roles when goadPath is set", () => {
    const goadRoot = goadPathFromEnv()
    const sh = buildLudusAnsibleEnvShell(ludusInstallPathFromEnv(), goadRoot)
    expect(sh).toContain(`_LUX_GOAD_ROOT='${goadRoot}'`)
    expect(sh).toContain(
      'export ANSIBLE_ROLES_PATH="$_LUX_GOAD_ROOT/ansible/roles:$_LUX_LUDUS_ROOT/users/$_LUX_ANSIBLE_USER/.ansible/roles:',
    )
  })

  it("exports pipelining and forks only when speedups is on", () => {
    const root = ludusInstallPathFromEnv()
    const off = buildLudusAnsibleEnvShell(root)
    expect(off).not.toContain("ANSIBLE_PIPELINING")
    expect(off).not.toContain("ANSIBLE_FORKS")
    const on = buildLudusAnsibleEnvShell(root, undefined, undefined, { speedups: true })
    expect(on).toContain("export ANSIBLE_PIPELINING=True")
    expect(on).toContain("export ANSIBLE_FORKS=20")
  })
})

describe("buildVerifyGoadCollectionsShell", () => {
  it("checks canary plugin files under Ludus collections path", () => {
    const sh = buildVerifyGoadCollectionsShell(ludusInstallPathFromEnv(), ["ansible.windows"], "labuser")
    expect(sh).toContain("_LUX_ANSIBLE_USER='labuser'")
    expect(sh).toContain("ansible_collections/ansible/windows/plugins/modules/win_dns_client.ps1")
    expect(sh).toContain("FAIL:ansible.windows")
    expect(sh).toContain("LUX_ANSIBLE_VERIFY_DONE")
  })

  it("checks ansible.mysql's mysql_user module and MANIFEST.json for other collections", () => {
    const sh = buildVerifyGoadCollectionsShell(
      ludusInstallPathFromEnv(),
      ["ansible.mysql", "community.mysql", "community.crypto"],
      "labuser",
    )
    expect(sh).toContain("ansible_collections/ansible/mysql/plugins/modules/mysql_user.py")
    expect(sh).toContain("FAIL:ansible.mysql")
    expect(sh).toContain("ansible_collections/community/mysql/MANIFEST.json")
    expect(sh).toContain("FAIL:community.mysql")
    expect(sh).toContain("ansible_collections/community/crypto/MANIFEST.json")
  })
})

describe("buildEnsureGoadVenvShell", () => {
  it("bootstraps venv and pip only — no ansible-galaxy over SSH", () => {
    const goadRoot = goadPathFromEnv()
    const sh = buildEnsureGoadVenvShell(goadRoot, ludusInstallPathFromEnv())
    expect(sh).toContain(`_LUX_GOAD_ROOT='${goadRoot}'`)
    expect(sh).toContain('$_LUX_GOAD_ROOT/ansible/roles:')
    expect(sh).toContain('"$HOME/.goad/.venv"')
    expect(sh).toContain('$_LUX_VENV/bin/pip')
    expect(sh).not.toContain("ansible-galaxy")
    expect(sh).not.toContain("collection install")
  })

  it("uses venv python for pip requirements file selection", () => {
    const sh = buildEnsureGoadVenvShell(goadPathFromEnv(), ludusInstallPathFromEnv())
    expect(sh).toContain('$_LUX_PY" -c')
    expect(sh).toContain("requirements_311.yml")
  })

  it("is a script bash accepts", () => {
    const sh = buildEnsureGoadVenvShell(goadPathFromEnv(), ludusInstallPathFromEnv())
    assertBashScript(sh)
    assertBashScript(buildLudusAnsibleEnvShell(ludusInstallPathFromEnv(), goadPathFromEnv(), "labuser"))
  })

  it("recreates broken venv and pip-installs when rich missing", () => {
    const sh = buildEnsureGoadVenvShell(goadPathFromEnv(), ludusInstallPathFromEnv())
    expect(sh).toContain('rm -rf "$_LUX_VENV"')
    expect(sh).toContain("import rich")
    expect(sh).toContain("Failed to create GOAD venv")
    expect(sh).toContain("exit 1")
  })
})

describe("buildGoadGitSafeDirectoryShell", () => {
  it("returns empty string for empty, relative, root, or wildcard paths", () => {
    expect(buildGoadGitSafeDirectoryShell("")).toBe("")
    expect(buildGoadGitSafeDirectoryShell("   ")).toBe("")
    expect(buildGoadGitSafeDirectoryShell("/")).toBe("")
    expect(buildGoadGitSafeDirectoryShell("///")).toBe("")
    expect(buildGoadGitSafeDirectoryShell("*")).toBe("")
    expect(buildGoadGitSafeDirectoryShell("opt/goad-mod")).toBe("")
  })

  it("is valid syntax in both bash and POSIX /bin/sh and never uses wildcard safe.directory", () => {
    const snippet = buildGoadGitSafeDirectoryShell("/opt/goad-mod/")
    expect(snippet).toContain("safe.directory")
    expect(snippet).toContain("_LUX_GOAD_GIT_DIR='/opt/goad-mod'")
    expect(snippet).not.toMatch(/safe\.directory=\*/)
    assertBashScript(snippet)
    if (process.platform !== "win32") {
      const shCheck = spawnSync("/bin/sh", ["-n"], { input: snippet, encoding: "utf8" })
      expect(shCheck.status, shCheck.stderr).toBe(0)
    }
  })

  it.skipIf(process.platform === "win32")(
    "exports safe.directory for canonical root, symlink, nested submodules, and .git/modules while preserving existing GIT_CONFIG_*",
    () => {
      const base = mkdtempSync(path.join(tmpdir(), "lux-goad-safedir-"))
      try {
        const realRoot = path.join(base, "goad-mod")
        const linkRoot = path.join(base, "goad-link")
        const sub1Rel = "extensions/securityonion/vendor/ludus-source-meow"
        const sub1Dir = path.join(realRoot, sub1Rel)
        const sub1Gitdir = path.join(realRoot, ".git", "modules", "meow roles")
        const sub2Rel = "vendor/nested role"
        const sub2Dir = path.join(sub1Dir, sub2Rel)
        const sub2Gitdir = path.join(sub1Gitdir, "modules", sub2Rel)

        mkdirSync(sub2Dir, { recursive: true })
        mkdirSync(sub2Gitdir, { recursive: true })
        symlinkSync(realRoot, linkRoot)

        writeFileSync(
          path.join(realRoot, ".gitmodules"),
          [
            '[submodule "meow roles"]',
            `\tpath = ${sub1Rel}`,
            "\turl = https://example.invalid/meow.git",
            '[submodule "escape"]',
            "\tpath = ../outside",
            '[submodule "abs"]',
            "\tpath = /etc",
          ].join("\n") + "\n",
        )
        writeFileSync(path.join(sub1Dir, ".git"), "gitdir: ../../../../.git/modules/meow roles\n")
        writeFileSync(
          path.join(sub1Dir, ".gitmodules"),
          [
            '[submodule "nested"]',
            `\tpath = ${sub2Rel}`,
            "\turl = https://example.invalid/nested.git",
          ].join("\n") + "\n",
        )
        writeFileSync(
          path.join(sub2Dir, ".git"),
          `gitdir: ../../../../../../.git/modules/meow roles/modules/${sub2Rel}\n`,
        )

        const snippet = buildGoadGitSafeDirectoryShell(`${linkRoot}/`)
        const canonicalRoot = realpathSync(realRoot)
        const expected = [
          canonicalRoot,
          linkRoot,
          path.join(canonicalRoot, sub1Rel),
          path.join(canonicalRoot, ".git", "modules", "meow roles"),
          path.join(canonicalRoot, sub1Rel, sub2Rel),
          path.join(canonicalRoot, ".git", "modules", "meow roles", "modules", sub2Rel),
        ]

        for (const shell of ["/bin/sh", "bash"]) {
          const res = spawnSync(
            shell,
            [
              "-c",
              `${snippet}; git config --get-all safe.directory; printf 'USER=%s\\n' "$(git config --get user.name)"`,
            ],
            {
              encoding: "utf8",
              // Not the repo: a git worktree mounted without its main checkout
              // has a dangling .git file, and git config then exits 128.
              cwd: base,
              env: {
                NODE_ENV: process.env.NODE_ENV,
                PATH: process.env.PATH ?? "/usr/bin:/bin",
                HOME: base,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_COUNT: "1",
                GIT_CONFIG_KEY_0: "user.name",
                GIT_CONFIG_VALUE_0: "preserved-user",
              },
            },
          )
          expect(res.status, `${shell} stderr=${res.stderr}`).toBe(0)
          const lines = res.stdout.trim().split(/\r?\n/)
          expect(lines).toContain("USER=preserved-user")
          const safeDirs = lines.filter((l) => !l.startsWith("USER="))
          for (const dir of expected) {
            expect(safeDirs, `${shell} missing ${dir}`).toContain(dir)
          }
          expect(safeDirs).not.toContain("*")
          expect(safeDirs).not.toContain("")
          expect(safeDirs).not.toContain("/etc")
          expect(safeDirs.some((d) => d.includes("outside"))).toBe(false)
          // Deduplicated: each path appears once.
          expect(new Set(safeDirs).size).toBe(safeDirs.length)
        }
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    },
  )
})
