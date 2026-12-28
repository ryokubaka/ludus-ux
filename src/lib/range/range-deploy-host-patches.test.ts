import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import yaml from "js-yaml"
import { describe, expect, it } from "vitest"
import {
  debian11PatchBlocksDeploy,
  deployNeedsDebian11Archive,
  luxHostMissingOperation,
  parseHostPlaybookPatch,
  rangeDeployRunsHostnameSetup,
  rangeDeployRunsWindowsTools,
} from "@/lib/range/range-deploy-host-patches"

const helper = path.join(process.cwd(), "scripts/lux-host/lux-host")

const playbook = `---
- name: earlier
  ansible.builtin.debug:
    msg: hi

## Linux ##
###########
  - name: Install dbus for systemd hostname changes
    ansible.builtin.apt:
      name: dbus
      state: present
  - name: Set the hostname
    ansible.builtin.hostname:
      name: lab
`

function bash(script: string, extraEnv: Record<string, string> = {}) {
  const prelude = `
    idbin=$(mktemp -d)
    printf '%s\\n' '#!/bin/sh' 'if [ "$1" = "-u" ]; then echo 0; exit 0; fi' 'echo 0' > "$idbin/id"
    chmod +x "$idbin/id"
    export PATH="$idbin:$PATH"
  `
  return spawnSync("bash", ["-c", prelude + script], {
    encoding: "utf8",
    env: {
      ...process.env,
      LUX_HOST_HELPER: helper.replaceAll("\\", "/"),
      ...extraEnv,
    },
  })
}

describe("ansible speedups helper", () => {
  it("loads against the current host-patch module", async () => {
    const mod = await import("@/lib/ludus/ludus-ansible-speedups")
    expect(typeof mod.applyLudusAnsibleSpeedups).toBe("function")
    expect(typeof mod.applyLudusWinAsyncTimeout).toBe("function")
  })
})

describe("parseHostPlaybookPatch", () => {
  it("accepts an updated playbook and a skip", () => {
    expect(parseHostPlaybookPatch("status=ok\nchanged=yes\n", "", 0)).toEqual({
      ok: true,
      changed: true,
      skipped: null,
    })
    expect(parseHostPlaybookPatch("status=skipped\nreason=missing\n", "", 0)).toEqual({
      ok: true,
      changed: false,
      skipped: "missing",
    })
  })

  it("treats a full deploy and assign-ip as hostname setup", () => {
    expect(rangeDeployRunsHostnameSetup(undefined)).toBe(true)
    expect(rangeDeployRunsHostnameSetup({})).toBe(true)
    expect(rangeDeployRunsHostnameSetup({ tags: "assign-ip,network" })).toBe(true)
    expect(rangeDeployRunsHostnameSetup({ tags: "network" })).toBe(false)
    expect(rangeDeployRunsHostnameSetup({ tags: "nexus" })).toBe(false)
    expect(rangeDeployRunsWindowsTools(undefined)).toBe(true)
    expect(rangeDeployRunsWindowsTools({ tags: "additional-tools" })).toBe(true)
    expect(rangeDeployRunsWindowsTools({ tags: "network" })).toBe(false)
  })

  it("uses stderr when lux-host refuses the edit", () => {
    const parsed = parseHostPlaybookPatch("", "lux-host: bad playbook path\n", 2)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error).toContain("bad playbook path")
  })

  it("treats Debian 13 configs as not needing the Bullseye archive", () => {
    expect(deployNeedsDebian11Archive(undefined)).toBe(false)
    expect(deployNeedsDebian11Archive("")).toBe(false)
    expect(deployNeedsDebian11Archive("debian-13-x64-server-template")).toBe(false)
    expect(deployNeedsDebian11Archive("vm_name: lab-router-debian13-x64")).toBe(false)
    expect(deployNeedsDebian11Archive("debian-11-x64-server-template")).toBe(true)
    expect(deployNeedsDebian11Archive("vm_name: lab-router-debian11-x64")).toBe(true)
    expect(deployNeedsDebian11Archive("bullseye-security")).toBe(true)
  })

  it("recognizes a helper that does not have the playbook operation", () => {
    expect(luxHostMissingOperation("lux-host: operation not allowed: patch-chocolatey-openssh")).toBe(true)
    expect(luxHostMissingOperation("waiting to retry")).toBe(false)
  })

  it("blocks a hostname deploy only when the config names Debian 11", () => {
    const failed = { ok: false as const, error: "waiting to retry" }
    expect(debian11PatchBlocksDeploy(failed, undefined, "debian-13-x64-server-template")).toBe(false)
    expect(debian11PatchBlocksDeploy(failed, undefined, null)).toBe(false)
    expect(debian11PatchBlocksDeploy(failed, { tags: "network" }, "debian-11-x64-server-template")).toBe(false)
    expect(debian11PatchBlocksDeploy(failed, undefined, "debian-11-x64-server-template")).toBe(true)
    expect(debian11PatchBlocksDeploy({ ok: true, changed: false, skipped: "task" }, undefined, "debian-11-x64-server-template")).toBe(false)
  })
})

describe("patch-adguard-host-dns", () => {
  it("replaces public AdGuard resolvers with the Ludus host and stays put on the second run", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      template="$dir/AdGuardHome.yaml.j2"
      cat > "$template" <<'EOF'
dns:
  port: 53
  upstream_dns:
  - https://1.1.1.1/dns-query
  upstream_dns_file: ""
  bootstrap_dns:
  - 1.1.1.1
  - 9.9.9.10
  - 149.112.112.10
  - 2620:fe::10
  - 2620:fe::fe:10
  all_servers: false
EOF
      export LUX_ADGUARD_TEMPLATE="$template"
      bash "$LUX_HOST_HELPER" patch-adguard-host-dns
      echo "---FILE---"
      cat "$template"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-adguard-host-dns
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    expect(file).not.toMatch(/1\.1\.1\.1|9\.9\.9\.10|2620:fe/)
    expect(file).toContain("upstream_dns:\n    - 192.0.2.254\n")
    expect(file).toContain("bootstrap_dns:\n    - 192.0.2.254\n")
    expect(file).toContain("upstream_dns_file:")
    expect(file).toContain("all_servers: false")
  })

  it("rejects arguments", () => {
    const result = bash('bash "$LUX_HOST_HELPER" patch-adguard-host-dns extra')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/lux-host:/)
  })
})

describe("patch-router-single-clone", () => {
  it("skips a second clone and keeps one router VMID", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      mkdir -p "$dir/tasks/proxmox" "$dir/tasks/router"
      cat > "$dir/tasks/proxmox/deploy-vm.yml" <<'EOF'
- name: Create a VM from a template
  community.general.proxmox_kvm:
    name: "{{ vm_name }}"
    timeout: 500
  register: clone_vm
- name: Pause for 5 seconds to allow the vmid to populate
  ansible.builtin.pause:
    seconds: 5
EOF
      cat > "$dir/tasks/router/add-vlan-to-router.yml" <<'EOF'
- name: Get the VM id of the router via Proxmox API
  ansible.builtin.shell: |
    curl -s example | jq -r '.[] | .[] | select(.name=="{{ router.vm_name | default(default_router_vm_name) }}").vmid'
- name: Get the node name of the router via Proxmox API
  ansible.builtin.shell: |
    curl -s example | jq -r '.[] | .[] | select(.name=="{{ router.vm_name | default(default_router_vm_name) }}").node'
EOF
      export LUX_ROUTER_CLONE_ROOT="$dir"
      bash "$LUX_HOST_HELPER" patch-router-single-clone
      echo "---DEPLOY---"
      cat "$dir/tasks/proxmox/deploy-vm.yml"
      echo "---VLAN---"
      cat "$dir/tasks/router/add-vlan-to-router.yml"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-router-single-clone
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const deploy = result.stdout.split("---DEPLOY---")[1]?.split("---VLAN---")[0] ?? ""
    const vlan = result.stdout.split("---VLAN---")[1]?.split("---AGAIN---")[0] ?? ""
    expect(deploy.indexOf("LUX find an existing VM with this name")).toBeGreaterThan(-1)
    expect(deploy.indexOf("LUX find an existing VM with this name")).toBeLessThan(
      deploy.indexOf("Create a VM from a template"),
    )
    expect(deploy).toContain('when: lux_existing_vmid.stdout | default("") | trim | length == 0')
    expect(deploy).toContain("LUX keep the existing VM instead of cloning another")
    expect(deploy).toMatch(/^- name: LUX keep the existing VM instead of cloning another$/m)
    expect(deploy).toContain('select(.name=="{{ vm_name }}")')
    expect(vlan).toContain("| .vmid] | first // empty")
    expect(vlan).toContain("| .node] | first // empty")
    expect(vlan).not.toContain('}}").vmid')
  })
})

describe("patch-adws-wait", () => {
  const dcPlaybook = `---
- name: Reboot After Domain Creation
  ansible.windows.win_reboot:
    reboot_timeout: 600
- name: Configure default OUs
  microsoft.ad.ou:
    name: "{{ item }}"
    state: present
- name: Configure DNS forwarding
  ansible.windows.win_powershell:
    script: echo
`

  it("rejects arguments", () => {
    const result = bash('bash "$LUX_HOST_HELPER" patch-adws-wait extra')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/lux-host:/)
  })

  it("inserts an ADWS wait ahead of default OU creation and leaves it unchanged on the second run", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-dc.yml"
      cat > "$play" <<'EOF'
${dcPlaybook}
EOF
      export LUX_ADWS_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-adws-wait
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-adws-wait
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const begin = file.indexOf("# BEGIN LUX-ADWS-WAIT")
    const wait = file.indexOf("- name: Wait until Active Directory Web Services answers")
    const ous = file.indexOf("- name: Configure default OUs")
    const dns = file.indexOf("- name: Configure DNS forwarding")
    expect(begin).toBeGreaterThan(-1)
    expect(wait).toBeGreaterThan(begin)
    expect(wait).toBeLessThan(ous)
    expect(dns).toBeGreaterThan(ous)
    expect(file).toContain("Get-ADDomain -ErrorAction Stop")
    expect(file).toContain("until: lux_adws_ready.rc == 0")
    expect(file.match(/BEGIN LUX-ADWS-WAIT/g)).toHaveLength(1)
  })
})

describe("patch-dns-cache", () => {
  const dcPlaybook = `---
- name: Configure DNS forwarding
  ansible.windows.win_powershell:
    script: |
      Add-DnsServerForwarder -IPAddress 192.0.2.1
- name: Set the DNS Cache time to 2 seconds (helps DNS blocks at the router be more effective)
  ansible.windows.win_shell: |
    Set-DnsServerCache -MaxTTL 00:00:02
`

  it("loads DnsServer from win_powershell and leaves the task unchanged on the second run", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-dc.yml"
      cat > "$play" <<'EOF'
${dcPlaybook}
EOF
      export LUX_DNS_CACHE_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-dns-cache
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-dns-cache
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    expect(file).toContain("ansible.windows.win_powershell:")
    expect(file).toContain("Import-Module DnsServer")
    expect(file).toContain("Set-DnsServerCache -MaxTTL 00:00:02")
    expect(file).not.toContain("win_shell")
    expect(file).toContain("Add-DnsServerForwarder")
  })
})

describe("patch-dns-server", () => {
  const dcPlaybook = `---
- name: Create domain
  microsoft.ad.domain:
    dns_domain_name: example.local
- name: Configure DNS forwarding
  ansible.windows.win_powershell:
    script: |
      Add-DnsServerForwarder -IPAddress 192.0.2.1
`

  it("installs the DNS Server role ahead of forwarding and leaves it unchanged on the second run", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-dc.yml"
      cat > "$play" <<'EOF'
${dcPlaybook}
EOF
      export LUX_DNS_SERVER_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-dns-server
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-dns-server
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const begin = file.indexOf("# BEGIN LUX-DNS-SERVER")
    const install = file.indexOf("- name: Install the DNS Server role")
    const forward = file.indexOf("- name: Configure DNS forwarding")
    expect(begin).toBeGreaterThan(-1)
    expect(install).toBeGreaterThan(begin)
    expect(install).toBeLessThan(forward)
    expect(file).toContain("name: DNS")
    expect(file).toContain("Add-DnsServerPrimaryZone -Name $zone -ReplicationScope Domain -DynamicUpdate Secure")
    expect(file).toContain('when: lux_dns_role.reboot_required | default(false)')
    expect(file.match(/BEGIN LUX-DNS-SERVER/g)).toHaveLength(1)
    expect(file).toContain("Add-DnsServerForwarder")
  })
})

describe("patch-windows-static-ip", () => {
  const windowsPlaybook = `---
- name: Modern Method - Set up static IP address (Windows 8+/Server 2012+)
  ansible.windows.win_shell: |
    New-NetIPAddress
  async: 100
  poll: 0
  ignore_errors: true
  register: modern_static_ip
  when: windows_major_version.stdout | int >= 6
- name: Is fallback needed?
  ansible.builtin.set_fact:
    fallback_needed: true
  when: windows_major_version.stdout | int < 6
- name: Legacy Method - Set up static IP address with netsh
  ansible.windows.win_shell: netsh interface ip set address
  when: fallback_needed | default(false)
`

  it("rejects arguments", () => {
    const result = bash('bash "$LUX_HOST_HELPER" patch-windows-static-ip extra')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/lux-host:/)
  })

  it("gives the modern task 120 seconds and runs the netsh fallback when that task failed", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-ip-and-hostname-windows.yml"
      cat > "$play" <<'EOF'
${windowsPlaybook}
EOF
      export LUX_WINDOWS_STATIC_IP_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-windows-static-ip
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-windows-static-ip
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const modern = file.indexOf("- name: Modern Method - Set up static IP address")
    const timeout = file.indexOf("ansible_win_async_startup_timeout: 120")
    const fallback = file.indexOf("- name: Is fallback needed?")
    const netsh = file.indexOf("- name: Legacy Method - Set up static IP address with netsh")
    expect(modern).toBeGreaterThan(-1)
    expect(timeout).toBeGreaterThan(modern)
    expect(timeout).toBeLessThan(fallback)
    expect(netsh).toBeGreaterThan(fallback)
    expect(file).toContain("ansible_win_async_startup_timeout: 120")
    expect(file).not.toContain("ansible_winrm_win_async_startup_timeout")
    expect(file).toContain(
      "when: (windows_major_version.stdout | int < 6) or modern_static_ip is failed",
    )
    expect(file).toContain("when: windows_major_version.stdout | int >= 6")
    expect(file).toContain("when: fallback_needed | default(false)")
    expect(file.match(/BEGIN LUX-WIN-STATIC-IP/g)).toHaveLength(1)
  })

  it("skips when the modern static-IP task is not in the play", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-ip-and-hostname-windows.yml"
      printf '%s\\n' '- name: Something else' '  ansible.builtin.debug:' '    msg: hi' > "$play"
      export LUX_WINDOWS_STATIC_IP_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-windows-static-ip
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=skipped\nreason=task")
  })
})

describe("patch-windows-sysprep-netnative", () => {
  const sysprepPlaybook = `---
- name: Generalize the Windows VM
  block:
    - name: Clear previous Sysprep result files
      ansible.windows.win_file:
        path: C:\\Windows\\System32\\Sysprep\\Sysprep_succeeded.tag
        state: absent
    - name: Start Sysprep
      ansible.windows.win_command:
        argv: "{{ ludus_sysprep_argv }}"
    - name: Start the Sysprep retry
      ansible.windows.win_command:
        argv: "{{ ludus_sysprep_argv }}"
`

  it("rejects arguments", () => {
    const result = bash('bash "$LUX_HOST_HELPER" patch-windows-sysprep-netnative extra')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/lux-host:/)
  })

  it("removes .NET Native 2.2 only when that package is present, before the first sysprep", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/sysprep.yml"
      cat > "$play" <<'EOF'
${sysprepPlaybook}
EOF
      export LUX_WINDOWS_SYSPREP_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-netnative
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-netnative
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const remove = file.indexOf("- name: Remove Microsoft.NET.Native.Framework.2.2 before Sysprep")
    const reboot = file.indexOf("- name: Reboot after removing Microsoft.NET.Native.Framework.2.2")
    const start = file.indexOf("- name: Start Sysprep")
    const retry = file.indexOf("- name: Start the Sysprep retry")
    expect(remove).toBeGreaterThan(-1)
    expect(reboot).toBeGreaterThan(remove)
    expect(start).toBeGreaterThan(reboot)
    expect(retry).toBeGreaterThan(start)
    expect(file).toContain("Microsoft.NET.Native.Framework.2.2")
    expect(file).not.toContain("Microsoft.NET.Native.Framework*")
    expect(file).toContain("ignore_errors: true")
    expect(file).toContain("when: (lux_sysprep_netnative.result.present | default(false) | bool) or (lux_sysprep_netnative.changed | default(false) | bool)")
    expect(file).not.toContain("when: lux_sysprep_netnative.present | default(false) | bool")
    expect(file.match(/BEGIN LUX-SYSPREP-NETNATIVE/g)).toHaveLength(1)
    expect(file.slice(retry)).not.toContain("LUX-SYSPREP-NETNATIVE")
  })

  it("replaces an already patched reboot condition that reads .present", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/sysprep.yml"
      cat > "$play" <<'EOF'
---
- name: Generalize the Windows VM
  block:
    - name: Start Sysprep
      ansible.windows.win_command:
        argv: "{{ ludus_sysprep_argv }}"
    # BEGIN LUX-SYSPREP-NETNATIVE
    - name: Remove Microsoft.NET.Native.Framework.2.2 before Sysprep
      ansible.windows.win_powershell:
        script: |
          $Ansible.Result = @{ present = $true }
      register: lux_sysprep_netnative
      ignore_errors: true
    - name: Reboot after removing Microsoft.NET.Native.Framework.2.2
      ansible.windows.win_reboot:
      when: lux_sysprep_netnative.present | default(false) | bool
    # END LUX-SYSPREP-NETNATIVE
EOF
      export LUX_WINDOWS_SYSPREP_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-netnative
      echo "---FILE---"
      cat "$play"
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    const file = result.stdout.split("---FILE---")[1] ?? ""
    expect(file).toContain("when: (lux_sysprep_netnative.result.present | default(false) | bool) or (lux_sysprep_netnative.changed | default(false) | bool)")
    expect(file).not.toContain("when: lux_sysprep_netnative.present | default(false) | bool")
    expect(file.match(/BEGIN LUX-SYSPREP-NETNATIVE/g)).toHaveLength(1)
    const remove = file.indexOf("- name: Remove Microsoft.NET.Native.Framework.2.2 before Sysprep")
    const start = file.indexOf("- name: Start Sysprep")
    expect(remove).toBeGreaterThan(-1)
    expect(start).toBeGreaterThan(remove)
  })

  it("skips when Start Sysprep is not in the play", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/sysprep.yml"
      printf '%s\\n' '- name: Something else' '  ansible.builtin.debug:' '    msg: hi' > "$play"
      export LUX_WINDOWS_SYSPREP_PLAYBOOK="$play"
      before=$(cat "$play")
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-netnative
      echo "---FILE---"
      cat "$play"
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=skipped\nreason=task")
    const file = result.stdout.split("---FILE---")[1] ?? ""
    expect(file).toContain("- name: Something else")
    expect(file).not.toContain("LUX-SYSPREP-NETNATIVE")
  })

  it("skips when the playbook is missing", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      export LUX_WINDOWS_SYSPREP_PLAYBOOK="$dir/sysprep.yml"
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-netnative
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=skipped\nreason=missing")
  })
})

describe("patch-windows-sysprep-verify", () => {
  const sysprepPlaybook = `---
- name: Wait for Windows to reboot and WinRM to become usable
  ansible.builtin.wait_for_connection:
    delay: 60
    sleep: 10
- name: Verify Sysprep succeeded
  ansible.windows.win_stat:
    path: C:\\Windows\\System32\\Sysprep\\Sysprep_succeeded.tag
  register: sysprep_succeeded
- name: If sysprep did not succeed print error log
  when: not sysprep_succeeded.stat.exists | default(false)
  ansible.builtin.debug:
    msg: failed
`

  it("retries an unreachable Verify Sysprep and fails if it never returns", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/sysprep.yml"
      cat > "$play" <<'EOF'
${sysprepPlaybook}
EOF
      export LUX_WINDOWS_SYSPREP_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-verify
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-verify
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const reset = file.indexOf("- name: Reset WinRM before verifying Sysprep")
    const verify = file.indexOf("- name: Verify Sysprep succeeded")
    const fail = file.indexOf("- name: Fail when Sysprep verification stayed unreachable")
    const report = file.indexOf("- name: If sysprep did not succeed print error log")
    expect(reset).toBeGreaterThan(-1)
    expect(verify).toBeGreaterThan(reset)
    expect(fail).toBeGreaterThan(verify)
    expect(report).toBeGreaterThan(fail)
    expect(file).toContain("register: sysprep_succeeded")
    expect(file).toContain("ignore_unreachable: true")
    expect(file).toContain("retries: 8")
    expect(file).toContain("delay: 15")
    expect(file).toContain("until: not (sysprep_succeeded.unreachable | default(false) | bool)")
    expect(file).toContain("when: sysprep_succeeded.unreachable | default(false) | bool")
    expect(file.match(/BEGIN LUX-SYSPREP-VERIFY/g)).toHaveLength(2)
  })

  it("skips when Verify Sysprep succeeded is not in the play", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/sysprep.yml"
      printf '%s\\n' '- name: Something else' '  ansible.builtin.debug:' '    msg: hi' > "$play"
      export LUX_WINDOWS_SYSPREP_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-windows-sysprep-verify
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=skipped\nreason=task")
  })
})

describe("patch-linux-reboot-wait", () => {
  const rebootPlaybook = `---
- name: Reboot to set ip and hostname (Linux)
  ansible.builtin.shell: reboot
  when: reboot is changed
- name: Wait for the host's control interface (SSH) to come up
  ansible.builtin.wait_for:
    port: 22
    state: started
  when: reboot is changed
- name: Refresh inventory
  ansible.builtin.meta: refresh_inventory
`

  it("rejects arguments", () => {
    const result = bash('bash "$LUX_HOST_HELPER" patch-linux-reboot-wait extra')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/lux-host:/)
  })

  it("inserts one SSH drop wait ahead of the come-up wait and leaves it unchanged on the second run", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-ip-and-hostname-linux.yml"
      cat > "$play" <<'EOF'
${rebootPlaybook}
EOF
      export LUX_LINUX_REBOOT_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-linux-reboot-wait
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-linux-reboot-wait
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const begin = file.indexOf("# BEGIN LUX-LINUX-REBOOT-WAIT")
    const drop = file.indexOf("- name: Wait for SSH to drop before treating the reboot as finished")
    const up = file.indexOf("- name: Wait for the host's control interface (SSH) to come up")
    const refresh = file.indexOf("- name: Refresh inventory")
    expect(begin).toBeGreaterThan(-1)
    expect(drop).toBeGreaterThan(begin)
    expect(drop).toBeLessThan(up)
    expect(refresh).toBeGreaterThan(up)
    expect(file).toContain("state: stopped")
    expect(file).toContain("when: reboot is changed")
    expect(file.match(/BEGIN LUX-LINUX-REBOOT-WAIT/g)).toHaveLength(1)
  })
})

describe("patch-windows-fact-timeout", () => {
  const ludusPlaybook = `- name: Deploy the router VM
  tags: [network]
  hosts: localhost
  tasks: []

- name: Configure IP and Hostname for all VMs
  tags: [assign-ip]
  hosts: "{{ hostvars['localhost']['range_vms'] | default([]) }}"
  tasks: []

# Windows
- name: Configure primary DC
  gather_timeout: 90
  hosts: dcs
  tasks: []

- name: Configure Windows VMs
  hosts: windows
  tasks: []
`
  type Play = { name: string; gather_timeout?: number }
  const run = (content: string) =>
    bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      export LUX_FACT_TIMEOUT_PLAYBOOK="$dir/ludus.yml"
      printf '%s' "$CONTENT" > "$LUX_FACT_TIMEOUT_PLAYBOOK"
      bash "$LUX_HOST_HELPER" patch-windows-fact-timeout
      echo "---FILE---"
      cat "$LUX_FACT_TIMEOUT_PLAYBOOK"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-windows-fact-timeout
      echo "---FILE---"
      cat "$LUX_FACT_TIMEOUT_PLAYBOOK"
      `,
      { CONTENT: content },
    )

  it("rejects arguments", () => {
    const result = bash('bash "$LUX_HOST_HELPER" patch-windows-fact-timeout extra')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/lux-host:/)
  })

  it("allows 60 seconds in the plays that follow a Windows boot, once, and changes nothing else", () => {
    const result = run(ludusPlaybook)
    expect(result.status, result.stderr).toBe(0)
    const [first, second] = result.stdout.split("---AGAIN---\n")
    const [firstStatus, firstFile] = first!.split("---FILE---\n")
    const [secondStatus, secondFile] = second!.split("---FILE---\n")
    expect(firstStatus).toBe("status=ok\nchanged=yes\n")
    expect(secondStatus).toBe("status=ok\nchanged=no\n")
    expect(secondFile).toBe(firstFile)

    const plays = yaml.load(firstFile!) as Play[]
    expect(plays.map((play) => play.gather_timeout)).toEqual([undefined, 60, 90, 60])
    const original = yaml.load(ludusPlaybook) as Play[]
    expect(plays.map((play) => ({ ...play, gather_timeout: 0 }))).toEqual(
      original.map((play) => ({ ...play, gather_timeout: 0 })),
    )
  })

  it("skips a playbook without those plays and leaves it unchanged", () => {
    const other = "- name: Something else\n  hosts: all\n  tasks: []\n"
    const result = run(other)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=skipped\nreason=task")
    expect(result.stdout.split("---FILE---\n")[1]!.split("---AGAIN---")[0]).toBe(other)
  })
})

describe("patch-chocolatey-openssh", () => {
  it("inserts an install and a one-time reboot ahead of the Chocolatey bootstrap", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/add-additional-windows-tools.yml"
      cat > "$play" <<'EOF'
---
  - name: Bootstrap chocolatey by hand
    win_chocolatey:
      name: chocolatey
      state: present
  - name: Install 7zip
    win_chocolatey:
      name: 7zip
EOF
      export LUX_CHOCOLATEY_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const begin = file.indexOf("# BEGIN LUX-CHOCOLATEY-OPENSSH")
    const bootstrap = file.indexOf("- name: Bootstrap chocolatey by hand")
    const zip = file.indexOf("- name: Install 7zip")
    expect(begin).toBeGreaterThan(-1)
    expect(begin).toBeLessThan(bootstrap)
    expect(zip).toBeGreaterThan(bootstrap)
    expect(file).toContain("win_reboot:")
    expect(file).toContain("exit 10")
    expect(file.match(/BEGIN LUX-CHOCOLATEY-OPENSSH/g)).toHaveLength(1)
  })

  it("removes a Chocolatey cache install and does not put it back", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/add-additional-windows-tools.yml"
      cat > "$play" <<'EOF'
---
# BEGIN LUX-CHOCOLATEY-CACHE
- name: LUX install Chocolatey from the Ludus cache before the .NET bootstrap
  win_shell: echo cache
# END LUX-CHOCOLATEY-CACHE
- name: Update dotnet framework if needed for Chocolatey 2.0+
  ansible.builtin.include_tasks: tasks/windows/update-dotnet-framework.yml
- name: Bootstrap chocolatey by hand
  win_chocolatey:
    name: chocolatey
EOF
      export LUX_CHOCOLATEY_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---FILE---"
      cat "$play"
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    const file = result.stdout.split("---FILE---")[1] ?? ""
    expect(file).not.toContain("LUX-CHOCOLATEY-CACHE")
    expect(file).not.toContain("192.0.2.2:8081/repository/raw/install.ps1")
    expect(file).toContain("https://community.chocolatey.org/install.ps1")
  })

  it("stops the sysinternals task from checking the previous zip", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/add-additional-windows-tools.yml"
      cat > "$play" <<'EOF'
---
- name: Bootstrap chocolatey by hand
  win_chocolatey:
    name: chocolatey
- name: Install Additional Tools
  win_chocolatey:
    name: 7zip
    ignore_checksums: "{{ true if ignore_chocolatey_checksums is defined and ignore_chocolatey_checksums else false }}"
- name: Install sysinternals to C:\\Tools
  win_chocolatey:
    name: sysinternals
    ignore_checksums: "{{ true if ignore_chocolatey_checksums is defined and ignore_chocolatey_checksums else false }}"
EOF
      export LUX_CHOCOLATEY_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const tools = file.indexOf("- name: Install Additional Tools")
    const sys = file.indexOf("- name: Install sysinternals")
    expect(tools).toBeGreaterThan(-1)
    expect(sys).toBeGreaterThan(tools)
    expect(file.slice(tools, sys)).toContain("ignore_chocolatey_checksums")
    expect(file.slice(tools, sys)).not.toContain("ignore_checksums: true")
    expect(file.slice(sys)).toContain("ignore_checksums: true")
    expect(file.slice(sys)).not.toContain("ignore_chocolatey_checksums")
    expect(file.slice(sys).match(/ignore_checksums: true/g)).toHaveLength(2)
  })

  it("hardens add-additional-windows-tools.yml and install-extra-choco-packages.yml for cache-less 429 rate limits", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      cat > "$dir/add-additional-windows-tools.yml" <<'EOF'
---
- name: Test for a chocolatey cache
  delegate_to: localhost
  ansible.builtin.wait_for:
    host: 192.0.2.2
    port: 8081
    timeout: 2
  register: choco_test
  ignore_errors: true

- name: Set chocolatey source
  ansible.builtin.set_fact:
    chocolatey_source: http://192.0.2.2:8081/repository/chocolatey/
  when: not choco_test.failed

- name: Update dotnet framework if needed for Chocolatey 2.0+
  ansible.builtin.include_tasks: tasks/windows/update-dotnet-framework.yml

- name: Bootstrap chocolatey by hand
  chocolatey.chocolatey.win_chocolatey:
    name:
      - chocolatey
    source: http://192.0.2.2:8081/repository/raw/install.ps1
  when: not choco_test.failed

- name: Install Additional Tools
  chocolatey.chocolatey.win_chocolatey:
    name:
      - networkmonitor
      - wireshark
      - firefox
      - vscode
      - processhacker
      - 7zip
      - burp-suite-free-edition
      - explorersuite
      - ilspy
      - croc
    ignore_checksums: "{{ true if ignore_chocolatey_checksums is defined and ignore_chocolatey_checksums else false }}"
    state: present
    source: "{{ chocolatey_source | default('') }}"

- name: Install Google Chrome
  chocolatey.chocolatey.win_chocolatey:
    name:
      - googlechrome
    ignore_checksums: true
    state: present
    source: "{{ chocolatey_source | default('') }}"

- name: Install sysinternals to C:\\Tools
  chocolatey.chocolatey.win_chocolatey:
    name: sysinternals
    package_params: /InstallDir:C:\\Tools
    ignore_checksums: "{{ true if ignore_chocolatey_checksums is defined and ignore_chocolatey_checksums else false }}"
    source: "{{ chocolatey_source | default('') }}"
EOF
      cat > "$dir/install-extra-choco-packages.yml" <<'EOF'
---
- name: Test for a chocolatey cache
  delegate_to: localhost
  ansible.builtin.wait_for:
    host: 192.0.2.2
    port: 8081
    timeout: 2
  register: choco_test
  ignore_errors: true

- name: Set chocolatey source
  ansible.builtin.set_fact:
    chocolatey_source: http://192.0.2.2:8081/repository/chocolatey/
  when: not choco_test.failed

- name: Bootstrap chocolatey by hand
  chocolatey.chocolatey.win_chocolatey:
    name:
      - chocolatey
    source: http://192.0.2.2:8081/repository/raw/install.ps1
  when: not choco_test.failed

- name: Install custom chocolatey packages
  chocolatey.chocolatey.win_chocolatey:
    name: "{{ item }}"
    state: present
    source: "{{ chocolatey_source | default('') }}"
    ignore_checksums: "{{ true if ignore_chocolatey_checksums is defined and ignore_chocolatey_checksums else false }}"
  with_items: "{{ chocolatey_packages }}"
EOF
      export LUX_CHOCOLATEY_PLAYBOOK="$dir/add-additional-windows-tools.yml"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---TOOLS---"
      cat "$dir/add-additional-windows-tools.yml"
      echo "---EXTRA---"
      cat "$dir/install-extra-choco-packages.yml"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout.split("---AGAIN---")[1]).toContain("status=ok\nchanged=no")

    const toolsYaml = result.stdout.split("---TOOLS---")[1]?.split("---EXTRA---")[0] ?? ""
    const extraYaml = result.stdout.split("---EXTRA---")[1]?.split("---AGAIN---")[0] ?? ""

    const toolsTasks = yaml.load(toolsYaml) as Array<Record<string, unknown>>
    const extraTasks = yaml.load(extraYaml) as Array<Record<string, unknown>>
    expect(Array.isArray(toolsTasks)).toBe(true)
    expect(Array.isArray(extraTasks)).toBe(true)

    const cachedBoot = toolsTasks.find((t) => t.name === "LUX install Chocolatey from cache before the module bootstrap")
    const directBoot = toolsTasks.find((t) => t.name === "LUX install Chocolatey before the module bootstrap")
    const reboot = toolsTasks.find((t) => t.name === "LUX reboot so OpenSSH sessions see Chocolatey on PATH")
    expect(cachedBoot?.throttle).toBeUndefined()
    expect(cachedBoot?.when).toBe("not (choco_test.failed | default(true) | bool)")
    expect(String(cachedBoot?.win_shell)).not.toContain("$downloadStart")
    expect(directBoot?.throttle).toBe(1)
    expect(directBoot?.when).toBe("choco_test.failed | default(true) | bool")
    expect(String(directBoot?.win_shell)).toContain("too many requests")
    expect(String(directBoot?.win_shell)).toContain("$downloadStart = Get-Date")
    expect(String(directBoot?.win_shell)).toContain("15 - ((Get-Date) - $downloadStart).TotalSeconds")
    expect(String(reboot?.when)).toContain("lux_choco_bootstrap_cached.rc")
    expect(String(reboot?.when)).toContain("lux_choco_bootstrap.rc")

    const cachedTools = toolsTasks.find((t) => t.name === "Install Additional Tools")
    const throttledTools = toolsTasks.find((t) => t.name === "Install Additional Tools (throttled without cache)")
    expect(cachedTools?.throttle).toBeUndefined()
    expect(cachedTools?.when).toBe("not (choco_test.failed | default(true) | bool)")
    expect(throttledTools?.throttle).toBe(2)
    expect(throttledTools?.when).toBe("choco_test.failed | default(true) | bool")
    expect(throttledTools?.retries).toBe(6)
    expect(throttledTools?.delay).toBe(90)
    expect(throttledTools?.loop).toEqual([
      "networkmonitor",
      "wireshark",
      "firefox",
      "vscode",
      "processhacker",
      "7zip",
      "burp-suite-free-edition",
      "explorersuite",
      "ilspy",
      "croc",
    ])
    expect(throttledTools?.loop_control).toEqual({ pause: 5 })
    expect(String(throttledTools?.until)).toContain("429")
    expect(String(throttledTools?.until)).toContain("too many requests")

    const throttledChrome = toolsTasks.find((t) => t.name === "Install Google Chrome (throttled without cache)")
    expect(throttledChrome?.throttle).toBe(3)
    expect(throttledChrome?.retries).toBe(6)

    const throttledSys = toolsTasks.find((t) => t.name === "Install sysinternals to C:\\Tools (throttled without cache)")
    expect(throttledSys?.throttle).toBe(3)
    expect(throttledSys?.retries).toBe(6)
    expect((throttledSys?.["chocolatey.chocolatey.win_chocolatey"] as Record<string, unknown>)?.ignore_checksums).toBe(true)

    const cachedExtra = extraTasks.find((t) => t.name === "Install custom chocolatey packages")
    const throttledExtra = extraTasks.find((t) => t.name === "Install custom chocolatey packages (throttled without cache)")
    expect(cachedExtra?.throttle).toBeUndefined()
    expect(cachedExtra?.when).toBe("not (choco_test.failed | default(true) | bool)")
    expect(throttledExtra?.throttle).toBe(2)
    expect(throttledExtra?.when).toBe("choco_test.failed | default(true) | bool")
    expect(throttledExtra?.loop).toBe("{{ chocolatey_packages }}")
    expect(throttledExtra?.loop_control).toEqual({ pause: 5 })
    expect(throttledExtra?.retries).toBe(6)
    expect(throttledExtra?.delay).toBe(90)
    expect(String(throttledExtra?.until)).toContain("429")
  })

  it("upgrades a host playbook that already has the previous LUX Chocolatey patch cleanly", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/add-additional-windows-tools.yml"
      cat > "$play" <<'EOF'
---
# BEGIN LUX-CHOCOLATEY-OPENSSH
- name: LUX install Chocolatey before the module bootstrap
  win_shell: |
    echo legacy
  register: lux_choco_bootstrap
  changed_when: lux_choco_bootstrap.rc == 10
  failed_when: lux_choco_bootstrap.rc not in [0, 10]
- name: LUX reboot so OpenSSH sessions see Chocolatey on PATH
  win_reboot:
    reboot_timeout: 900
  when: lux_choco_bootstrap.rc | default(0) | int == 10
# END LUX-CHOCOLATEY-OPENSSH
- name: Bootstrap chocolatey by hand
  chocolatey.chocolatey.win_chocolatey:
    name:
      - chocolatey
  when: not choco_test.failed
- name: Install Additional Tools
  chocolatey.chocolatey.win_chocolatey:
    name:
      - 7zip
      - firefox
    ignore_checksums: "{{ true if ignore_chocolatey_checksums is defined and ignore_chocolatey_checksums else false }}"
    state: present
- name: Install sysinternals to C:\\Tools
  chocolatey.chocolatey.win_chocolatey:
    name: sysinternals
    # SysinternalsSuite.zip is not versioned, so the package checksum is the previous zip.
    ignore_checksums: true
EOF
      export LUX_CHOCOLATEY_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout.split("---AGAIN---")[1]).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    expect(file).not.toContain("echo legacy")
    expect(file.match(/BEGIN LUX-CHOCOLATEY-OPENSSH/g)).toHaveLength(1)
    const tasks = yaml.load(file) as Array<Record<string, unknown>>
    expect(tasks.some((t) => t.name === "Install Additional Tools (throttled without cache)")).toBe(true)
    expect(tasks.some((t) => t.name === "Install sysinternals to C:\\Tools (throttled without cache)")).toBe(true)
    const throttledTools = tasks.find((t) => t.name === "Install Additional Tools (throttled without cache)")
    const throttledSys = tasks.find((t) => t.name === "Install sysinternals to C:\\Tools (throttled without cache)")
    expect(throttledTools?.throttle).toBe(2)
    expect(throttledTools?.loop_control).toEqual({ pause: 5 })
    expect(throttledSys?.throttle).toBe(3)
  })

  it("upgrades an existing LUX-CHOCOLATEY-THROTTLE v1 (throttle: 1 / pause: 10) playbook in place", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/add-additional-windows-tools.yml"
      cat > "$play" <<'EOF'
---
# BEGIN LUX-CHOCOLATEY-OPENSSH
- name: LUX install Chocolatey before the module bootstrap
  win_shell: |
    if ($downloaded) { Start-Sleep -Seconds 15 }
  when: choco_test.failed | default(true) | bool
  throttle: 1
# END LUX-CHOCOLATEY-OPENSSH
- name: Bootstrap chocolatey by hand
  chocolatey.chocolatey.win_chocolatey:
    name:
      - chocolatey
  when: not choco_test.failed
- name: Install Additional Tools
  chocolatey.chocolatey.win_chocolatey:
    name:
      - 7zip
      - firefox
    state: present
  # BEGIN LUX-CHOCOLATEY-THROTTLE
  when: not (choco_test.failed | default(true) | bool)
  # END LUX-CHOCOLATEY-THROTTLE
# BEGIN LUX-CHOCOLATEY-THROTTLE
- name: Install Additional Tools (throttled without cache)
  chocolatey.chocolatey.win_chocolatey:
    name: "{{ item }}"
    state: present
  loop:
    - 7zip
    - firefox
  loop_control:
    pause: 10
  throttle: 1
  when: choco_test.failed | default(true) | bool
# END LUX-CHOCOLATEY-THROTTLE
EOF
      export LUX_CHOCOLATEY_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout.split("---AGAIN---")[1]).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const tasks = yaml.load(file) as Array<Record<string, unknown>>
    const twins = tasks.filter((t) => t.name === "Install Additional Tools (throttled without cache)")
    expect(twins).toHaveLength(1)
    expect(twins[0]?.throttle).toBe(2)
    expect(twins[0]?.loop_control).toEqual({ pause: 5 })
  })

  it("can patch install-extra-choco-packages.yml directly via LUX_CHOCOLATEY_EXTRA_PLAYBOOK", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      extra="$dir/install-extra-choco-packages.yml"
      cat > "$extra" <<'EOF'
---
- name: Bootstrap chocolatey by hand
  chocolatey.chocolatey.win_chocolatey:
    name:
      - chocolatey
  when: not choco_test.failed
- name: Install custom chocolatey packages
  chocolatey.chocolatey.win_chocolatey:
    name: "{{ item }}"
    state: present
  with_items: "{{ chocolatey_packages }}"
EOF
      export LUX_CHOCOLATEY_EXTRA_PLAYBOOK="$extra"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-chocolatey-openssh
      echo "---FILE---"
      cat "$extra"
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout.split("---AGAIN---")[1]).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1] ?? ""
    const tasks = yaml.load(file) as Array<Record<string, unknown>>
    expect(tasks.some((t) => t.name === "Install custom chocolatey packages (throttled without cache)")).toBe(true)
  })

})

describe("lux-host script", () => {
  it("parses and does not reuse a heredoc marker", () => {
    const text = readFileSync(helper, "utf8")
    const parsed = spawnSync("bash", ["-n", helper], { encoding: "utf8" })
    expect(parsed.status, parsed.stderr).toBe(0)
    const names = [...text.matchAll(/<<-?\s*'([A-Za-z0-9_]+)'/g)].map((match) => match[1])
    const dupes = names.filter((name, index) => names.indexOf(name) !== index)
    expect(dupes).toEqual([])
  })
})

describe("chocolatey-checksums", () => {
  it("sets ignore_chocolatey_checksums in group_vars/all.yml and removes only that block", () => {
    const result = bash(
      `
      set -euo pipefail
      root=$(mktemp -d)
      mkdir -p "$root/group_vars"
      printf '%s\n' 'other: 1' > "$root/group_vars/all.yml"
      export LUX_CHOCOLATEY_VARS_ROOT="$root"
      bash "$LUX_HOST_HELPER" chocolatey-checksums on
      echo "---ON---"
      cat "$root/group_vars/all.yml"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" chocolatey-checksums on
      echo "---OFF---"
      bash "$LUX_HOST_HELPER" chocolatey-checksums off
      echo "---FILE---"
      cat "$root/group_vars/all.yml"
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain("changed=yes")
    expect(result.stdout).toContain("changed=no")
    const on = result.stdout.split("---ON---")[1]?.split("---AGAIN---")[0] ?? ""
    const off = result.stdout.split("---FILE---")[1] ?? ""
    expect(on).toContain("other: 1")
    expect(on).toContain("ignore_chocolatey_checksums: true")
    expect(on).toContain("# BEGIN LUX-CHOCOLATEY-CHECKSUMS")
    expect(off).toContain("other: 1")
    expect(off).not.toContain("ignore_chocolatey_checksums")
    expect(off).not.toContain("BEGIN LUX-CHOCOLATEY-CHECKSUMS")
  })

  it("writes a fragment when group_vars/all is a directory", () => {
    const result = bash(
      `
      set -euo pipefail
      root=$(mktemp -d)
      mkdir -p "$root/group_vars/all"
      export LUX_CHOCOLATEY_VARS_ROOT="$root"
      bash "$LUX_HOST_HELPER" chocolatey-checksums on
      echo "---FILE---"
      cat "$root/group_vars/all/zz-lux-chocolatey-checksums.yml"
      echo "---OFF---"
      bash "$LUX_HOST_HELPER" chocolatey-checksums off
      if [[ -f "$root/group_vars/all/zz-lux-chocolatey-checksums.yml" ]]; then echo still-there; fi
      `,
    )
    expect(result.status, result.stderr + result.stdout).toBe(0)
    const file = result.stdout.split("---FILE---")[1]?.split("---OFF---")[0] ?? ""
    expect(file).toContain("ignore_chocolatey_checksums: true")
    expect(result.stdout).toContain("changed=yes")
    expect(result.stdout).not.toContain("still-there")
  })
})

describe("patch-debian11-apt", () => {
  it("rejects arguments", () => {
    const result = bash('bash "$LUX_HOST_HELPER" patch-debian11-apt extra')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/lux-host:/)
  })

  it("inserts one raw task ahead of dbus and leaves it unchanged on the second run", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-ip-and-hostname-linux.yml"
      cat > "$play" <<'EOF'
${playbook}
EOF
      export LUX_DEBIAN11_APT_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-debian11-apt
      echo "---FILE---"
      cat "$play"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" patch-debian11-apt
      `,
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("status=ok\nchanged=yes")
    expect(result.stdout).toContain("status=ok\nchanged=no")
    const file = result.stdout.split("---FILE---")[1]?.split("---AGAIN---")[0] ?? ""
    const begin = file.indexOf("# BEGIN LUX-DEBIAN11-SECURITY-ARCHIVE")
    const dbus = file.indexOf("- name: Install dbus for systemd hostname changes")
    const end = file.indexOf("# END LUX-DEBIAN11-SECURITY-ARCHIVE")
    const hostname = file.indexOf("- name: Set the hostname")
    expect(begin).toBeGreaterThan(-1)
    expect(begin).toBeLessThan(dbus)
    expect(end).toBeGreaterThan(begin)
    expect(end).toBeLessThan(dbus)
    expect(hostname).toBeGreaterThan(dbus)
    expect(file.match(/BEGIN LUX-DEBIAN11-SECURITY-ARCHIVE/g)).toHaveLength(1)
    expect(file).toContain("https://archive.debian.org/debian-security")
    expect(file).toContain("changed_when: false")
  })

  it("rewrites bullseye-security to the HTTPS archive and installs ca-certificates when it is missing", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      play="$dir/configure-ip-and-hostname-linux.yml"
      cat > "$play" <<'EOF'
${playbook}
EOF
      export LUX_DEBIAN11_APT_PLAYBOOK="$play"
      bash "$LUX_HOST_HELPER" patch-debian11-apt >/dev/null
      script="$dir/guest.sh"
      awk '
        $0 ~ /raw: \\|/ { grab=1; next }
        grab && $0 ~ /changed_when:/ { exit }
        grab { sub(/^      /, ""); print }
      ' "$play" > "$script"
      root="$dir/root"
      mkdir -p "$root/etc/apt/sources.list.d" "$root/etc/apt/apt.conf.d"
      printf '%s\\n' 'ID=debian' 'VERSION_ID="11"' > "$root/etc/os-release"
      printf '%s\\n' 'deb http://deb.debian.org/debian bullseye main' 'deb http://security.debian.org/debian-security bullseye-security main' > "$root/etc/apt/sources.list"
      printf '%s\\n' 'Types: deb' 'URIs: https://security.debian.org/debian-security' 'Suites: bullseye/updates' 'Components: main' > "$root/etc/apt/sources.list.d/security.sources"
      bin="$dir/bin"
      mkdir -p "$bin"
      printf '%s\\n' '#!/bin/sh' 'exit 1' > "$bin/dpkg-query"
      printf '%s\\n' '#!/bin/sh' 'printf "%s\\n" "$*" >> "$LUX_APT_LOG"' 'exit 0' > "$bin/apt-get"
      chmod +x "$bin/dpkg-query" "$bin/apt-get"
      export LUX_APT_ROOT="$root" LUX_APT_LOG="$dir/apt.log" PATH="$bin:$PATH"
      sh "$script"
      echo "---SOURCES---"
      cat "$root/etc/apt/sources.list"
      echo "---DEB822---"
      cat "$root/etc/apt/sources.list.d/security.sources"
      echo "---CONF---"
      cat "$root/etc/apt/apt.conf.d/99lux-debian11-archive"
      echo "---APTLOG---"
      cat "$dir/apt.log"
      `,
    )
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    const sources = result.stdout.split("---SOURCES---")[1]?.split("---DEB822---")[0] ?? ""
    const deb822 = result.stdout.split("---DEB822---")[1]?.split("---CONF---")[0] ?? ""
    const conf = result.stdout.split("---CONF---")[1]?.split("---APTLOG---")[0] ?? ""
    const aptLog = result.stdout.split("---APTLOG---")[1] ?? ""
    expect(sources).toContain("deb http://deb.debian.org/debian bullseye main")
    expect(sources).toContain("deb https://archive.debian.org/debian-security bullseye-security main")
    expect(sources).not.toContain("security.debian.org")
    expect(deb822).toContain("URIs: https://archive.debian.org/debian-security")
    expect(deb822).toContain("Suites: bullseye-security")
    expect(deb822).not.toContain("security.debian.org")
    expect(deb822).not.toContain("bullseye/updates")
    expect(conf).toContain('Acquire::Check-Valid-Until "false";')
    expect(aptLog).toContain("ca-certificates")
  })
})

describe("ansible-speedups", () => {
  it("writes the drop-in, defers restart during a deploy, and restarts once idle", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      bin="$dir/bin"
      mkdir -p "$bin"
      printf '%s\\n' '#!/bin/sh' 'case "$1" in cat) exit 0 ;; daemon-reload) exit 0 ;; try-restart) printf "%s\\n" "$2" >> "$LUX_RESTART_LOG"; exit 0 ;; *) exit 0 ;; esac' > "$bin/systemctl"
      printf '%s\\n' '#!/bin/sh' 'if [ "$LUX_FAKE_DEPLOYING" = 1 ]; then exit 0; fi; exit 1' > "$bin/pgrep"
      chmod +x "$bin/systemctl" "$bin/pgrep"
      export PATH="$bin:$PATH" LUX_ANSIBLE_SPEEDUPS_DROP_DIR="$dir/drop" LUX_RESTART_LOG="$dir/restart.log" LUX_FAKE_DEPLOYING=1
      : > "$LUX_RESTART_LOG"
      bash "$LUX_HOST_HELPER" ansible-speedups on
      echo "---DURING---"
      cat "$dir/drop/10-lux-ansible-speedups.conf"
      echo "---IDLE---"
      unset LUX_FAKE_DEPLOYING
      bash "$LUX_HOST_HELPER" ansible-speedups on
      echo "---RESTART---"
      cat "$LUX_RESTART_LOG"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" ansible-speedups on
      `,
    )
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    const during = result.stdout.split("---DURING---")[0] ?? ""
    const conf = result.stdout.split("---DURING---")[1]?.split("---IDLE---")[0] ?? ""
    const idle = result.stdout.split("---IDLE---")[1]?.split("---RESTART---")[0] ?? ""
    const restart = result.stdout.split("---RESTART---")[1]?.split("---AGAIN---")[0] ?? ""
    const again = result.stdout.split("---AGAIN---")[1] ?? ""
    expect(during).toContain("restart=deferred")
    expect(during).toContain("changed=yes")
    expect(conf).toContain("Environment=ANSIBLE_PIPELINING=True")
    expect(conf).toContain("Environment=ANSIBLE_FORKS=20")
    expect(idle).toContain("changed=no")
    expect(idle).toContain("restart=done")
    expect(restart.trim()).toBe("ludus")
    expect(again).toContain("restart=unchanged")
  })
})

describe("win-async-timeout", () => {
  it("sets the Windows async startup timeout on the Ludus service", () => {
    const result = bash(
      `
      set -euo pipefail
      dir=$(mktemp -d)
      bin="$dir/bin"
      mkdir -p "$bin"
      printf '%s\\n' '#!/bin/sh' 'case "$1" in cat) exit 0 ;; daemon-reload) exit 0 ;; try-restart) printf "%s\\n" "$2" >> "$LUX_RESTART_LOG"; exit 0 ;; *) exit 0 ;; esac' > "$bin/systemctl"
      printf '%s\\n' '#!/bin/sh' 'exit 1' > "$bin/pgrep"
      chmod +x "$bin/systemctl" "$bin/pgrep"
      export PATH="$bin:$PATH" LUX_WIN_ASYNC_DROP_DIR="$dir/drop" LUX_RESTART_LOG="$dir/restart.log"
      : > "$LUX_RESTART_LOG"
      bash "$LUX_HOST_HELPER" win-async-timeout
      echo "---CONF---"
      cat "$dir/drop/20-lux-win-async-timeout.conf"
      echo "---AGAIN---"
      bash "$LUX_HOST_HELPER" win-async-timeout
      `,
    )
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    const first = result.stdout.split("---CONF---")[0] ?? ""
    const conf = result.stdout.split("---CONF---")[1]?.split("---AGAIN---")[0] ?? ""
    const again = result.stdout.split("---AGAIN---")[1] ?? ""
    expect(first).toContain("changed=yes")
    expect(first).toContain("restart=done")
    expect(conf).toContain("Environment=ANSIBLE_WIN_ASYNC_STARTUP_TIMEOUT=120")
    expect(again).toContain("changed=no")
    expect(again).toContain("restart=unchanged")
  })
})
