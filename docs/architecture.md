# Architecture

## Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router, React 19) |
| UI | Tailwind CSS, Radix UI (shadcn-style), Lucide |
| Code editor | Monaco (YAML) |
| Terminal/console | noVNC (esbuild bundle) |
| SSH | `ssh2` (server-side only) |
| Database | `better-sqlite3` |
| WebSockets | nginx → Next.js `ws-server.ts` (VNC proxy); TLS at nginx edge |
| Session gate | `src/proxy.ts` (Next.js 16 uses this file, not `middleware.ts`) |

## Request flow

```
Browser
  │
  ├─ HTTPS :443 ──► nginx (TLS) ──► HTTP :3000 ──► Next.js (App Router) / ws-server.ts
  │                      │                              │
  │                      │                              ├─ /api/proxy/* ──► Ludus API (8080/8081)
  │                      │                              ├─ /api/goad/*  ──► SSH → Ludus server (GOAD)
  │                      │                              ├─ /api/ludushound/* ──► SSH → LudusHound CLI + Ludus API
  │                      │                              ├─ /api/admin/* ──► SSH → Proxmox (pvesh)
  │                      │                              └─ /api/console/* ► user PAM HTTP for noVNC and .vv tickets
  │
  └─ WSS (same origin :443) ──► nginx ──► ws-server.ts ──► Proxmox VNC WebSocket
```

## LudusHound flow

LudusHound is YAML-out (not a long GOAD-style provisioner):

```mermaid
flowchart LR
  A["/ludushound/new wizard"] --> B["POST /api/ludushound/generate\nSSH LudusHound CLI"]
  B --> C["Review YAML +\ntemplate audit"]
  C --> D["POST /api/ludushound/deploy\nPUT config + POST deploy"]
  D --> E["Ludus Ansible\nbagelByt3s.ludushound roles"]
```

Preflight: `GET /api/ludushound/status`, `POST …/install-collection` (local tarball; installs Go when missing).

## GOAD task flow

This diagram shows the full lifecycle of a GOAD deploy, including the server-side pending-network workflow that runs after GOAD finishes.

```mermaid
flowchart TD
    A["User clicks Deploy\n(goad/new wizard)"] --> B["POST /api/goad/deploy-handoff\n(persist rangeId + networkRules to DB)"]
    B --> C["POST /api/goad/execute\n(start SSH task, return taskId via SSE)"]
    C --> D["Browser SSE stream\n/api/goad/tasks/:id/stream"]
    C --> E["goad-task-store\n(in-memory + SQLite)"]

    D -->|"[TASKID] event"| F["Wizard redirects to\n/goad/:id immediately"]
    F --> G["Instance page resumes\nSSE stream from server"]

    E -->|"GOAD finishes\n(completeTask)"| H["runAfterGoadTaskCompleteIfNeeded\n(server-side, no browser needed)"]
    H -->|"reads handoff from DB\nif in-memory state absent"| I["Apply pending network rules\nto Ludus range config"]
    I --> J["POST /range/deploy\ntags=network"]
    J --> K["Range deploying firewall rules"]

    G -->|"user navigated away"| L["SSE auto-reconnects\non next page visit"]
```

**Key point:** The pending-network workflow runs on the LUX server process — it does not require the browser to stay open. The handoff record persisted in SQLite before the execute call ensures this workflow has the context it needs even after a container restart.

### SSE stream resume

The GOAD log stream (`/api/goad/tasks/:taskId/stream`) replays all existing log lines from disk then streams new ones in real time. This means:
- A user can navigate away and return to find the full log history
- Multiple browser tabs can subscribe to the same task simultaneously
- Admins impersonating a user can also see that user's running tasks

## Key design decisions

- **nginx edge in Compose** — TLS on host **:443**; app container speaks HTTP only on the internal network (`TRUST_PROXY_TLS` preserves secure cookies).
- **No external database** — SQLite under `data/` is the only persistence layer
- **Session credential vault** — Cookie holds opaque `sessionId` + non-secret metadata only (`httpOnly`, AES-256-GCM). API keys and SSH passwords live encrypted in SQLite (`lux_session_credentials`). Legacy cookies with embedded secrets are migrated to the vault on first `resolveSession` / `/api/auth/session` hit.
- **Single-process stores** — VNC tokens, rate limits, and GOAD SSE fan-out use in-memory maps. Safe for the default single-container deploy; multi-replica scaling would need Redis or sticky sessions.
- **Admin credential hygiene** — Root password, root API key, and stored SSH passwords are not returned to non-admin clients; impersonation API key is not exposed to client-side JavaScript
- **SSE** — Deployment and GOAD logs stream over Server-Sent Events; task list changes are also pushed via a lightweight `/api/goad/tasks/events` stream
- **Task durability** — GOAD task IDs, API keys, and deploy handoff context are persisted to SQLite so workflows survive container restarts
- **Hot Clone job runner** — Hot Clone deploys and source lifecycle jobs run in a durable, SQLite-backed job runner started from `src/instrumentation.ts`. The host clone itself runs as a detached `systemd-run` unit serialized by an `flock` lock (`/run/lock/lux-hotclone.lock`) and an in-process FIFO lock, so container restarts resume polling an in-flight clone rather than repeating or abandoning it. Each job writes redacted log lines and structured step frames to `data/hotclone/jobs/` and streams them over `/api/hotclone/jobs/:jobId/stream`.
- **Impersonation security** — Both `X-Impersonate-As` and `X-Impersonate-Apikey` headers must be present together to use the header path; partial headers fall back to the session cookie to prevent accidental cross-user credential merges
