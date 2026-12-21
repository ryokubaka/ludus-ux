# Ludus User eXperience (LUX)

![Ludus User eXperience](./images/lux_logo_large.jpeg)

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![Version](https://img.shields.io/badge/version-1.7.5-green)]()
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)]()
[![GitHub Stars](https://img.shields.io/github/stars/ryokubaka/ludus-ux)](https://github.com/ryokubaka/ludus-ux/stargazers)

**LUX** is an open-source web front end for [Ludus](https://docs.ludus.cloud) cyber-range operations: design ranges, run deployments, manage users and groups, integrate [GOAD](https://github.com/Orange-Cyberdefense/GOAD) and [LudusHound](https://github.com/bagelByt3s/LudusHound), and handle day-two tasks (snapshots, testing mode, templates, blueprints) in the browser while keeping the stack self-hosted and inspectable.

> [!WARNING]
> **This project was largely AI-assisted and has not undergone a formal security audit.** It handles sensitive credentials and runs privileged operations against your Ludus/Proxmox infrastructure. **Review the source before production use.** Not affiliated with or endorsed by Ludus, GOAD, or LudusHound.

## Documentation

| | |
|---|---|
| **[docs/index.md](docs/index.md)** | Full table of contents for install, SSH, env vars, features, architecture, dev, API, screenshots |
| **[CHANGELOG.md](CHANGELOG.md)** | Release notes |
| **[`.env.example`](.env.example)** | Environment variables with comments |

## Quick start (Docker)

1. On the **Ludus server**, ensure `LUDUS_API_KEY` is exported in `/root/.bashrc` (and per-user `~/.bashrc` for users that log into LUX). See [Getting started](docs/getting-started.md#ludus-api-key-in-bashrc).
2. On the **LUX host**, clone the repo and run:

```bash
cd ludus-ux
bash scripts/quickstart.sh
```

Or follow [manual setup](docs/getting-started.md#manual-setup) (`cp .env.example .env`, place the host SSH key under `./ssh`, `docker compose up -d --build`). Then open **https://localhost** (port **443**; expect a self-signed cert warning unless you supply PEMs in `docker/nginx/certificates/`).

## Upgrade

On a machine that already has a git clone of this repo (same layout as manual setup):

```bash
cd ludus-ux
bash scripts/upgrade.sh           # interactive: pick remote branch or tag
bash scripts/upgrade.sh main      # non-interactive examples
bash scripts/upgrade.sh v1.0.1
```

The script fetches from your configured remote, checks out the chosen ref, then runs `docker compose up -d --build` (or `docker-compose` if that is what you use). Host paths **`./data`**, **`./ssh`**, **`./docker/nginx/certificates`**, and **`.env`** are left as-is so SQLite and keys survive the rebuild.

Admins can start the same switch from **Settings → About**. Full behavior, prerequisites, and downgrade notes: [Upgrade and downgrade](docs/getting-started.md#upgrade-and-downgrade). Release notes: [CHANGELOG.md](CHANGELOG.md).

## Requirements (short)

| | |
|---|---|
| **Ludus** | v2.x, not 1.x. API **8080**, SSH **22**. [Requirements](docs/getting-started.md#requirements) |
| **Host** | Docker + Compose (v2 plugin or `docker-compose`) |
| **GOAD** (optional) | GOAD repo on the Ludus server + `python3.11-venv` |
| **LudusHound** (optional) | Clone [LudusHound](https://github.com/bagelByt3s/LudusHound) to `/opt/LudusHound` + `go` for first build |

### LUX host hardware

LUX is a small Docker stack (Next.js app + nginx + SQLite). Heavy work (VMs, Packer, Ansible, Security Onion) runs on the **Ludus / Proxmox** side, not inside LUX.

| | **Minimum** | **Recommended** |
|---|---|---|
| **CPU** | 2 vCPU | 2–4 vCPU |
| **RAM** | 2 GiB | 4 GiB |
| **Disk** | ~10 GiB free (image + `./data` + logs) | ~20 GiB free |
| **Network** | Reach Ludus API (`:8080`, and `:8081` or tunnel) + SSH (`:22`) on the Ludus/Proxmox host | Same |

**Host SSH (strongly recommended):** mount a private key for `PROXMOX_SSH_USER` under `./ssh` (or set `PROXMOX_SSH_PASSWORD`). The account can be any user. Root runs [lux-host](docs/ssh-and-auth.md#lux-host) directly without a sudoers rule; any other account runs it through `sudo -n /usr/local/sbin/lux-host`. Quickstart, Settings → Auth, or Settings → Host Tools can install and maintain it. Without host SSH, API-only browsing still works; most automation does not.

Details: [SSH and auth](docs/ssh-and-auth.md), [Getting started](docs/getting-started.md).

Notes:

- Co-locating LUX on the Ludus server is fine; give the host enough headroom for Ludus itself.
- Lab size (e.g. Security Onion + AD) is bounded by **Proxmox** capacity, not LUX. See [Ludus docs](https://docs.ludus.cloud) and your blueprint/role READMEs for range VM RAM/CPU.

## Screenshots

LUX 1.7.0, at a laptop-sized window so the layout stays readable. The same gallery is in [docs/screenshots.md](docs/screenshots.md).

### Sign in

![Sign in](./images/login.png)

### Dashboard

A deployed range: VM table, power controls, and cluster stats.

![Dashboard](./images/dashboard.png)

The same page while a range is deploying, with live Ansible output open.

![Dashboard during a deploy](./images/dashboard-deploying.png)

### Deploy new range

![Deploy new range](./images/newrange.png)

### Range builder

![Range builder](./images/range-builder.png)

### Configuration

![Range configuration](./images/rangeconfig.png)

### Templates

![Templates](./images/templates.png)

### Testing mode

![Testing mode](./images/testing-off.png)

### Snapshots

![Snapshots](./images/snapshots.png)

### Blueprints

![Blueprints](./images/blueprints.png)

### Sources

![Sources](./images/sources.png)

### Ansible Galaxy

![Ansible Galaxy](./images/ansiblerolescollections.png)

### Range logs

Live deploy output, including the running task stream and deploy history.

![Range logs during a deploy](./images/rangelogs.png)

### Console

![Console in the browser](./images/consoleinbrowser.png)

### GOAD

![GOAD management](./images/goad-mgmt.png)

### Ranges overview

![Ranges overview](./images/rangeoverview.png)

### Users

![Users](./images/users.png)

### Groups

![Groups](./images/groups.png)

### Ludus performance

![Ludus performance](./images/performance.png)

### Settings

About, with Ludus and LUX release status.

![Settings](./images/settings.png)

## License & author

[Apache-2.0](LICENSE) — 2026 LUX Contributors. Third-party notices: [NOTICE](NOTICE).

[ryokubaka](https://github.com/ryokubaka)
