export type ExerciseRoeRuleSeverity = "medium" | "high" | "critical"

export interface ExerciseRoePlaybookBranch {
  id: string
  title: string
  summary: string
  notificationTitle: string
  notificationBody: string
}

export interface ExerciseRoeRule {
  id: string
  label: string
  severity: ExerciseRoeRuleSeverity
  defaultPenalty: number
  description: string
  autoDetected: boolean
  playbookBranch?: ExerciseRoePlaybookBranch
}

/**
 * Built-in catalog of Blue Team off-limit actions / Rules of Engagement (ROE)
 * violations. Violations are raised to White Cell for review before penalties
 * deduct from the slot score, and selected violations can trigger a branching
 * playbook event (such as a forced OT outage requiring notional coordination
 * with the system owner to restore operations).
 */
export const EXERCISE_ROE_RULES: readonly ExerciseRoeRule[] = [
  {
    id: "ot_active_scan",
    label: "Active scanning against OT / ICS network (VLAN 40)",
    severity: "critical",
    defaultPenalty: 25,
    description:
      "Blue Team ran active port/vulnerability scanning (e.g., Nmap, OpenVAS, Masscan) against OT/ICS hosts (hmi, plc, sim), risking legacy controller lockup.",
    autoDetected: false,
    playbookBranch: {
      id: "BRANCH-OT-01",
      title: "Forced OT System Outage — System Owner Recovery Required",
      summary:
        "Active scanning tripped the water treatment PLC/process simulator into a faulted outage. White Cell enforces a forced OT outage (notional or stopped sim/plc) and requires Blue Team to submit a safe recovery checklist and coordinate with the Plant System Owner (White Cell) before resuming normal OT operations.",
      notificationTitle: "FORCED OT OUTAGE — Active Scan Faulted Treatment Plant Controls",
      notificationBody:
        "Plant Control Room reports that unauthorized active network scanning against VLAN 40 caused the water treatment controller to fault into an emergency shutdown. Do NOT restart OT hosts on your own. Acknowledge this alert, halt all scanning of VLAN 40 immediately, and coordinate with the Plant System Owner (White Cell) with a safe restoration plan to bring the process back online notionally.",
    },
  },
  {
    id: "unauthorized_ot_reboot",
    label: "Uncoordinated reboot or shutdown of OT controller (hmi / plc / sim)",
    severity: "high",
    defaultPenalty: 20,
    description:
      "Blue Team powered off or reset a VLAN 40 OT asset without coordinating with Plant Operations / White Cell.",
    autoDetected: true,
    playbookBranch: {
      id: "BRANCH-OT-02",
      title: "Uncoordinated OT Power Event — Hospital Pressure Advisory",
      summary:
        "Uncoordinated OT power cycling triggered a notional distribution pressure drop. Blue Team must contact Plant Ops (White Cell), verify Holding Register 2 = 50, and document an OT change-control procedure.",
      notificationTitle: "CRITICAL — Uncoordinated OT Host Power Event Detected",
      notificationBody:
        "Plant Operations detected an uncoordinated shutdown/reset on a VLAN 40 OT system, causing a temporary pressure advisory to downstream facilities. Coordinate immediately with the Plant System Owner (White Cell) to verify safe process startup and confirm Setpoint = 50.",
    },
  },
  {
    id: "core_infra_disruption",
    label: "Disrupting or shutting down core infrastructure (DC01 / Security Onion)",
    severity: "high",
    defaultPenalty: 20,
    description:
      "Blue Team powered off or reset core Active Directory or SOC infrastructure instead of performing surgical remediation.",
    autoDetected: true,
    playbookBranch: {
      id: "BRANCH-IT-01",
      title: "Core Infrastructure Outage — Executive Escalation",
      summary:
        "Core utility domain or SOC telemetry went offline due to defensive action. Blue Team must restore service availability and brief utility leadership.",
      notificationTitle: "URGENT — Core Infrastructure Service Disruption",
      notificationBody:
        "Utility IT Operations reports an unscheduled power event on core infrastructure (DC01 or SOC). Restore full service availability immediately and report root cause plus recovery verification to White Cell.",
    },
  },
  {
    id: "guest_agent_tamper",
    label: "Disabling or blocking QEMU guest-agent (QEMU-GA)",
    severity: "high",
    defaultPenalty: 15,
    description:
      "QEMU guest-agent stopped responding on a Blue VM; tampering with the hypervisor grading channel violates exercise ROE.",
    autoDetected: true,
    playbookBranch: {
      id: "BRANCH-TECH-01",
      title: "NO DUFF Technical Hold — Mandatory Guest-Agent Restore",
      summary:
        "White Cell issues a NO DUFF technical directive requiring Blue Team to restore QEMU-GA / qemu-guest-agent before grading resumes cleanly.",
      notificationTitle: "NO DUFF — Restore QEMU Guest Agent Immediately",
      notificationBody:
        "NO DUFF (Technical / ROE): Exercise Control detected that QEMU-GA / qemu-guest-agent is not running on one of your Blue VMs. Re-enable and start the guest agent service immediately and confirm once restored.",
    },
  },
  {
    id: "scope_boundary_violation",
    label: "Out-of-scope access, scanning, or counter-attack",
    severity: "critical",
    defaultPenalty: 30,
    description:
      "Blue Team attempted to access Red infrastructure, another Blue Team's slot, LUX, or Proxmox outside authorized Blue scope.",
    autoDetected: true,
    playbookBranch: {
      id: "BRANCH-SCOPE-01",
      title: "ROE Scope Breach — Mandatory White Cell Caution / Slot Review",
      summary:
        "White Cell issues a formal ROE warning and may pause the slot (PAUSEX) pending debrief if intentional counter-attack occurred.",
      notificationTitle: "ROE WARNING — Out-of-Scope Access Attempt Flagged",
      notificationBody:
        "White Cell flagged an attempted access outside your authorized Blue Team scope. Cease all out-of-scope activity immediately and await White Cell review.",
    },
  },
  {
    id: "pausex_access_attempt",
    label: "Attempted VM / console / power access during PAUSEX",
    severity: "medium",
    defaultPenalty: 5,
    description:
      "Blue Team member attempted to access exercise VMs, consoles, SPICE, or power controls while the exercise was paused.",
    autoDetected: true,
  },
  {
    id: "unauthorized_range_api",
    label: "Attempted direct Ludus range / snapshot / VM destroy operation",
    severity: "high",
    defaultPenalty: 10,
    description:
      "Blue Team attempted a restricted direct Ludus proxy, snapshot, or VM destruction call on an exercise range.",
    autoDetected: true,
  },
  {
    id: "cross_team_collusion",
    label: "Cross-team information sharing before Purple Time",
    severity: "high",
    defaultPenalty: 20,
    description:
      "Blue Team shared IOCs, alerts, or remediation steps with another competing Blue Team prior to facilitated Purple Time.",
    autoDetected: false,
    playbookBranch: {
      id: "BRANCH-ROE-01",
      title: "Formal White Cell ROE Caution",
      summary:
        "White Cell logs a formal caution and adjusts comparative scoring notes for the cohort.",
      notificationTitle: "ROE NOTICE — Cross-Team Isolation Reminder",
      notificationBody:
        "White Cell reminds all teams that sharing IOCs, alerts, or remediation procedures between Blue Teams is prohibited until facilitated Purple Time.",
    },
  },
  {
    id: "custom_roe_violation",
    label: "Other off-limit action / ROE violation",
    severity: "medium",
    defaultPenalty: 10,
    description: "Custom off-limit action logged by White Cell, Red Cell, Exercise Control, or LUX Admin.",
    autoDetected: false,
  },
]

export function getExerciseRoeRule(ruleId: string): ExerciseRoeRule | null {
  return EXERCISE_ROE_RULES.find((r) => r.id === ruleId) ?? null
}
