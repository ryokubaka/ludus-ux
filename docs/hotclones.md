# Hot Clones

**Hot Clones** let LUX deploy pre-built Ludus Blueprints and GOAD labs in about a minute by live-cloning running Proxmox VMs instead of provisioning every machine from scratch.

Hot Clones depend on **[pve-hotclone](https://github.com/ryokubaka/pve-hotclone)** installed on your Proxmox/Ludus host. Admins can check, install, repair, and uninstall `pve-hotclone` directly from LUX under **Settings → Host Tools** (`/settings?tab=host-tools`).

> **Measured deploy time:** In testing, a full deployment of **GOAD-Light with the `Win11-25H2` extension** took **2h 12m**, while a **Hot Clone** deployment of the same range completed in **12m**.

---

## Dependency: `pve-hotclone`

LUX does not clone VMs itself. It orchestrates **[pve-hotclone](https://github.com/ryokubaka/pve-hotclone)** on the Proxmox host over SSH through `/usr/local/sbin/lux-host` v19+ (directly as `root`, or via `sudo -n` for non-root SSH accounts). **Settings → Host Tools** manages both `lux-host` (status, version, update key, Sync/Reinstall) and `pve-hotclone`.

### Host requirements

- **Proxmox VE 9.x** with **QEMU 11** and the incoming-migration helper required by `pve-hotclone`
- **Single Proxmox node** (source and target VMs run on the same node)
- **VM disks on storage pve-hotclone 0.2.0 accepts:** directory, CIFS, or NFS with the `images` content type, LVM-thin, or thick LVM. Raw disks are cloned as well as qcow2. LVM clones use a temporary qcow2 overlay on a file storage (CIFS, NFS, or a directory that allows disk images), then move onto a native volume. EFI and TPM disks still have to be qcow2; during initial source readiness checks, LUX automatically converts raw `efidisk*` volumes on eligible source VMs to `qcow2` on an active file storage (avoiding disk-index collisions with other VM disks) and restarts the VM before marking the source ready. A directory store that only holds ISOs, such as the default `local`, is not a disk store.
- **QEMU guest agent** installed and enabled on every source VM
- **Supported guest OS types:** Linux (`l26`) and Windows (`win10`, `win11`, `w2k*`)
- **Not supported on ready source VMs:** TPM state, active VM snapshots, mounted CD-ROM/ISO media, or locked/template VMs (`qcow2` EFI disks emit a warning but remain cloneable). Converting an existing range is different: snapshots on that original range, including snapshots Ludus creates the first time testing mode is turned on, do not block conversion. Full clone copies current VM state onto the new source and leaves the original snapshots in place.

### Installing `pve-hotclone` from LUX

1. Open **Administration → Hot Clones** (`/admin/hotclones`). LUX automatically checks whether `pve-hotclone` is installed and ready on the host; when it is missing or needs repair, a banner links straight to **Settings → Host Tools**.
2. Open **Settings → Host Tools** (`/settings?tab=host-tools`).
3. Click **Install** when pve-hotclone is missing, or **Update** when an older official install (such as 0.1.0, or a pre-release 0.2.0) is already there. Host Tools shows the newest 0.2.x tag and the commit the host just resolved. Install and update look that tag up again and stop if it moved. A plugin installed from a custom repository is not replaced. A custom repository uses the same check and needs the lux-host update key.
4. If a Proxmox upgrade later drops the API registration, **Settings → Host Tools** reports **Needs repair** and offers one-click **Repair**.

Install, update, repair, and uninstall refuse to run while an Ansible deploy, Packer build, or Hot Clone job is active. Uninstall is also blocked while any Hot Clone source still exists. Update is allowed while sources exist: it replaces the plugin and leaves those sources in place.

---

## How Hot Clones work

### 1. Warm sources (`HC*` ranges)

A **Hot Clone source** is a running Ludus range kept warm on Proxmox so its memory and disk state can be cloned on demand:

- **Fresh source:** Deploying a new source from **Administration → Hot Clones** (Source type **Ludus Range** — either directly from a Blueprint or via **Deploy a new range** in the LUX range wizard — or **GOAD** via the GOAD wizard, as well as **Create Hot Clone** on **Blueprints** or **GOAD Management**) creates an `HC*` range (for example `HCBP…` for blueprints, `HCGM…` for GOAD-Mini, `HCGD…` for GOAD, `HCGL…` for GOAD-Light) owned by a dedicated `hotclone` Ludus user.
- **Converted source (`From Existing Range`):** Admins can pick **Source type → From Existing Range** to browse and convert any user's eligible deployed Ludus or GOAD range (including custom ranges, default user ranges, and prior Hot Clones — without needing to match a Blueprint) into a fresh, independent `HC*` source owned by `hotclone`. Ranges that are already Hot Clone sources stay in the picker as ineligible, with that reason. LUX runs upfront preflight checks (range state, testing mode, GOAD workspace linkage for GOAD ranges, optional Blueprint match when invoked from a Blueprint row, QEMU guest agent, TPM, mounted ISOs, OS type, VM naming/hostname rules, and target storage compatibility). Snapshots on the original range do not block conversion. The conversion job re-checks testing mode after it starts and again before cloning, and stops with that reason if testing mode was turned on after the job was queued. LUX then runs a 9-step durable conversion job: creates the fresh `HC*` range, writes adapted `range-config.yml`, full-clones VMs into non-band VMIDs (`100–799999`, migrating disks onto `pve-hotclone`-compatible storage when needed and never using linked/instant backing chains), starts each cloned VM after the copies finish, waits for that guest agent before starting the next, and resets a Windows VM once only after the first boot has had time to open the agent port, then cold-starts it once if the port is still closed, re-addresses guests, runs Ludus `network,assign-ip,dns-rewrites`, cleans up stale Windows network state, clones the GOAD workspace for GOAD ranges, sets `onboot`, and runs readiness checks. Any failure or cancellation rolls back the new `HC*` range while leaving the user's original range untouched.
- **Start on boot & protection:** Source VMs are marked `onboot=1` so they come back up after a Proxmox reboot. LUX blocks accidental range deletion, VM destruction, config edits, redeploys, and testing mode on active sources through the Ludus proxy and GOAD routes.
- **Publish & rebuild:** Only **Published** sources in the `ready` state are offered to non-admin users (at most one published source per blueprint or GOAD lab + extension set). **Rebuild** deploys a successor generation and transfers publication once ready without invalidating existing clones.
- **Sources from another LUX:** The source list is stored in each LUX database, but the ranges are on the Ludus server. **Administration → Hot Clones** shows source ranges it does not have yet under **Found on this Ludus server**: every `HC*` range that Ludus has assigned to `hotclone`. Source and conversion lists count running and total guests without the Ludus router. **Add** reads the config, VMs, and GOAD lab and extensions back from the server, checks readiness, and lists the source unpublished. It is matched to a blueprint only when exactly one blueprint gives the same config. Otherwise, and also when LUX cannot read every blueprint or there are more than 60, it is listed as a **Ludus Range**, which cannot be rebuilt from a blueprint. A GOAD range cannot be added when its workspace is missing, is named by two workspaces, or does not say that the lab install finished. Neither can a range that another user is also assigned to, nor a range with an ID typed by hand when neither a GOAD workspace nor a matching blueprint shows what built it. If another LUX is still installing an extension on a finished lab, wait for it before you add the range. LUX does not change start on boot for added VMs. Until a source is added, that LUX does not protect its range from deletion, redeploys, or config edits. Publishing, labels, and job history stay separate in each LUX, and **Delete** on an added source removes only that LUX's entry.
- **Safe deletion & GC:** Deleting a source is refused while any dependent clone still references its `qcow2` backing chain on disk. Once dependents are gone, LUX deletes the source range if it created it (never for a source added from another LUX) and garbage-collects leftover frozen `.hotclone-` backing layers.

### 2. Instant deploy pipeline

When a user deploys from a Hot Clone source, LUX runs an 11-step durable job in the background job runner (started from `src/instrumentation.ts`):

1. **Create / prepare target** — Creates the new Ludus range (or verifies ownership and backs up the existing range's config for rollback).
2. **Write range config** — Generates the target `range-config.yml` (remapping VM names, `10.<octet>.*` subnets, DNS servers, and any custom firewall rules while preserving guest hostnames).
3. **Check target network** — Verifies target pool, host memory headroom, and bridge/SDN presence. When overwriting an existing range that already has deployed VMs, LUX destroys those VMs first (via Ludus and, for any leftover Hot Clone band VMs, `pve-hotclone` cleanup) and rebuilds the range network if needed. Protected Hot Clone source ranges cannot be overwritten.
4. **Acquire source lock** — Re-checks source compatibility under a per-host FIFO lock and host `flock` (`/run/lock/lux-hotclone.lock`).
5. **Clone VMs** — Launches `pve-hotclone` as a detached `systemd-run` unit allocating target VMIDs in the `800000–899999` band with fresh `BC:24:11:*` MACs. Once Step 5 starts, LUX redirects to the new range's Dashboard where a live progress panel (with elapsed timer, step checklist, and SSE logs) stays visible across refreshes until completion.
6. **Reboot Linux VMs** — Reboots cloned Linux guests so NIC MACs match Proxmox config cleanly.
7. **Re-address guests** — Runs bounded guest-agent scripts inside target-pool VMs to move every clone off the source `10.<srcOctet>.*` subnet before Ludus runs.
8. **Ludus network deploy** — Verifies no target VM still reports a source IP, then runs Ludus `network,assign-ip,dns-rewrites`.
9. **Clean up Windows network** — Removes stale source-subnet addresses and refreshes DC DNS bindings on Windows clones.
10. **Copy GOAD workspace** *(GOAD sources)* — Clones the source GOAD workspace to a fresh instance owned by the deploying user, rewrites range metadata, and links the instance to the new range.
11. **Verify range** — Confirms target VMs are running and healthy. If the user selected extra GOAD extensions not included in the Hot Clone base, LUX queues a server-side GOAD `install_extension` task automatically.

If any step fails or is cancelled, LUX rolls back target VMs, cloned GOAD workspaces, and newly created ranges (or restores an existing range's backed-up config) while leaving the source range untouched. Because the host clone unit and SQLite job state outlive the container, restarting LUX resumes an in-flight job instead of repeating or abandoning it.

---

## Deploying from a Hot Clone

Published sources show **Hot Clone Ready** badges across LUX:

- **Deploy New Range → Hot Clone Ready** (`/range/new`) — Browse all ready Blueprint and GOAD sources with included VMs, RAM, VLANs, and extensions; pick a new range or overwrite an existing range owned by the effective user (with a confirmation warning when it has deployed VMs), add firewall rules, and optionally queue extra GOAD extensions.
- **Blueprints** (`/blueprints` and **Deploy New Range → From Blueprint**) — Apply and deploy directly from a matching ready source.
- **GOAD → Deploy New Instance** (`/goad/new`) — Clone an exact matching lab + extension set, or clone a ready base lab and automatically install extra selected extensions afterward.
- **Range Builder** (`/range/builder`) — Empty ranges offer Hot Clone deployment for ready Blueprints and GOAD labs (including base + extra extensions).

---

## Security & host trust model

- Non-root SSH accounts execute only fixed, argument-validated `lux-host` operations (`scripts/lux-host/lux-host`).
- `hotclone-install pinned` installs a `v0.2.x` tag from the default repository. `lux-host` resolves that tag with `git ls-remote` and refuses the install when the commit Host Tools showed no longer matches, or when the host cannot reach the repository. Custom sources use `hotclone-install signed`, which checks an HMAC-SHA256 signature against `/etc/lux-host.update-key` and then applies the same tag check. The UI cannot name an arbitrary commit for the helper to check out.
- Guest execution and cleanup operations for deploys restrict VMIDs to the `800000–899999` Hot Clone band inside the target range pool and can never reach source VMs. Source conversion uses dedicated `hotclone-source-*` operations scoped to an active, unfinalized conversion job UUID, non-band VMIDs (`100–799999`), and `HC*` target pools, then seals the job handle with `hotclone-source-finalize`.
- Non-admin users only see published sources they have permission to deploy, and source range IDs, configs, and host facts are never exposed to non-admins.
