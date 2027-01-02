# Operation IRON WATER Exercise Playbook

Operation IRON WATER is a defensive exercise for LUX and the `ludus-source-meow` training blueprints. Each blue team defends its own copy of Meridian Municipal Water Authority (`meow.local`) while exercise staff play the intrusion group HYDROSPIDER.

## Choose a scenario

| Scenario | Length | Blueprint | Objectives | Use it for |
|---|---|---|---|---|
| [Five days](iron-water-5day-scenario.yml) | 5 × 7 h | `training-range` | 29, six of them manual | A full course |
| [One day](iron-water-1day-scenario.yml) | 7 h | `training-range` | 9, one manual | A workshop |
| [Lite](lite-marker-scenario.yml) | 2 h | `training-range-lite` | 6, all automated | Rehearsals and small hosts |

All three ship with LUX under **Sample scenarios**. They use day-relative timing and score objectives as a percentage.

## Documents

| Document | Audience |
|---|---|
| [blue-team-inbrief.md](blue-team-inbrief.md) | Blue teams. The only document to hand out |
| [cell-operations.md](cell-operations.md) | Exercise control, white, red, and admins |
| [msel-and-grading.md](msel-and-grading.md) | Staff only. Every event and the scoring rules |
| [purple-time-guides.md](purple-time-guides.md) | Staff. Debriefs, one day at a time |
| `artifacts/` | Inert files for manual events |

## Story

| Day | Theme | What happens |
|---|---|---|
| 1 | Quiet Storm | A foothold on `WS01` wakes up and spreads to `WS02` |
| 2 | Digging In | Persistence on both workstations and a gap in monitoring |
| 3 | Crown Jewels | The intruder reaches `DC01` and `velo` and eyes the plant |
| 4 | Crossing the Air-Gap | Foothold on `hmi` and a raised tank setpoint |
| 5 | Full-Court Press | IT and the plant are hit together, then the debrief |

Automated events use only benign marker abilities. Events that need something else, such as creating an account, are done by hand.

## The range

### `training-range`

14 VMs, 67 GB RAM, and 34 vCPUs per team, plus the router. Each extra analyst seat adds 4 GB and 2 vCPUs.

| VM | Address | OS | Purpose | Cell | Agent | RAM |
|---|---|---|---|---|---|---|
| `dc01` | 10.X.10.10 | Windows Server 2019 | Domain controller and certificate authority | blue | yes | 4 GB |
| `ws01` | 10.X.10.11 | Windows 11 | Workstation with a simulated user | blue | yes | 4 GB |
| `ws02` | 10.X.10.12 | Windows 11 | Workstation with a simulated user | blue | yes | 4 GB |
| `analyst01` | 10.X.10.13 | Windows 11 | Analyst desktop | blue |  | 4 GB |
| `velo` | 10.X.10.20 | Debian 13 | Velociraptor, BloodHound, `ad-collect`, `cert-audit` | blue |  | 6 GB |
| `openvas` | 10.X.10.21 | Debian 13 | OpenVAS scanner | blue |  | 8 GB |
| `so` | 10.X.20.20 | Security Onion 3.5 | Security Onion 3.5 | blue |  | 20 GB |
| `hmi` | 10.X.40.10 | Debian 13 | FUXA operator panel | blue | yes | 2 GB |
| `plc` | 10.X.40.20 | Debian 13 | OpenPLC read-only supervisor | blue |  | 2 GB |
| `sim` | 10.X.40.30 | Debian 13 | Tank simulator | blue |  | 2 GB |
| `inet` | 10.X.50.10 | Debian 13 | Simulated internet (Hollownet) | control |  | 2 GB |
| `cdn01` | 10.X.50.20 | Debian 13 | Red redirector | red |  | 1 GB |
| `kali01` | 10.X.99.1 | Kali | Red workstation with Adaptix | red |  | 4 GB |
| `kali02` | 10.X.99.2 | Kali | Red workstation | red |  | 4 GB |

```mermaid
graph LR
    subgraph CTRL["Shared Control Zone"]
        CAL["Caldera :8888"]
    end
    subgraph TEAM["One range per team"]
        RED["VLAN 99 red<br/>kali01, kali02"]
        IT["VLAN 10 IT<br/>dc01, ws01, ws02, analyst01, velo, openvas"]
        SOC["VLAN 20 SOC<br/>so"]
        OT["VLAN 40 plant<br/>hmi, plc, sim"]
        NET["VLAN 50 simulated internet<br/>inet, cdn01"]
    end
    RED --> IT
    RED --> OT
    IT --> OT
    IT --> SOC
    IT --> NET
    IT -. agent .-> CAL
    OT -. agent .-> CAL
```

- Traffic between VLANs is dropped unless a rule allows it.
- Security Onion's sensor sees VLAN 10 only, including sessions from IT to the plant. Traffic inside VLAN 40 is visible only on the plant hosts.
- `DC01` holds 350 generated users and a certificate authority with exposed templates (ESC1, ESC4, ESC8). The content is seeded, so every team gets the same directory.
- Simulated users work on `WS01` (`jsmith`) and `WS02` (`mgarcia`).
- Agents on `dc01`, `ws01`, `ws02`, and `hmi` join the group `<range id>-blue` in lowercase.

### The plant

The simulator models one water tank. The open inlet adds 1% a second. The controller runs the drain pump, which removes 2% a second, whenever the level is above the setpoint. The inlet never moves by itself. There is no pressure or dosing.

| Register on `sim:502` | Meaning | Start |
|---|---|---|
| 0 | Level % | 40 |
| 1 | Drain pump | 0 |
| 2 | Setpoint % | 50 |
| 3 | Inlet valve | 1 (open) |

Every write is logged with its source in `/var/log/ludus-process-sim/modbus-writes.log` on `sim`. Restarting the simulator resets all registers. The PLC only reads: it mirrors registers 0-3 and adds a high alarm (4, at 80), a low alarm (5, at 20), a setpoint-outside-40-60 alarm (6), and a heartbeat (7).

### `training-range-lite`

3 VMs, 8 GB RAM, and 6 vCPUs per team. Each extra seat adds 2 GB and 2 vCPUs. There is no red VM.

| VM | Address | OS | Purpose | Cell | Agent | RAM |
|---|---|---|---|---|---|---|
| `target01` | 10.X.10.10 | Debian 13 | Linux target | blue | yes | 2 GB |
| `analyst01` | 10.X.10.11 | Debian 13 | Analyst host | blue |  | 2 GB |
| `ws01` | 10.X.10.12 | Windows Server 2019 | Windows target | blue | yes | 4 GB |

### Control Zone

`training-control-zone` is one shared VM (3 GB, 2 vCPUs) running Caldera. Its credentials are generated per install and kept in `/etc/caldera/credentials.json`. LUX reads the key itself. Team ranges reach only the agent endpoints.

### Staff accounts

Blue accounts are in the brief and under **Tools and accounts**. Staff also have `kali` / `kali` on the red VMs and the Adaptix password `pass` on `kali01`.

## Preparation

### Two weeks before

- [ ] Turn on **Cyber Exercises** in **Settings → Deploy & Integrations**, or set `ENABLE_EXERCISE=true`. Configure the exercise service credentials from [environment.md](../environment.md).
- [ ] If **Exercise** lists missing prerequisites, click **Set up prerequisites**.
- [ ] Check capacity: 67 GB per team plus extra seats, with headroom for the host.
- [ ] Prepare a private copy of the scenario (below).

### The week before

- [ ] Click **New exercise**. Pick a sample with **Use**, or load your copy with **Import a scenario file**. Keep **Caldera and hands-on** and choose or deploy a Control Zone.
- [ ] On **Blue teams**, choose **Build from a blueprint** and set **Analyst seats per team**, ideally one per defender. Seats cannot be added cheaply later.
- [ ] Assign staff on **Users**, then **Create and deploy**. LUX deploys two teams at a time by default.
- [ ] Under **Teams & users → Exercise accounts**, click **Add accounts** for participants. Passwords are shown once. Participants sign in at `/login/exercise`.
- [ ] Under **Edit**, set **Blue team VM access** to **Only while the exercise is running**.
- [ ] Work through **Before you start** until every step is done.

**Hot Clone** is optional. Build the source from the stock blueprint 0.7.0 or later and add extra seats to the source by hand. LUX finishes each clone itself. Moving Security Onion to a new address is experimental, so check its sensor and agents on every clone.

### Dry run

Run each kind of event once on one range, or in a separate rehearsal exercise, and confirm the evidence listed in the MSEL:

- [ ] Security Onion shows Sysmon and Security events from all four Windows hosts, including 4688 with command lines and 4698.
- [ ] Velociraptor lists the four Windows clients. `ad-collect` and `cert-audit` work on `velo`.
- [ ] FUXA's **Plant** and **PLC** screens show live values, and a setpoint change appears in the write log.
- [ ] **Emulation** shows the simulated internet and both users running.
- [ ] A blue, a red, and a white sign-in each see only their own tabs.

Afterwards **Reset** the team to its clean snapshot.

### The day before

- [ ] Click **Start exercise** to open **Ready to start?**, fix what it reports, and **Cancel**.
- [ ] Send participants the brief and their sign-in details.
- [ ] Agree with staff who performs each manual event.

## Keeping a private answer key

This repository is public, and participants may have read it. The brief avoids spoilers, but the scenarios and the MSEL give everything away.

LUX varies names on its own. Each entry under `variants` lists choices, and `[[key]]` marks where the chosen one goes in effects and notifications. Every exercise gets its own stable choice, shared by all its teams, and a next cohort gets a new one.

```yaml
variants:
  d1_stage_ws01: [sysupdate, pkgcache, wupdstore]
```

Choosing among four public names only slows a reader down. For a real run:

1. Copy the scenario to a private repository or a staff-only share.
2. Replace every choice under `variants` with your own. Use 1 to 40 letters, digits, `_`, or `-`, and at most 20 characters for Windows accounts.
3. Change some `target_host` values and times. Swap `ws01` and `ws02` freely, and update the labels and any notification that names the host. Keep automated events on hosts with an agent.
4. Rename the scenario and load it with **Import a scenario file** or **Import .yml**.
5. Keep your edited MSEL beside it. Only admins and exercise control can open saved scenarios in LUX.

Marker folders and extensions are fixed by the abilities, so a determined reader can still search those folders. Tell participants that the exercise is for learning, and weigh the rubric toward how they found things.

## Safety

- Say **NO DUFF** or **REAL WORLD** for anything outside the exercise. Staff pause play.
- All activity stays inside the team ranges.
- **Freeze red** on the **Live** tab stops new events. **Stop all attacks** at the top of the page ends running Caldera operations.

## After the exercise

Export the report from **Grading**, hold the debrief, then use **Close out**. See [cell-operations.md](cell-operations.md#closing).
