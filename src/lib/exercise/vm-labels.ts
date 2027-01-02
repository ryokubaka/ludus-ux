import type { ExerciseVmZone } from "@/lib/exercise/types"

export const ROLE_LABELS: Record<string, string> = {
  dc: "Domain controller",
  workstation: "Workstation",
  analyst: "Analyst desktop",
  velociraptor: "Velociraptor server",
  openvas: "OpenVAS scanner",
  so: "Security Onion",
  hmi: "HMI",
  plc: "PLC",
  sim: "Process simulator",
  target: "Target host",
  kali: "Kali",
  caldera: "Caldera server",
  redirector: "Redirector",
  inet: "Fake internet",
  unassigned: "Needs a cell",
}

export const ZONE_LABELS: Record<ExerciseVmZone, string> = {
  soc: "Security operations",
  it: "IT network",
  ot: "OT network",
  inet: "Internet",
  red: "Red network",
}

export const ZONE_ORDER: readonly ExerciseVmZone[] = ["soc", "it", "ot", "inet", "red"]
