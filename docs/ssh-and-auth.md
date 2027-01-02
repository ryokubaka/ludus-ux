# SSH and authentication

## Host SSH vs session

| Mechanism | What it’s for |
|---|---|
| **`PROXMOX_SSH_USER` + password or key** (`PROXMOX_SSH_KEY_PATH`, default `/app/ssh/id_rsa`) | Server-side SSH for the admin tunnel, `pvesh`, template install, `chown` under `/opt/ludus`, `chpasswd`, and API keys in `~/.bashrc`. Any account can do this. Root runs those commands directly. Any other account runs them through [lux-host](#lux-host). A normal Ludus login, with neither root nor lux-host, is not enough. **Key auth is the recommended default** on hardened Proxmox hosts. |
| **User password stored in session (login)** | Per-user GOAD and console tickets (in-browser noVNC and SPICE / VNC `.vv`). Consoles use this password with the logged-in user's `proxmoxUsername@pam` against the Proxmox HTTP API on port 8006. |

Optional: `PROXMOX_SSH_KEY_PASSPHRASE` for encrypted SSH keys.

LUX keeps a few host SSH connections open and reuses them for commands from the same account and credential. An idle connection closes after a minute, and none is reused after 10 minutes. Changing the SSH settings, changing a password through LUX, or forgetting a host key closes them at once. **Test host SSH & admin API** and the lux-host install always sign in on a new connection. If a connection drops while a command may be running, LUX reports the error and does not run the command again unless it only reads.

## Console authentication

noVNC and `.vv` downloads use the logged-in LUX user's PAM identity instead of `PROXMOX_SSH_USER`.

Both use the Proxmox HTTP API on `https://<LUDUS_SSH_HOST>:8006`. LUX logs in as the current LUX user's Ludus `proxmoxUsername@pam` using the password captured during LUX login, then requests that VM's console ticket. Proxmox applies that user's VM permissions. A host SSH key cannot request this ticket.

Green **Settings → Test host SSH & admin API** results do not prove a console will work. That test validates host SSH and the Ludus admin API, not the user's Proxmox PAM login on port 8006.

VMs mapped into a cyber training exercise are the exception. LUX brokers their consoles with the exercise service Proxmox credential (a scoped API token in `LUX_EXERCISE_PROXMOX_TOKEN`, or a password in `LUX_EXERCISE_PROXMOX_*` falling back to `PROXMOX_SSH_USER` / `PROXMOX_SSH_PASSWORD`; see [Environment](environment.md#cyber-training-exercise)) after checking the caller's cell and slot. White-cell consoles are view-only: the WebSocket proxy drops keyboard, pointer, clipboard, and resize frames, and SPICE / `.vv` is limited to LUX admins.

Exercise accounts sign in at `/login/exercise` with a separate cookie that only routes of their own exercise and the brokered console accept. Every other LUX route treats them as signed out.

If a console fails with `Proxmox login failed (HTTP 401)`:

- Confirm the user can log in to Proxmox as `proxmoxUsername@pam` with the same password they used for LUX.
- Confirm Ludus has the expected `proxmoxUsername` for that user.
- Confirm `LUDUS_SSH_HOST` points at the Proxmox node or cluster endpoint serving port 8006.
- If an admin is using LUX impersonation, the console still uses the admin's own PAM credentials, not the impersonated user's password. That admin must have Proxmox permission to access the target VM.
- Host SSH key auth can be fully working while a console fails, because Proxmox's HTTP ticket endpoint does not accept SSH keys.

## Admin API URL (`LUDUS_ADMIN_URL`)

- **Unset (recommended):** at startup LUX tries `https://<LUDUS_SSH_HOST>:8081` from the container. If that port accepts a connection, LUX uses it. If it does not, LUX uses its SSH tunnel. How LUX re-checks the port and follows a changed SSH host is in [`LUDUS_ADMIN_URL`](environment.md).
- **SSH tunnel:** a default Ludus install listens on `127.0.0.1:8081` only. LUX forwards `127.0.0.1:18081` in the container to that port over host SSH, so the admin URL is `https://127.0.0.1:18081`. `https://127.0.0.1:8081` and `https://localhost:8081` mean the same tunnel. It signs in with the host SSH account from **Settings**, or `PROXMOX_SSH_USER` in `.env` when none is saved, and uses a changed account at once. If no host SSH was configured when LUX started, restart LUX after you add it. The tunnel does not need root.
- **Set to any other URL:** it is used as written. `https://<host>:8081` works only when that port accepts connections from the container.
- **Settings → Admin API URL** is persisted in SQLite and overrides the value from the environment until you change it again.

## Host private key for `PROXMOX_SSH_USER`

Copying that account’s private key off the Ludus server is only half of SSH key authentication:

- **LUX (client)** needs the **private** key file (`id_rsa`), placed at `./ssh/id_rsa`. The directory is mounted read-only. After Quickstart has authorized the public key, it runs `chown` on that file to the `LUX_UID`:`LUX_GID` pair in `.env` (default `64532:64532`) when that uid is not already a host account. A manual copy needs the same `chown`. Without it, the container entrypoint copies the key into an in-memory `/run/lux-ssh` that only the app user can read, and leaves the host file as it is. Changing the pair needs `docker compose up -d --build`.
- **sshd on the Ludus server** needs the matching **public** key in **that account’s** `authorized_keys`.

| `PROXMOX_SSH_USER` | Private key on the server | `authorized_keys` |
|---|---|---|
| `root` | `/root/.ssh/id_rsa` | `/root/.ssh/authorized_keys` |
| not root (example `ludus`) | `/home/ludus/.ssh/id_rsa` | `/home/ludus/.ssh/authorized_keys` |

That private key is often used for **outgoing** SSH (for example git). Its public half is **not** automatically trusted for **incoming** logins as the same account. If that line is missing, you will see “All configured authentication methods failed” even though the key file is correct.

**A mismatch can also block login.** The deploy-log clock probes the host every 2 s. When `PROXMOX_SSH_USER` does not accept the mounted key (for example, the key belongs to `root` but Settings names `adminuser`), every probe is an auth failure. OpenSSH 10 penalizes the source address for failures and then refuses new connections from the LUX container with `Not allowed at this time`, including the SSH password login. LUX backs the probe off after a failure (up to 60 s), but the account and the key still have to match.

**One-time fix on the Ludus server** — run as `PROXMOX_SSH_USER` and append this keypair’s **public** line. When the account is root, `$HOME` is `/root` and the file is `/root/.ssh/authorized_keys`. When it is not, `$HOME` is that user’s home (`/home/ludus/.ssh/authorized_keys` for user `ludus`):

```bash
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
if [ -f "$HOME/.ssh/id_rsa.pub" ]; then
  cat "$HOME/.ssh/id_rsa.pub" >> "$HOME/.ssh/authorized_keys"
else
  ssh-keygen -y -f "$HOME/.ssh/id_rsa" >> "$HOME/.ssh/authorized_keys"
fi
chmod 600 "$HOME/.ssh/authorized_keys"
```

Then restart LUX’s container and run **Settings → Test host SSH & admin API**.

When the account is not root, privileged host commands need [lux-host](#lux-host).

## lux-host

LUX used to require `PROXMOX_SSH_USER=root` because template installs, `chown`, `pvesh`, `qm`, password changes, and `~/.bashrc` updates run as root on the Ludus host. **lux-host** is the replacement: a small root-owned program at `/usr/local/sbin/lux-host`. Passwordless sudo is granted for that path only. The program does not run a caller-supplied root shell. It accepts one named operation and checks every argument. A LUX admin whose host account is not root runs another Linux user's command through `run-as-user`: the username is an argument, and the script is on stdin. `run-as-user` and `chpasswd` refuse root, the `ludus` account, uids below 1000, and members of a group that leads to root, such as `sudo`, `wheel`, `docker`, `adm`, `disk`, or `libvirt`. Template API keys are passed on stdin, not on the command line. Other users run with their own SSH credentials and cannot switch accounts. The operations are listed at the top of `scripts/lux-host/lux-host`. `guest-ansible` runs one confirmed LUXAI command against one inventory host as a playbook task. The API key and the script stay on stdin.

The first SSH host key seen for the configured host and port is stored in SQLite. A later connection with a different key is rejected, and the error names the host, the stored fingerprint, and the one presented.

When the Ludus host was rebuilt or its key was rotated, confirm the new fingerprint on the host (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`), then forget the stored key under **Settings → Auth → Stored SSH host keys**. The next connection stores the new key. Only an admin can see or forget stored keys.

To require one key instead, set `LUX_SSH_HOST_KEY` in `.env`. Any of these work:

- The fingerprint exactly as `ssh-keygen -lf` prints it, for example `SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s`. A trailing `=` is also accepted.
- The public key line, for example the contents of `/etc/ssh/ssh_host_ed25519_key.pub`.
- A `known_hosts` line for the host.

A pin that is none of these refuses every SSH connection, and the app log says so once.

```
Cmnd_Alias LUX_HOST = /usr/local/sbin/lux-host
Defaults!LUX_HOST !use_pty
<user> ALL=(root) NOPASSWD: LUX_HOST
```

`sudo apt`, `sudo bash`, and every other command still ask for a password. Non-root accounts run the helper through `sudo -n /usr/local/sbin/lux-host`. Root runs `/usr/local/sbin/lux-host` directly for fixed host operations (no sudoers rule is needed), and LUX syncs the helper binary automatically for root.

**LudusHound operations (`lux-host` v20+):** `ludushound-repo <path>` clones the official repository or fast-forwards an existing clone, and `ludushound-build <path>` builds the binary. The path must be under `/opt` and outside `/opt/ludus`. Git and Go run as the account that owns the clone, not as root in a folder another user controls. The Ansible collection is installed through the Ludus API with the user's own key. When an admin impersonates a user, LudusHound runs as that user through `run-as-user`.

**Hot Clone operations (`lux-host` v19+):** `lux-host` exposes fixed, argument-validated operations for `pve-hotclone` plugin management (`hotclone-status`, `hotclone-install`, `hotclone-repair`, `hotclone-uninstall`), source/target inspection (`hotclone-facts`, `hotclone-target-probe`, `hotclone-dependents`, `hotclone-onboot`, `hotclone-source-heal`, `hotclone-source-gc`), detached instant cloning and cleanup (`hotclone-clone-start`, `hotclone-clone-status`, `hotclone-cleanup`, and since v20 `hotclone-job-cleanup`, which removes only VMs that still match that job's own plan), source-conversion full-clone operations (`hotclone-source-clone-start`, `hotclone-source-cleanup`, `hotclone-source-guest-exec`, `hotclone-source-guest-addrs`, `hotclone-source-finalize`), target-pool-only guest agent execution (`hotclone-guest-exec`, `hotclone-guest-addrs`), and GOAD workspace cloning (`goad-clone-workspace`, `goad-remove-workspace`). `hotclone-tags` reads `v0.2.x` tags with `git ls-remote` (`v0.2.0` inclusive, `v0.3.0` exclusive). `hotclone-install pinned <tag> <commit>` installs that tag from the default repository only when a fresh lookup still returns `<commit>`. `hotclone-install signed` verifies an HMAC-SHA256 signature made with `/etc/lux-host.update-key` and then applies the same check to a custom https repository. A failed lookup does not install. Deploy cleanup and guest-agent ops restrict VMIDs to the `800000–899999` Hot Clone band inside the target range pool; source conversion ops restrict VMIDs to `100–799999` inside an `HC*` target pool bound to an active, unfinalized conversion job UUID.

Install or maintain `lux-host` in any of these ways:

- **Quickstart** asks whether host SSH is root or a non-root user, then copies and authorizes that account's key. A non-root user is offered lux-host after the key step. The same choice is individual action **2** (`bash scripts/quickstart.sh --menu`).
- **Settings → Auth → Install lux-host sudo rule** bootstraps a non-root SSH account before saving Settings. It uses the current form draft, writes `/usr/local/sbin/lux-host` (mode 755), `/etc/sudoers.d/lux-host` (mode 440), and `/etc/lux-host.update-key` (root, mode 0600), and immediately re-runs **Test host SSH & admin API**. The dialog asks you to pick one path. **Run as root** is a single command to paste into a root shell (helper and the same sudoers rules as the automatic install, without `/etc/lux-host.update-key`). **Root SSH password** is for an `sshd` that allows root login: LUX logs in as root, writes the same files plus the update key, and does not save that password.
- **Settings → Host Tools** (`/settings?tab=host-tools`) shows live `lux-host` status, installed vs. bundled version, and `/etc/lux-host.update-key` status against your saved SSH settings, with **Check**, **Sync**, and **Install / Reinstall** actions. For `root` SSH accounts (or accounts with passwordless `sudo`), **Sync** installs or updates `/usr/local/sbin/lux-host` and `/etc/lux-host.update-key` directly without a sudoers rule or root password prompt. For non-root accounts, **Sync** runs `self-update` when the update key is in place, and **Install / Reinstall** opens the setup dialog.
- **Automatic updates:** once `/etc/lux-host.update-key` is stored (encrypted in SQLite and never shown), LUX compares the host copy with the copy shipped in this build and updates it on its own, as root, with passwordless `sudo`, or through the helper's `self-update` operation. The new script is written to a temp file and then passed to `self-update`, because current sudo does not deliver an SSH pipe to the helper. `self-update`, custom `pve-hotclone` sources, and the SSH version-switch fallback accept signed input only when the HMAC-SHA256 matches that key. The Docker socket switch does not need the key.
- **By hand, from this repo:** the files are in `scripts/lux-host/`. The Settings **Run as root** command is that install in one paste. It does not write the update key. The root-password install (or **Sync** for a `root` SSH account in **Settings → Host Tools**) is what sets up the update key.

The credential test fails when the account is not root and cannot run the helper, or cannot write the Packer directory.

## Other SSH key notes

- Prefer a keypair that exists only for LUX. Generate it on the workstation (`ssh-keygen`), append the **`.pub`** line to that account’s `authorized_keys` (`/root/.ssh/authorized_keys` for root, `/home/<user>/.ssh/authorized_keys` otherwise), and mount only the private key at `./ssh/id_rsa`.
- The image has **no `ssh` CLI** — use **Settings → Test host SSH & admin API**, not `docker exec … ssh`.
- Use **OpenSSH PEM** keys (`id_rsa` / `id_ed25519`), not PuTTY **`.ppk`**.
- **CRLF** in the key file is normalized when LUX loads the key; **`dos2unix ./ssh/id_rsa`** on the host is still safe if you hit parse errors.
