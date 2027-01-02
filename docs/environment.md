# Environment variables

All configuration is in `.env`. See [`.env.example`](../.env.example) for the full list with descriptions.

## Core settings

| Variable | Description | Default |
|---|---|---|
| `LUDUS_SSH_HOST` | Ludus server hostname or IP | — |
| `LUDUS_SSH_PORT` | SSH port | `22` |
| `LUDUS_SERVER_IP` | Optional IP when `LUDUS_SSH_HOST` is not resolvable inside the container | — |
| `LUDUS_URL` | Ludus API URL (port **8080**) | Compose default: `https://` + `LUDUS_SSH_HOST` + `:8080`; override in `.env` if needed |
| `APP_SECRET` | Session encryption key (32+ chars). Also encrypts sensitive Settings values stored in SQLite, including `proxmoxSshPassword`; after a change LUX cannot read those values. It keeps them, so putting the old secret back restores them. Otherwise enter them again in Settings. | — |
| `SESSION_MAX_AGE_HOURS` | Session cookie lifetime in hours, capped at 8. A non-numeric or non-positive value falls back to the cap. | `8` |

## Docker Compose (host → container)

| Variable | Description | Default |
|---|---|---|
| `SSH_KEY_PATH` | **Host** directory for the `PROXMOX_SSH_USER` private key copied from the Ludus server. Mounted **read-only** at **`/app/ssh`**. A key `LUX_UID` cannot read is copied at start to an in-memory `/run/lux-ssh`, see [Persistent data](persistent-data.md). Who that account is: [SSH and authentication](ssh-and-auth.md). | `./ssh` |
| `LUX_UID` | Image user id. Passed into the Dockerfile as a build arg. Use a uid that `getent passwd` does not list on this host. A change applies on the next `docker compose up -d --build`. | `64532` |
| `LUX_GID` | Image group id. Passed into the Dockerfile as a build arg, same rebuild rule as `LUX_UID`. | `64532` |
| `DATA_DIR` | **Host** directory for SQLite, uploads, GOAD task logs (`/app/data` in the container). A 9p or network mount (WSL `/mnt/e`) cannot lock SQLite’s WAL file, so LUX uses a rollback journal there. `LUX_SQLITE_JOURNAL=wal` or `delete` overrides that. | `./data` |
| `LUX_REPO_PATH` | Optional override for the host git clone used by Settings → About. LUX auto-detects the Compose project directory and the host path of the `./data` → `/app/data` bind mount when the Docker socket is mounted. | unset |
| `GITHUB_TOKEN` / `LUX_GITHUB_TOKEN` | Optional GitHub PAT. Used only when this clone's remote is GitHub, to attach release notes. The version list itself comes from `git ls-remote` on that remote. | unset |
| `DOCKER_SOCKET_PATH` | Path to the host Docker socket inside the app container. Used by Settings → About to switch releases and to find this container's image. | `/var/run/docker.sock` |
| `LUX_HOST_EXEC_IMAGE` | Image used to run host commands with `nsenter` when the running container's image cannot be resolved from the Docker socket. It must include `nsenter`. | this container's image |
| `LUX_DOCKER_API_VERSION` | Docker Engine API version for socket calls (`v1.43` if no `v` prefix). Raise it only if the host daemon refuses the default. | `v1.43` |

## Admin / user management

| Variable | Description |
|---|---|
| `LUDUS_ADMIN_URL` | Admin API base URL. Leave it unset for most installs. At startup LUX uses `https://` + `LUDUS_SSH_HOST` + `:8081` when that port answers from the container. Otherwise it uses `https://127.0.0.1:18081`, the SSH tunnel it opens to the server's `127.0.0.1:8081`, because a default Ludus install binds 8081 to 127.0.0.1. The tunnel needs working host SSH, from **Settings** or `.env`. A URL you set here is used as written, except `https://127.0.0.1:8081` and `https://localhost:8081`, which also mean the tunnel. If 8081 did not answer at startup, LUX checks the current SSH host from Settings and discards results for a previous host. Changing the SSH host also invalidates a previously detected direct URL. LUX uses the tunnel for the new host when available, or its port 8081 without SSH. It keeps checking until the host has been up for about 5 minutes. |
| `LUDUS_ROOT_API_KEY` | Root API key (from `<LUDUS_INSTALL_PATH>/install/root-api-key` on the server). A key saved in **Settings** is used instead, and the page says so when the two differ. |
| `PROXMOX_SSH_USER` | SSH account for server-side host commands. Root (runs `/usr/local/sbin/lux-host` directly), or any other user who can run `sudo -n /usr/local/sbin/lux-host`. That helper is the only passwordless sudo command. Quickstart, Settings → Auth, or Settings → Host Tools can install and maintain it. Not the LUX login user unless that account can elevate. See [lux-host](ssh-and-auth.md#lux-host). |
| `PROXMOX_SSH_PASSWORD` | Optional for server-side host SSH if using key auth. It belongs to `PROXMOX_SSH_USER`: when **Settings** names another account, enter that account's password there too. In-browser noVNC and SPICE / VNC `.vv` downloads use the logged-in user's PAM password from the LUX session, not this key. |
| `PROXMOX_SSH_KEY_PATH` | Private key path **inside** the container; must match the file under `SSH_KEY_PATH` on the host (default `/app/ssh/id_rsa`) |
| `PROXMOX_SSH_KEY_PASSPHRASE` | Optional passphrase for the key |
| `LUX_LUDUS_BLUEPRINT_OPERATOR_API_KEY` | Fallback for the blueprint operator API key when Settings has none. Used for global blueprint installs that run as the operator. |

## Cyber training exercise

Turn the module on with `ENABLE_EXERCISE` (see below). LUX brokers exercise ranges with these credentials, so cell users need no Ludus or Proxmox rights on them. Set `LUX_EXERCISE_API_KEY` to the key of a dedicated Ludus admin account. Without it, exercise ranges belong to whichever admin last signed in, and background grading and deploy tracking stop if that key is revoked. Exercise consoles and grading also need a Proxmox API token or password, even when host SSH uses a key.

| Variable | Description | Default |
|---|---|---|
| `LUX_EXERCISE_API_KEY` | Ludus API key used to list and power exercise VMs and to create, deploy, snapshot, reset, power off, and destroy slot ranges. | The key of the last admin who signed in, then the signed-in admin's key. A `ROOT.` key is skipped because Ludus does not accept it for ranges |
| `LUX_EXERCISE_PROXMOX_HOST` | Proxmox host for brokered exercise consoles, QEMU guest-agent grading checks, and the Caldera guest-agent relay. | `LUDUS_SSH_HOST` |
| `LUX_EXERCISE_PROXMOX_TOKEN` | Proxmox API token as `user@pve!tokenid=secret`. Takes precedence over the user and password below. LUX uses it only on VMs in the Proxmox pool of an exercise range. | None |
| `LUX_EXERCISE_PROXMOX_USER` | PAM user for that Proxmox HTTP API login. | `PROXMOX_SSH_USER` (`root`) |
| `LUX_EXERCISE_PROXMOX_PASSWORD` | Password for that user when no token is set. An SSH key cannot replace either. | `PROXMOX_SSH_PASSWORD` |
| `LUX_EXERCISE_SESSION_HOURS` | How long an exercise-only account stays signed in, up to 24 hours. `SESSION_MAX_AGE_HOURS` and `LOGIN_RATE_LIMIT_*` do not apply to these accounts. | `12` |
| `LUX_EXERCISE_MAX_PARALLEL_DEPLOYS` | Team deploys that run at once across all exercises. `0` removes the limit. | `2` |
| `LUX_EXERCISE_DEPLOY_GAP_SECONDS` | Minimum time between the starts of two team deploys. `0` removes the gap. | `60` |
| `LUX_EXERCISE_SOURCE_URL` | Git source that Exercise setup adds when the exercise blueprints are not installed on Ludus. Exercise manifests are read from the source each blueprint was installed from. | `https://github.com/ryokubaka/ludus-source-meow` |
| `LUX_EXERCISE_SOURCE_REF` | Branch or tag of that source. | `main` if it holds `training-range`, else `cursor/cpt-range-blueprint-ffce` |

To create a scoped Proxmox token, run this on the Proxmox host. On Proxmox VE 8 use `VM.Monitor` in place of `VM.GuestAgent.Unrestricted`.

```bash
pveum role add LuxExercise --privs "VM.Audit,VM.Console,VM.PowerMgmt,VM.GuestAgent.Unrestricted"
pveum user add lux-exercise@pve
pveum user token add lux-exercise@pve lux --privsep 0
pveum acl modify /pool/EX1 --users lux-exercise@pve --roles LuxExercise
```

Grant the role on the pool of each team range and of the Control Zone. A pool exists only once its range has been deployed, so for ranges LUX creates you can grant `/vms` instead. LUX then still refuses VMs outside exercise ranges, and **Teams & users** warns that the token is broader than needed.

## GOAD

| Variable | Description | Default |
|---|---|---|
| `ENABLE_GOAD` | Show GOAD in the UI (`false` to hide) | `true` |
| `GOAD_PATH` | Path to the GOAD installation on the Ludus server | `/opt/GOAD` |
| `LUDUS_INSTALL_PATH` | Ludus install root on the Ludus server (ranges, packer, user Ansible collections) | `/opt/ludus` |
| `LUDUS_ANSIBLE_VERBOSE` | Pass Ludus `--verbose-ansible` / API `verbose` on range deploy (`false` to default off). Also toggleable in Settings. Stock Ludus ≤2.2.3 may ignore this when `force` is set (upstream bug: server passes `force` as Ansible verbosity). Settings UI hides that warning when the connected server reports ≥2.2.4. | `true` |
| `LUX_ANSIBLE_SPEEDUPS` | Apply SSH pipelining (`ANSIBLE_PIPELINING=True`) and a higher fork count (`ANSIBLE_FORKS=20`) to Ludus and GOAD Ansible runs. Env only — no Ludus or GOAD playbook is edited. GOAD runs inherit the vars through the SSH session; Ludus range deploys get them from a systemd drop-in written by `lux-host ansible-speedups` (the service restarts to pick them up only when no range is deploying). Also toggleable in Settings. Turn off (`false`) if a guest's sudoers still requires a TTY. | `true` |
| `LUX_USE_LUDUS_HOST_DNS` | Before a deploy, rewrite `AdGuardHome.yaml.j2` so upstream and bootstrap DNS are `192.0.2.254` (`true` to enable). Also toggleable in Settings. A Ludus update extracts a fresh template; the next deploy puts the host resolver back. | `false` |
| `LUX_RANGE_VNET_INTERVAL_MS` | How often a Security Onion range is returned to hub mode on the bridge that is up, while one of its VMs is on. `0` or a negative number turns the pass off. A positive value below `15000` is raised to `15000`. | `60000` |
| `LUX_IGNORE_CHOCOLATEY_CHECKSUMS` | Write `ignore_chocolatey_checksums: true` into the Ludus range playbook group vars (`true` to enable). Also toggleable in Settings. Every range deploy, including the CLI, then skips Chocolatey package checksums on the additional-tools list. Off removes that variable. A Ludus update that deletes the group vars file loses it until the next LUX deploy or Settings save. | `false` |
| `GOAD_SSH_KEY_PATH` | Optional override for key discovery (usually same as `PROXMOX_SSH_KEY_PATH`) | — |
| `GOAD_SSH_HOST`, `GOAD_SSH_PORT`, `GOAD_SSH_USER`, `GOAD_SSH_PASSWORD`, `GOAD_SSH_KEY_PASSPHRASE` | Legacy aliases. `GOAD_SSH_USER` and `GOAD_SSH_PASSWORD` win over `PROXMOX_SSH_*` for GOAD, LudusHound, and Hot Clone host commands, so set both or neither: `PROXMOX_SSH_PASSWORD` is used for `GOAD_SSH_USER` only when both name the same account, and otherwise LUX signs in with the SSH key. They are ignored once **Settings** has an SSH user, password, or key path. The others are read only when the matching `LUDUS_SSH_*` or `PROXMOX_SSH_*` value and the saved Settings value are empty. | unset |

## LudusHound

| Variable | Description | Default |
|---|---|---|
| `ENABLE_LUDUSHOUND` | Show LudusHound in the UI (`false` to hide) | `true` |
| `ENABLE_EXERCISE` | Enable the Cyber Training Exercise module (`Exercise` and `Grading` tabs in the sidebar). Also toggleable in **Settings → Deploy & Integrations**. When off, exercise API routes return 404 (`/api/exercise/me` and the console VM list return empty), consoles on mapped exercise VMs are refused to non-admins, scheduled grading and scheduled attacks pause, and exercise-only accounts are signed out. | `false` |
| `SOURCE_AUTO_SYNC_ENABLED` | Periodically re-pull registered git Ludus sources (`false` to disable). Also syncs a source when its catalog is opened and last sync is older than the interval. | `true` |
| `SOURCE_AUTO_SYNC_INTERVAL_MS` | Auto-sync interval / staleness threshold in milliseconds (minimum `60000`) | `300000` (5 min) |
| `LUDUSHOUND_PATH` | Path to the cloned [LudusHound](https://github.com/bagelByt3s/LudusHound) repo on the Ludus server. Must be under `/opt`, outside `/opt/ludus` | `/opt/LudusHound` |

Operator clones the repo on the Ludus host (or use LUX Clone); LUX installs Go when missing, builds the binary, and installs the local Ansible collection tarball. SSH uses the same `LUDUS_SSH_*` settings as GOAD.

## LUXAI

LUXAI stores each provider's encrypted API key, model, and base URL, plus shared limits, in SQLite (`luxai_settings`). There is no required environment variable. `APP_SECRET` encrypts the key the same way as other settings secrets. Connection steps for a local OpenAI-compatible server, Claude, OpenCode, and a Cursor API key are in [LUXAI](luxai.md). Effort and context window are stored with the provider.

## TLS / HTTPS

**Docker Compose:** TLS terminates at the **`nginx`** service (`ludus-ux-web`). The host publishes **443→443** only; place **`docker/nginx/certificates/cert.pem`** and **`docker/nginx/certificates/key.pem`** on the LUX host (or let nginx generate self-signed files on first boot). The **`ludus-ux`** container listens on **plain HTTP :3000** inside the Docker network; **`DISABLE_HTTPS=true`** and **`TRUST_PROXY_TLS=true`** are the compose defaults so session cookies and HSTS still match HTTPS in the browser.

| Variable | Description |
|---|---|
| `DISABLE_HTTPS` | When `true`, Node does not terminate TLS (normal with bundled nginx). |
| `TRUST_PROXY_TLS` | When `true`, treat the deployment as HTTPS for cookies/HSTS while Node listens on HTTP (required behind nginx). |
| `TLS_HOSTNAME` | Optional CN/SAN hint when nginx auto-generates the edge certificate |
| `TLS_CERT_PATH` | Certificate path for the app's own HTTPS listener, used only when `DISABLE_HTTPS` is not `true`. Default `/app/certificates/cert.pem`. |
| `TLS_KEY_PATH` | Private key path for the app's own HTTPS listener, used only when `DISABLE_HTTPS` is not `true`. Default `/app/certificates/key.pem`. |
| `LUDUS_TLS_INSECURE` | When `true`, HTTPS and WSS to Ludus, PocketBase, and Proxmox skip certificate checks. Other HTTPS stays verified. When the key is missing from `.env`, certificates are verified. Before 1.5.0 a missing key meant `true`, so an upgraded `.env` written by an older quickstart needs `LUDUS_TLS_INSECURE=true` added for Ludus's default self-signed certificate; login says so when the check fails. Or mount the CA with `NODE_EXTRA_CA_CERTS`. |
| `LUX_SSH_HOST_KEY` | Optional pin for the Ludus SSH host key. Accepts the fingerprint exactly as `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints it (`SHA256:...`, trailing `=` optional), a public key line (`ssh-ed25519 AAAA... [comment]`), or a `known_hosts` line. A value that is none of those refuses every connection. When unset, the first key seen for that host and port is stored in SQLite and a different key is rejected; an admin can forget a stored key in **Settings → Auth**. |
| `LUX_UPGRADE_TRUSTED_KEY` | Absolute path on the Docker host to a public key file. When set, an in-app upgrade accepts signed release tags only, never a branch, and verifies the tag in a keyring that contains only that key, so a key already in the host keyring does not count. The signature must name the requested tag, and LUX checks out the commit inside the signed text. A value that is not a file is an error. The first switch from 1.7.5 or earlier is not checked; see [Upgrade and downgrade](getting-started.md#upgrade-and-downgrade). |
| `LUX_UPGRADE_TRUSTED_FPR` | Optional primary-key fingerprint (40 or 64 hex digits). The tag's signature must match it. A signing subkey still matches its primary key. It needs `LUX_UPGRADE_TRUSTED_KEY`. |

**Production:** set a strong **`APP_SECRET`** (32+ random characters, not a placeholder). The app refuses to start in `NODE_ENV=production` if `APP_SECRET` is missing, too short, or matches documented example values.

**Local `npm run dev`:** use **`http://localhost:3000`**; unset or override `DISABLE_HTTPS` / `TRUST_PROXY_TLS` as needed — see [Development](development.md).

**Debug:** `docker compose -f docker-compose.yml -f docker-compose.debug.yml up -d` publishes **`127.0.0.1:3000`** to the app directly (bypass nginx).

## DNS resolution

If `LUDUS_SSH_HOST` is a hostname, set `LUDUS_SERVER_IP` to the server's IP. On start the container pins that name in `/etc/hosts`, including when DNS answers at startup and later returns `EAI_AGAIN`. Rebuild and recreate the app container after changing the entrypoint or this value.

## Tuning and diagnostics

These have working defaults. Set them only when the default does not fit the deployment.

| Variable | Description | Default |
|---|---|---|
| `LOGIN_RATE_LIMIT_MAX` | Failed login attempts allowed per window per client IP. | `10` |
| `LOGIN_RATE_LIMIT_WINDOW_MS` | Login rate-limit window in milliseconds. | `60000` |
| `GALAXY_SEARCH_RATE_LIMIT_MAX` | Ansible Galaxy search requests allowed per window per client IP. | `30` |
| `GALAXY_SEARCH_RATE_LIMIT_WINDOW_MS` | Galaxy search rate-limit window in milliseconds. | `60000` |
| `LOG_STREAM_MAX_MS` | Longest a deploy log stream stays open, in milliseconds. The browser reconnects after that. | `1800000` (30 min) |
| `TZ` | IANA time zone of the app and nginx containers. | `America/New_York` |
| `LUX_SERVER_TIMING` | Set to `0` to leave the `Server-Timing` header off API responses. | unset |
| `LUX_GOAD_CHAIN_DEBUG` | Set to `1` to print Ludus → GOAD → extension trace lines to the server console. `NEXT_PUBLIC_LUX_GOAD_CHAIN_DEBUG=1` does the same in the browser console. | unset |

