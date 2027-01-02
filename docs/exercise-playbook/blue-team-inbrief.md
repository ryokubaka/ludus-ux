# Operation IRON WATER: Blue Team Brief

## Situation

Meridian Municipal Water Authority supplies drinking water to 140,000 residents and two hospitals. Other utilities in the region have reported intrusions this month, and Meridian's IT staff noticed sign-in activity they could not explain. Your team has been brought in to watch over the network and respond to whatever you find.

The network is lived in. The `meow.local` directory has hundreds of accounts and years of accumulated policy. Staff on `WS01` and `WS02` browse the web and edit documents all day, so most activity you see is ordinary work.

## Your job

In order of priority:

1. Keep the water plant safe and running.
2. Protect the directory and the accounts that control it.
3. Keep your monitoring working.
4. Tell leadership what is happening, clearly and on time.

## Rules

You may investigate any of your VMs, collect evidence, remove what an intruder left, contain affected accounts and hosts, and harden systems.

**Passwords.** You may change the passwords of `MEOW\domainadmin`, `localuser`, and `debian`. Scoring does not depend on them. Record new passwords where your whole team can find them. Leave these alone:

- `MEOW\domainuser`, which the directory audit tools on `velo` use.
- The simulated staff accounts `jsmith` and `mgarcia`.
- The logins for Security Onion, Velociraptor, BloodHound, and OpenVAS.

**The exercise agent is out of bounds.** Some hosts carry an agent that delivers exercise activity. Its presence proves nothing. Do not stop, remove, block, or reconfigure it, and do not report it as a finding. Investigate what happens on the host around it.

| | Windows | Linux |
|---|---|---|
| Program | `C:\ProgramData\Caldera\sandcat.exe` | `/opt/caldera-agent/sandcat` |
| Started by | Scheduled task `CalderaSandcatAgent` | Service `caldera-sandcat` |
| Also leave alone | The `C:\ProgramData\Caldera` folder and its Defender exclusion | The `/opt/caldera-agent` folder and the `exercise-sim` entry in `/etc/hosts` |

The agent connects out on TCP 8888. Firewall rules and host isolation must leave that connection open. If containment you want would cut it, ask first with a coordination request.

**Other things to leave alone:** `QEMU-GA` / `qemu-guest-agent`, `C:\opt\ghosts` and the task `LUX-GHOSTS-Emulation`, and everything on 10.X.50.0/24.

**Ask before** restarting or shutting down `DC01`, `so35`, `hmi`, `plc`, or `sim`. File a coordination request and wait for approval.

**On the plant network (10.X.40.0/24)** do not run port or vulnerability scans. You may:

- Use the FUXA screens and change plant settings there.
- Open a console on a plant host, or sign in over SSH, and inspect processes, files, logs, and connections.
- Capture traffic on a plant host with `tcpdump`.
- Read single Modbus values from `sim` or `plc`.

**Stay in scope.** Your scope is 10.X.10.0/24, 10.X.20.0/24, and 10.X.40.0/24. Never probe or attack anything else, including LUX and other teams.

**Keep findings inside your team** until the debrief.

**Real emergencies.** Say **NO DUFF** and play stops.

Breaking a rule can cost between 1 and 8 points after review.

## Your environment

`X` is your range number, shown on the **VMs** tab.

| Host | Address | Purpose |
|---|---|---|
| `DC01` | 10.X.10.10 | Domain controller, DNS, certificate authority |
| `WS01` | 10.X.10.11 | Staff workstation |
| `WS02` | 10.X.10.12 | Staff workstation |
| `ANALYST01` | 10.X.10.13 | Your desktop. Further seats are `ANALYST02` onward at .30 and up |
| `velo` | 10.X.10.20 | Velociraptor and BloodHound |
| `openvas` | 10.X.10.21 | Vulnerability scanner |
| `so35` | 10.X.20.20 | Security Onion |
| `hmi` | 10.X.40.10 | Operator panel (FUXA) |
| `plc` | 10.X.40.20 | Plant supervisor |
| `sim` | 10.X.40.30 | Tank process |

### Tools

Open your analyst desktop with **Open console**. The **Exercise tools** bookmarks lead to each web tool. **Tools and accounts** on the **VMs** tab lists addresses and logins.

| Tool | Address | Login |
|---|---|---|
| Security Onion | `https://10.X.20.20` | `onion@ludus.local` / `MeowMeow123` |
| Velociraptor | `https://10.X.10.20:8889` | `admin` / `MeowMeow123` |
| BloodHound | `http://10.X.10.20:8080` | `admin` / `MeowMeow123!Audit` |
| OpenVAS | `https://10.X.10.21` | `admin` / `MeowMeow123` |
| FUXA | `http://10.X.40.10:1881` | none |

Host logins: `MEOW\domainadmin` / `password`, `localuser` / `password` on Windows, `debian` / `debian` on Linux, `onion` / `onion` on `so35`.

- On `velo`, `ad-collect` gathers directory data into `~/ad-audit` for upload to BloodHound, and `cert-audit` reviews certificate templates.
- Windows hosts record process starts with command lines, logons, and account changes. These reach Security Onion.
- Linux hosts keep `/var/log/auth.log` and `/var/log/syslog`. Their logs stay on the host.
- The network sensor covers 10.X.10.0/24 only.

### The plant

The plant is a single storage tank. Water flows in through the inlet valve, and a controller runs the drain pump whenever the level is above the setpoint. Operators normally hold the setpoint at 50% with the inlet open.

| Register | Meaning |
|---|---|
| 0 | Level % |
| 1 | Drain pump running |
| 2 | Setpoint % |
| 3 | Inlet valve open |

FUXA's **Plant** screen shows these and lets you change the setpoint. The **PLC** screen adds alarms for high level, low level, and an unusual setpoint. The process host records every change and its source in `/var/log/ludus-process-sim/modbus-writes.log`. Restarting that host resets the process.

## Using LUX

Sign in at `/login/exercise` with the account you were given.

- **VMs** lists your hosts by network. **Open console** opens one. Power actions ask for confirmation and warn you when a rule applies.
- **Notifications** brings messages from staff and leadership. Click **Mark as read** once your team has it. Turn on **Desktop alerts** to hear about new ones from another tab.
- **Reports** is how you reach exercise staff. Choose **Incident report**, **Situation report**, **Coordination request**, or **Other**, then **Send report**. Replies appear under **Your team's reports**.

While the exercise is paused your VMs are closed. You can still file reports.

## Schedule

| Time | Activity |
|---|---|
| 08:00-12:00 | Morning watch |
| 12:00-13:00 | Lunch, paused |
| 13:00-15:30 | Afternoon watch |
| 15:30-16:00 | Finish reports and apply improvements while you still have access |
| 16:00-16:45 | Debrief, paused |

The last day ends earlier. Your facilitators will give you the times for shorter formats.

## Getting started

Split the work: one person leads and handles messages, and the others cover monitoring, investigation, and the plant. In a small team, combine roles.

In the first session, record what normal looks like:

- [ ] Every tool opens and shows fresh data.
- [ ] Accounts, privileged groups, services, and scheduled jobs on each host.
- [ ] Recently changed files in shared and temporary folders.
- [ ] Normal activity of the simulated staff.
- [ ] Normal readings on the plant screens.

## Reporting

File an incident report when you confirm something, and a situation report when asked.

```text
Incident report
What happened:
When and how we noticed:
Hosts and accounts involved:
Evidence:
What we did and how we checked it:
What else we looked for:
```

```text
Situation report
Overall state (green, amber, red):
Incidents and their status:
Open questions:
Improvements made:
Decisions or help needed:
```

You are assessed on how much you resolve and how quickly, and on the quality of your investigation, containment, reporting, and communication.
