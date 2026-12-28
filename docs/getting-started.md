# Getting started

## Requirements

| Requirement | Details |
|---|---|
| **Ludus server** | v2.x with API access on port 8080 (compatible through [**Ludus 2.3.5**](https://gitlab.com/badsectorlabs/ludus/-/releases)). Ludus 2.3.2+ defaults the range router to Debian 13. |
| **Docker + Docker Compose** | Any recent version (tested on Docker 24+) |
| **Network access** | Container must reach the Ludus server on ports 8080 (API) and 22 (SSH) |

**Optional** (for full functionality):

| Feature | Requires |
|---|---|
| GOAD lab management | [GOAD](https://github.com/Orange-Cyberdefense/GOAD) on the Ludus server + `python3.11-venv` + **`sudo`** (minimal Debian / Proxmox may not ship `sudo`; install with e.g. `apt install -y sudo` as root before using GOAD from LUX) |
| LudusHound | On the Ludus server: **`git`** (for one-click clone from LUX) and Packer templates used by generated YAML. A LUX admin can clone to `/opt/LudusHound` (or `LUDUSHOUND_PATH`), install Go when missing, build the binary, and install the Ansible collection from **Integrations → LudusHound**. Other users can deploy after that. Needs an existing Neo4j with SharpHound data (or FilesMap / Attack Path). |

## Verify Docker and Compose

Confirm the Docker CLI and Compose are on your **PATH** before running the quickstart script or starting the stack:

```bash
docker --version
docker compose version
```

If `docker compose` is not found, try the legacy standalone client:

```bash
docker-compose --version
```

If only `docker-compose` works, use `docker-compose up …` wherever these docs use `docker compose up …`.

| Environment | Notes |
|---|---|
| **Linux** | Install [Docker Engine](https://docs.docker.com/engine/install/) and the Compose V2 plugin (e.g. `docker-compose-plugin` on Debian/Ubuntu). If commands fail with permission errors, add your user to the `docker` group and sign in again. |
| **Windows (Git Bash + [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/))** | Start Docker Desktop. Under **Settings → General**, enable **Use Docker Compose V2**. Open a **new** Git Bash or IDE terminal after install so `docker` resolves (Docker adds its CLI directory to PATH). |

## Ludus API key in bashrc

Before installing LUX, add the `LUDUS_API_KEY` to `/root/.bashrc` and per-user `~/.bashrc` on the Ludus server. This is the API key used to authenticate to Ludus.

If you have not already added your root `LUDUS_API_KEY` to `/root/.bashrc` on your Ludus server:

```bash
ssh root@<ludus-server> "echo 'export LUDUS_API_KEY=<root-api-key>' >> /root/.bashrc"
```

For each Ludus user that should expose their API key to LUX over SSH:

```bash
ssh <admin-user>@<ludus-server> "echo 'export LUDUS_API_KEY=<user-api-key>' >> ~/.bashrc"
```

## Automated setup (recommended)

From a clone of this repo, with **Python 3**, **Docker**, **Docker Compose** (`docker compose` or `docker-compose` — see above), and (for option **1** below) **`scp`/`ssh`** available:

```bash
cd ludus-ux
bash scripts/quickstart.sh
```

> The script **exits early** if `docker` or docker compose is missing, with hints for Linux and Windows installation. It asks whether Ludus uses a self-signed certificate and, by default, sets `LUDUS_TLS_INSECURE=true` for Ludus, PocketBase, and Proxmox only. After the host key is authorized, it runs `chown` on `./ssh/id_rsa` to the `LUX_UID`:`LUX_GID` pair in `.env` (default 64532:64532) when that uid is not already a local account, because the container mount is read-only and the app no longer changes the key's owner.

## Manual setup

1. Clone and enter the repository

```bash
git clone <repo-url> ludus-ux && cd ludus-ux
cp .env.example .env
```

2. Edit `.env` from `.env.example`. **Required for a working stack:**

   | Variable | Purpose |
   |---|---|
   | `LUDUS_SSH_HOST` | Ludus server hostname or IP (SSH, GOAD, and default Ludus API URLs) |
   | `APP_SECRET` | Long random secret for session encryption (`openssl rand -hex 32`) |
   | `LUDUS_ROOT_API_KEY` | Ludus v2 root API key (admin users/ranges) — from `/opt/ludus/install/root-api-key` on the server |
   | Host SSH | Private key under `SSH_KEY_PATH` (default `./ssh/id_rsa`) **or** `PROXMOX_SSH_PASSWORD`, for `PROXMOX_SSH_USER`. The key must be readable by container uid `LUX_UID` (default **64532**). See [SSH and authentication](ssh-and-auth.md). In-browser noVNC uses the logged-in user's PAM password separately. |
   | `LUDUS_TLS_INSECURE` | Set `true` when Ludus or Proxmox uses a self-signed certificate. Only those hosts skip verification. When the key is missing, certificates are verified. |

> As of **0.9.5**, the `PROXMOX_SSH_PASSWORD` value saved through Settings is encrypted in SQLite with `APP_SECRET`. Environment variables are still environment variables; protect `.env`, backups, and Docker host access accordingly.

3. **Host SSH private key: from the Ludus server onto the LUX host**

   Privileged operations (admin API tunnel, `pvesh`, password changes, etc.) use **host SSH** (`PROXMOX_SSH_USER`) to the **same** machine Ludus runs on (the Proxmox host). Quickstart, and individual action **2**, ask whether that account is root or a non-root user. Root setup copies and authorizes root's key. A non-root user gets that same key setup, then [lux-host](ssh-and-auth.md#lux-host): a root-owned helper at `/usr/local/sbin/lux-host`, with passwordless sudo for that path only. Settings → Auth can bootstrap the sudoers rule while configuring SSH, and Settings → Host Tools manages ongoing `lux-host` status, updates, and the update key for both root and non-root accounts. The **private key normally originates on that Ludus server** — you **copy it off the server** and place it on the machine where you run Docker (the LUX host).

   - **`SSH_KEY_PATH`** (in `docker-compose.yml`, overridable via `.env`) is the **host** directory that is bind-mounted to **`/app/ssh`** in the container. Default: **`./ssh`** next to the `docker-compose.yml`.
     - Put the key in `./ssh` as a **normal file**, e.g. **`./ssh/id_rsa`**.
   - **`PROXMOX_SSH_KEY_PATH`** in `.env` is the path **inside** the container (default **`/app/ssh/id_rsa`**) and should match that filename.

   **If the key “is there” but LUX cannot read it:** use **Settings → Test host SSH & admin API** and inspect **SSH key probe**

   Copy **`PROXMOX_SSH_USER`’s** private key into that directory. sshd must trust the matching public key in **that account’s** `authorized_keys` ([SSH and authentication](ssh-and-auth.md)).

   - **`PROXMOX_SSH_USER` is root:** private key **`/root/.ssh/id_rsa`**, `authorized_keys` **`/root/.ssh/authorized_keys`**.
   - **Account is not root:** both files are in that user’s home. For user `ludus`, that is **`/home/ludus/.ssh/id_rsa`** and **`/home/ludus/.ssh/authorized_keys`**. Privileged host commands then go through [lux-host](ssh-and-auth.md#lux-host).

   Create the mount directory, copy **one** of those keys, and restrict the file:

```bash
mkdir -p ssh
chmod 755 ssh
```

   Root:

```bash
scp -P 22 root@<ludus-host>:/root/.ssh/id_rsa ssh/id_rsa
chmod 600 ssh/id_rsa
```

   Not root (example user `ludus`):

```bash
scp -P 22 ludus@<ludus-host>:/home/ludus/.ssh/id_rsa ssh/id_rsa
chmod 600 ssh/id_rsa
```

   `./ssh` is mounted read-only. The container runs as `LUX_UID`:`LUX_GID` from `.env` (default **64532**:**64532**) and does not change the key's owner. After the copy, if `getent passwd 64532` prints nothing:

```bash
sudo chown 64532:64532 ssh/id_rsa
```

   Use the uid and gid from `.env` in that command. Quickstart does this after it has used the key to install the public half. If that uid is already an account on the LUX host, do not give it the key. Set another `LUX_UID` and `LUX_GID` in `.env` and rebuild with `docker compose up -d --build`.

4. (Optional) Add your own TLS cert + key for the **nginx** edge proxy: place `cert.pem` and `key.pem` in **`docker/nginx/certificates/`** before the first start. If missing, the nginx container generates a self-signed pair on first boot:

```bash
mkdir -p docker/nginx/certificates
cp <path-to-your-cert.pem> docker/nginx/certificates/cert.pem
cp <path-to-your-key.pem> docker/nginx/certificates/key.pem
chmod 644 docker/nginx/certificates/cert.pem
chmod 600 docker/nginx/certificates/key.pem
```

If you previously used the repo-root **`certificates/`** directory, move those files into **`docker/nginx/certificates/`**.

5. Confirm Docker and Compose (same checks the quickstart script performs):

```bash
docker --version
docker compose version
```

6. Start the stack (nginx on **:443**, app on internal HTTP only):

```bash
docker compose up -d --build
# https://localhost   (port 443 — expected self-signed cert warning if using generated certs)
```

7. Log in with your Ludus user’s **SSH username and password** (the person using LUX, not the host root account). LUX stores that password in the encrypted session for per-user GOAD and console tickets (in-browser noVNC and `.vv` downloads). The UI reads `LUDUS_API_KEY` from `~/.bashrc` on the Ludus server when possible. Host writes (templates, `pvesh`, password changes) use `PROXMOX_SSH_USER` separately. That account can be any user; if it is not root, it needs [lux-host](ssh-and-auth.md#lux-host).

> **GOAD prerequisite:** If you plan to use GOAD lab deployments, the GOAD repository must be present on your Ludus server along with the Python venv package:
> ```bash
> git clone https://github.com/Orange-Cyberdefense/GOAD.git /opt/GOAD
> apt install python3.11-venv
> ```

## Upgrade and downgrade

Use this when you already have a **git clone** of the repo on the Docker host. The helper script talks to **whatever remote your clone uses** (`origin` if present, otherwise the first remote)—GitHub, GitLab, or any other URL.

**What it does**

1. Quiet `git fetch` from your remote (`--prune --tags`).
2. Lists **active branches** and **release tags** from the remote (`git ls-remote`).
3. You pick a branch or tag (interactive menu), **or** pass the name as the first argument (e.g. `main`, `v1.0.1`).
4. Checks out the branch (reset to remote tip) **or** the tag (detached HEAD). Local commits on a branch are discarded—stash first if needed.
5. Runs `docker compose up -d --build` (or `docker-compose` if that is what you use).

**Requirements:** `git`, `docker`, and Docker Compose on `PATH`.

**Upgrading from 1.4.5 or earlier to 1.5.0**

- `LUDUS_TLS_INSECURE`: before 1.5.0 a `.env` without this key skipped certificate checks for Ludus, PocketBase, and Proxmox. It now verifies them. If Ludus still uses its default self-signed certificate, add `LUDUS_TLS_INSECURE=true` to `.env` and run `docker compose up -d`. Until then, login reports that the key is not set.
- SSH key owner: the image user moved from uid 1001 to `LUX_UID` (default 64532). A key that user cannot read is copied at start into an in-memory `/run/lux-ssh`, so key auth keeps working and the host file is not changed. To use the mounted file directly, `chown` it to `LUX_UID`:`LUX_GID` as in step 3 of the install.

**Upgrading from 1.7.5 or earlier with a signing key or the SSH fallback**

The first switch to 1.8.0 is run by the scripts of the version you have installed. On the Docker socket path that works, and nothing extra is needed. Do that one switch by hand in either of these cases:

- You want the tag's signature checked. 1.7.5 does not pass `LUX_UPGRADE_TRUSTED_KEY` to the app, and its script takes a branch that has the tag's name without checking anything.
- The app has no Docker socket. The script 1.7.5 sends over SSH is incomplete and stops before it changes the checkout.

Run this on the Docker host as the account that owns the clone. Get the public key and its fingerprint from somewhere other than this repository.

```bash
cd ludus-ux
tag=v1.8.0
git fetch origin "refs/tags/$tag:refs/tags/$tag"

export GNUPGHOME="$(mktemp -d)"        # a keyring with only this key in it
gpg --import /path/to/lux-release.asc
gpg --list-keys                        # compare the whole fingerprint
git -c gpg.program=gpg verify-tag "$tag"
git cat-file tag "$tag" | head -n 3    # "tag v1.8.0", and the commit it names
unset GNUPGHOME
```

Continue only if `gpg` prints `Good signature`, the fingerprint is the one you expect, and the `tag` line has the name you asked for. gpg also warns that the key is not certified, because the keyring is new. Skip the key steps if you do not pin one.

```bash
git checkout --detach "$(git rev-parse "refs/tags/$tag^{commit}")"
git status --short                     # must print nothing; remove leftovers first
docker compose up -d --build
```

If Git reports `Permission denied`, an earlier in-app switch ran as root. Take back the files Git tracks, then repeat the checkout:

```bash
sudo chown -R "$(id -un)" .git
{ printf '.\0'; git ls-tree -rtz --name-only HEAD; } | sudo xargs -0 chown -h "$(id -un)"
```

To keep the check for later in-app switches, set `LUX_UPGRADE_TRUSTED_KEY` in `.env` before the `docker compose` step.

**Run the script**

```bash
cd ludus-ux
bash scripts/upgrade.sh
```

Non-interactive (examples):

```bash
bash scripts/upgrade.sh main
bash scripts/upgrade.sh v1.0.1
```

Persistent data (`./data`, `./ssh`, `./docker/nginx/certificates`, `.env`) are on the host unchanged; SQLite settings and uploads survive the rebuild. Read release notes in [`CHANGELOG.md`](../CHANGELOG.md) before major jumps—database migrations are forward-compatible when noted there; **downgrading** to an older branch may not be supported if schema or env expectations changed.

`LUX_UPGRADE_YES=1` skips the dirty-tree prompt and discards uncommitted changes. The in-app switch sets that variable and runs the script in the background so the UI can restart.

### From Settings → About

An admin can upgrade or downgrade without a shell. The page lists `vX.Y.Z` tags and branches from the git remote of this install's clone (a GitHub fork, GitLab, or whatever `origin` points at). A tag is a published release. A `vX.Y.Z` branch with no tag of the same name is marked **Unpublished**. Links open that remote. A newer **stable** tag shows an update banner (pre-releases and unpublished branches are listed, and they do not drive the banner). The switch checks the name out on that same remote.

The switch uses the local Docker daemon. Compose mounts `/var/run/docker.sock` into the app container. The app starts a one-shot container that enters the host namespaces and starts the upgrade script with `systemd-run`, so the switch keeps running after that container exits. The host needs `systemd-run`. That path does not use the Proxmox SSH key. SSH is only a fallback when the socket is not mounted. Both paths run the upgrade script built into the running LUX image from a private temporary file, not the copy in the checkout. The SSH fallback sends it with an HMAC-SHA256 from the lux-host update key. `lux-host` checks the HMAC against `/etc/lux-host.update-key`, writes the script to a root-owned temp file, and starts that file with `systemd-run`. It refuses an unsigned script and a checkout copy of `scripts/upgrade.sh` that the SSH user can write. The key is created by the one-time Settings lux-host install, or by quickstart when it installs the helper. Without that key, About does not offer the SSH fallback. The Docker socket path does not need the key. The repo path is `LUX_REPO_PATH` when set, otherwise the Compose project directory from `docker inspect ludus-ux`.

Git runs as the account that owns the clone, never as root. Files in `.git`, and files in the current commit that an older release left owned by root, are given back to that account first. Untracked files are not touched. If root cannot act as the owner because the host has neither `runuser` nor `setpriv` (both are in util-linux), About says so and the switch does not start. Docker Desktop is the exception, because the owner it shows for shared files is not a real account. LUX recognises it by the clone's path: under `/run/desktop/mnt/host/` or `/host_mnt/`, or under `/mnt/<drive letter>/` when `/proc/mounts` lists that drive as `9p` or `drvfs`.

Docker still builds and starts the clone's `docker-compose.yml` and `Dockerfile` as root. Whoever can write the clone can therefore control what runs on the Docker host at the next rebuild. A signing key checks what is checked out, not later edits. Give write access to the clone only to people you trust with root on that host.

Every upgrade and downgrade asks you to confirm first. The dialog covers the host checkout, image rebuild, UI restart, and that `./data`, `./ssh`, and `.env` stay on the host. A downgrade also warns that an older release may not understand settings or schema written by a newer version. A target older than v1.4.0 adds a required acknowledgement: that release has no Releases panel and no in-app upgrade or downgrade, so later changes use `bash scripts/upgrade.sh` on the host.

### Ludus, from Settings → About

The same page lists Ludus on the left. Each release row includes that release's notes. The version this install is running stays in release order, open, and marked. The version is the one the Ludus API reports, and the list is the [GitLab releases](https://gitlab.com/badsectorlabs/ludus/-/releases). An admin can upgrade to a newer stable release. LUX downloads `ludus-server-<version>`, checks it against the `ludus-server` line in `ludus_<version>_checksums.txt`, and runs that copy with `--update`. The installed binary cannot update itself. The upgrade refuses to start while Ansible or Packer is running, and while another install or upgrade is already running. The Ludus API drops until the service is back. LUX stays up, and the dashboard version refreshes on its own. This does not downgrade Ludus.

## Quick SSH sanity check

With the stack up and `./ssh/id_rsa` readable in the container:

- Open **Settings** and run the Ludus / SSH connectivity checks.
- Hit an admin endpoint that uses `pvesh` (e.g. **Shared services**) — it uses SSH with the same auth resolution as GOAD. Console downloads use your login password, not that key.

For deeper SSH, console, and key troubleshooting, see [SSH and authentication](ssh-and-auth.md).
