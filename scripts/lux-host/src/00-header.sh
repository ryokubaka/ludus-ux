#!/bin/bash
# LUX host helper. Passwordless sudo is granted for this path only.
# It does not run a caller-supplied shell. Each operation below is fixed.
# Arguments are checked here. A non-root SSH account cannot become an
# unrestricted root shell by calling this program.
#
# Operations:
#   version
#   revision
#   self-update                       (HMAC line, then the new script, on stdin)
#   run-as-user <user>                (script on stdin; runs as that user)
#   true
#   id
#   writable-dir <path>
#   date-epoch
#   getent-home <user>
#   bashrc-apikey-get <user>
#   bashrc-apikey-set <user>          (API key on stdin, one line)
#   chpasswd <user>                   (password on stdin, one line)
#   pvesh <get|create|delete> <path> [flags]
#   qm-config <vmid>
#   qm-shutdown <vmid>
#   qm-start <vmid>
#   qm-template <vmid> <name>         (stop that named VM and convert it to a template)
#   qm-rollback <vmid> <snap>
#   qm-enroll-efi <vmid>
#   testing-rollback <vmid> <node> <snap>
#   testing-enroll <vmid> <node> <0|1>
#   range-log <read|mtime|bytes|active> <rangeId|seconds>
#   mkdir <path>
#   chown-ludus <path>
#   chmod-tree <755|644> <path>
#   rm-tree <path>
#   b64-init <id>
#   b64-append <id> <chunk>
#   b64-finish <id> <dest>
#   b64-abort <id>
#   ludus-template-add <dir>          (API key on stdin, one line)
#   ludus-template-rm <name>          (API key on stdin, one line)
#   guest-ansible <rangeId> <host> <module>
#                                 (API key on the first stdin line, command after it)
#   template-purge <list-name> [alias...]
#   sources-repair [id]
#   ansible-home <user>
#   ansible-collection-file <user> <namespace> <name> <relative-path>
#   ansible-collection-repair <user> <namespace> <name> <relative-path>
#   mkdir-goad-workspace <goadPath>
#   prepare-goad-submodule <goadPath> <user>
#   chown-goad <user> <goadPath> <instanceId>
#   install-go <version>
#   ludushound-repo <path>           (clone the LudusHound repository, or fast-forward it)
#   ludushound-build <path>          (build the LudusHound binary in that clone)
#   wizard-reap
#   wizard-yaml <uuid>                (YAML on stdin)
#   proxmox-token
#   upgrade-probe [repo]             (HMAC line, then upgrade.sh, on stdin)
#   upgrade-start <repo> <tag>       (HMAC line, then upgrade.sh, on stdin)
#   patch-debian11-apt               (no args; rewrites one Ludus playbook task)
#   patch-chocolatey-openssh         (no args; Chocolatey bootstrap + cache-less 429 throttle/retry)
#   patch-adguard-host-dns           (no args; points AdGuard upstream at 192.0.2.254)
#   patch-linux-reboot-wait         (no args; wait for SSH to drop after a Linux reboot)
#   patch-adws-wait                  (no args; wait for ADWS before default OU creation)
#   patch-dns-cache                  (no args; load DnsServer before Set-DnsServerCache)
#   patch-dns-server                 (no args; install the DNS Server role before forwarding)
#   patch-windows-static-ip          (no args; longer Windows async startup; netsh if it fails)
#   patch-windows-sysprep-netnative  (no args; drop .NET Native 2.2 only when installed)
#   patch-windows-sysprep-verify     (no args; retry Verify Sysprep after a WinRM reset)
#   patch-windows-fact-timeout       (no args; 60s per fact group on freshly booted VMs)
#   patch-router-single-clone        (no args; do not clone a second router; one VMID)
#   chocolatey-checksums on|off      (group_vars: ignore_chocolatey_checksums for every deploy)
#   ansible-speedups on|off          (systemd drop-in: pipelining and forks; no playbook edit)
#   win-async-timeout                (systemd drop-in: 120s Windows async startup for every task)
#   bridge-ageing <iface>            (set Linux/SDN bridge ageing_time to 0 / hub mode)
#   release-refs <repo>              (vX.Y.Z heads and tags on this clone's remote)
#   ludus-upgrade <version>          (GitLab package for that version, then --update)
#   ludus-upgrade-log                (upgrade unit state and the last log lines)
#   hotclone-status                  (pve-hotclone parts, recorded source, host check JSON)
#   hotclone-tags                    (latest compatible tag on the default repo; ok=no when git fails)
#   hotclone-tags tag <tag>          (that vX.Y.Z tag on the default repo, inside 0.2.x)
#   hotclone-tags signed             (HMAC line, then repo=, tag= lines, on stdin)
#   hotclone-install pinned <tag> <commit>  (default repo; commit must match a fresh ls-remote)
#   hotclone-install signed <tag>    (HMAC line, then repo=, commit=, tag= lines, on stdin)
#   hotclone-repair
#   hotclone-uninstall
#   hotclone-facts <rangeId>         (JSON: pool VMs, disks, NICs, storage, memory)
#   hotclone-target-probe <rangeId> <rangeNumber>
#   hotclone-clone-start <jobUuid> <srcRangeId> <tgtRangeId>  (plan draft JSON on stdin)
#   hotclone-clone-status <jobUuid> <offset>
#   hotclone-cleanup <tgtRangeId> <vmidCsv>                    (800000-899999 only)
#   hotclone-job-cleanup <uuid> <tgtRangeId>                   (only VMs that still match the job plan)
#   hotclone-guest-reboot <tgtRangeId> <vmid> <waitSeconds>
#   hotclone-guest-exec <tgtRangeId> <vmid> <sh|powershell> <timeoutSeconds>  (script on stdin)
#   hotclone-guest-addrs <tgtRangeId> <vmidCsv>
#   hotclone-dependents <vmidCsv>
#   hotclone-source-heal <srcRangeId>
#   hotclone-source-gc <vmidCsv>
#   hotclone-convert-efi <srcRangeId> <vmid> <storage>         (convert raw efidisk0 to qcow2 on file storage)
#   hotclone-ensure-storage-acl <hotclone> [storageId]         (grant PVEDatastoreUser to hotclone@pam on VM storage)
#   goad-clone-workspace <goadPath> <srcInstance> <dstInstance> <dstUser> <srcRangeId> <dstRangeId> <srcOctet> <dstOctet> <jobUuid>
#   goad-remove-workspace <goadPath> <instanceId> <jobUuid>
if [[ "$(id -u)" -ne 0 ]]; then
  echo "lux-host: must run as root via sudo" >&2
  exit 1
fi

