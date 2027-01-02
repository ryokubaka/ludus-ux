# Ludus UX (LUX) — documentation

Start with the [project README](../README.md) for a short overview, then use these pages as needed.

| Topic | Description |
|--------|----------------|
| [About LUX](about.md) | Why use it, Ludus Pro vs LUX, GOAD/Ludus relationship |
| [Workflows](workflows.md) | **How it works** — Ludus ranges, GOAD instances, LudusHound, deploy steps, redeployment, firewall queue, impersonation (start here if you're new) |
| [Getting started](getting-started.md) | Requirements, Docker, install (quickstart or manual), upgrade |
| [SSH and authentication](ssh-and-auth.md) | Host SSH for any user, lux-host, consoles, admin API URL, SSH keys |
| [Environment variables](environment.md) | `.env`, Compose mounts, TLS, DNS |
| [Features](features.md) | What the UI covers (ranges, GOAD, admin, impersonation, LUXAI, Hot Clones, Cyber Training Exercise, etc.) |
| [Exercise Playbook](exercise-playbook/README.md) | Operation IRON WATER in five-day, one-day, and lite formats: [Blue Team Brief](exercise-playbook/blue-team-inbrief.md), [Cell Operations](exercise-playbook/cell-operations.md), [Events and Grading](exercise-playbook/msel-and-grading.md), and [Debrief Guides](exercise-playbook/purple-time-guides.md) |
| [Hot Clones](hotclones.md) | Instant Blueprint and GOAD range cloning, `pve-hotclone` setup via Settings → Host Tools, architecture, and limits |
| [LUXAI](luxai.md) | In-app range assistant, model providers, and why there is no LUX MCP |
| [Design](DESIGN.md) | Color, type, controls, and the words on a form |
| [Templates](templates.md) | Packer template builds in LUX, add-from-source, Proxmox ACL troubleshooting |
| [Architecture](architecture.md) | Stack, request flow, GOAD task diagram, design notes |
| [Performance audit](performance-audit.md) | Phase 1 audit: request lifecycle, bottlenecks, caching, data-integrity risks, baseline plan |
| [Persistent data](persistent-data.md) | What lives under `data/` and related paths |
| [Development](development.md) | Local `npm run dev`, Playwright E2E |
| [Security testing](security-testing.md) | CI checks on GitHub and GitLab, the live security suite, adding a route |
| [API](api.md) | OpenAPI spec and Swagger UI |
| [Screenshots](screenshots.md) | UI gallery |

Other files in this folder:

- [`openapi.yaml`](openapi.yaml) — OpenAPI 3.1 for LUX HTTP routes
- [`playwright.yaml`](playwright.yaml) — Playwright / WSL notes (referenced from [Development](development.md))
