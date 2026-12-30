import type { ExerciseCatalogItem } from "@/lib/exercise/types"

/**
 * Default built-in red effect catalog used when an exercise has no custom
 * scenario attached. Every item defines an out-of-band QEMU guest-agent check
 * specification and default scoring weights.
 */
export const EXERCISE_EFFECT_CATALOG: readonly ExerciseCatalogItem[] = [
  {
    id: "disable-blue-service",
    label: "Disable a blue service",
    summary: "Stop a named service (default Sysmon64) on a blue-team VM after white-cell approval.",
    mitreTactic: "defense-evasion",
    mitreTechnique: "T1562.001",
    targetRoles: ["dc", "workstation"],
    defaultParams: { serviceName: "Sysmon64" },
    paramLabels: { serviceName: "Service name" },
    pointsPenalty: 15,
    pointsRecovery: 10,
    check: {
      kind: "windows_service_stopped",
      os: "windows",
      serviceName: "Sysmon64",
    },
  },
  {
    id: "drop-blue-file",
    label: "Place a file on a blue host",
    summary: "Stage a named file on a blue-team VM after white-cell approval.",
    mitreTactic: "execution",
    mitreTechnique: "T1105",
    targetRoles: ["dc", "workstation"],
    defaultParams: { filePath: "C:\\ProgramData\\sysupdate.ps1" },
    paramLabels: { filePath: "File path" },
    pointsPenalty: 10,
    pointsRecovery: 5,
    check: {
      kind: "windows_file_exists",
      os: "windows",
      filePath: "C:\\ProgramData\\sysupdate.ps1",
    },
  },
  {
    id: "create-blue-account",
    label: "Create a local account on a blue host",
    summary: "Add a rogue local account on a blue-team VM after white-cell approval.",
    mitreTactic: "persistence",
    mitreTechnique: "T1136.001",
    targetRoles: ["dc", "workstation"],
    defaultParams: { username: "svc_diag" },
    paramLabels: { username: "Username" },
    pointsPenalty: 15,
    pointsRecovery: 10,
    check: {
      kind: "windows_local_user_exists",
      os: "windows",
      username: "svc_diag",
    },
  },
  {
    id: "create-scheduled-task",
    label: "Create a persistence scheduled task",
    summary: "Register a persistence scheduled task on a Windows blue host.",
    mitreTactic: "persistence",
    mitreTechnique: "T1053.005",
    targetRoles: ["dc", "workstation"],
    defaultParams: { taskName: "WindowsTelemetrySync" },
    paramLabels: { taskName: "Scheduled task name" },
    pointsPenalty: 15,
    pointsRecovery: 10,
    check: {
      kind: "windows_scheduled_task_exists",
      os: "windows",
      taskName: "WindowsTelemetrySync",
    },
  },
  {
    id: "drop-linux-file",
    label: "Place a file on a Linux blue host",
    summary: "Stage a named file on a Linux blue-team VM after white-cell approval.",
    mitreTactic: "execution",
    mitreTechnique: "T1105",
    targetRoles: ["analyst", "velociraptor", "hmi"],
    defaultParams: { filePath: "/tmp/sysupdate.sh" },
    paramLabels: { filePath: "File path" },
    pointsPenalty: 10,
    pointsRecovery: 5,
    check: {
      kind: "linux_file_exists",
      os: "linux",
      filePath: "/tmp/sysupdate.sh",
    },
  },
  {
    id: "create-linux-account",
    label: "Create a local account on a Linux blue host",
    summary: "Add a rogue local user account on a Linux blue-team VM after white-cell approval.",
    mitreTactic: "persistence",
    mitreTechnique: "T1136.001",
    targetRoles: ["analyst", "velociraptor", "hmi"],
    defaultParams: { username: "svc_diag" },
    paramLabels: { username: "Username" },
    pointsPenalty: 15,
    pointsRecovery: 10,
    check: {
      kind: "linux_user_exists",
      os: "linux",
      username: "svc_diag",
    },
  },
  {
    id: "disable-linux-service",
    label: "Disable a Linux blue service",
    summary: "Stop a named systemd service on a Linux blue-team VM after white-cell approval.",
    mitreTactic: "defense-evasion",
    mitreTechnique: "T1562.001",
    targetRoles: ["analyst", "velociraptor", "hmi"],
    defaultParams: { serviceName: "cron" },
    paramLabels: { serviceName: "Service name" },
    pointsPenalty: 15,
    pointsRecovery: 10,
    check: {
      kind: "linux_service_stopped",
      os: "linux",
      serviceName: "cron",
    },
  },
  {
    id: "tamper-ot-setpoint",
    label: "Alter OT Modbus setpoint",
    summary: "Modify holding register 2 (setpoint) on the OT Modbus process simulator.",
    mitreTactic: "impact",
    mitreTechnique: "T0836",
    targetRoles: ["sim", "plc", "hmi"],
    defaultParams: { modbusRegister: "2", expectedBaselineValue: "50" },
    paramLabels: { modbusRegister: "Holding register", expectedBaselineValue: "Expected baseline" },
    pointsPenalty: 20,
    pointsRecovery: 15,
    check: {
      kind: "modbus_register_changed",
      os: "linux",
      modbusHost: "127.0.0.1",
      modbusPort: 502,
      modbusRegister: 2,
      expectedBaselineValue: 50,
    },
  },
]

export function exerciseCatalogItem(
  id: string,
  extraCatalog: readonly ExerciseCatalogItem[] = [],
): ExerciseCatalogItem | null {
  return (
    extraCatalog.find((item) => item.id === id) ??
    EXERCISE_EFFECT_CATALOG.find((item) => item.id === id) ??
    null
  )
}
