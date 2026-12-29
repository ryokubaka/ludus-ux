/**
 * Hot Clone shared contracts. Types only, plus a few `as const` lists.
 *
 * Safe to import from browser and server code. Nothing here may import a
 * server module at runtime.
 */
import type { HotcloneErrorCode } from "@/lib/hotclone/errors"

// ── Enums ────────────────────────────────────────────────────────────────────
export type HotcloneSourceKind = "blueprint" | "goad"
export type HotcloneSourceStatus =
  | "deploying" | "verifying" | "ready" | "stopped" | "degraded" | "error" | "deleting"
export type HotcloneJobKind = "source_create" | "source_convert" | "source_delete" | "deploy"
export type HotcloneJobStatus =
  | "queued" | "running" | "succeeded" | "failed"
  | "rolling_back" | "rolled_back" | "rollback_failed" | "cancelled"
export const HOTCLONE_ACTIVE_JOB_STATUSES = ["queued", "running", "rolling_back"] as const
export const HOTCLONE_TERMINAL_JOB_STATUSES =
  ["succeeded", "failed", "rolled_back", "rollback_failed", "cancelled"] as const

/**
 * `readdress_guests` must finish for every member before `ludus_network` starts.
 * Ludus connects to a VM at the address its guest agent reports. A clone that still
 * holds its source address makes Ludus configure the source VM (spec §0.5, H9).
 */
export const HOTCLONE_DEPLOY_STEPS = [
  "create_range", "set_config", "probe_target", "acquire_source", "clone",
  "reboot_linux", "readdress_guests", "ludus_network", "windows_cleanup", "goad_workspace", "verify",
] as const
export type HotcloneDeployStep = (typeof HOTCLONE_DEPLOY_STEPS)[number]

export const HOTCLONE_SOURCE_CREATE_STEPS = [
  "create_range", "set_config", "ludus_deploy", "wait_deploy", "readiness",
] as const
export type HotcloneSourceCreateStep = (typeof HOTCLONE_SOURCE_CREATE_STEPS)[number]

export const HOTCLONE_SOURCE_CONVERT_STEPS = [
  "create_range", "set_config", "probe_target", "clone", "readdress_guests",
  "ludus_network", "windows_cleanup", "goad_workspace", "readiness",
] as const
export type HotcloneSourceConvertStep = (typeof HOTCLONE_SOURCE_CONVERT_STEPS)[number]

export const HOTCLONE_SOURCE_DELETE_STEPS = [
  "check_dependents", "delete_range", "remove_goad_workspace", "collect_layers", "forget",
] as const
export type HotcloneSourceDeleteStep = (typeof HOTCLONE_SOURCE_DELETE_STEPS)[number]

export type HotcloneEntryPoint = "blueprints" | "range-new" | "goad-new" | "range-builder" | "admin" | "hotclone-ready" | "exercise"

// ── Plugin ───────────────────────────────────────────────────────────────────
export interface HotcloneStorageInfo {
  name: string; type: string; path: string | null; active: boolean
  snapshotCapable: boolean; supported: boolean
  /**
   * Content types (`images`, `iso`, `rootdir`, …) when the host check reported
   * them. Absent when that check omitted the field.
   */
  content?: string[]
  /** Why pve-hotclone 0.2.0 rejected this storage. Null when it accepted it. */
  reason?: string | null
}
export interface HotclonePluginStatus {
  installed: boolean
  version: string | null
  parts: { cli: boolean; helper: boolean; module: boolean; registered: boolean; moduleLoads: boolean; api: boolean | null }
  needsRepair: boolean
  busy: boolean
  source: { repo: string | null; tag: string | null; commit: string | null }
  host: {
    ok: boolean; node: string; proxmoxVersion: string; qemuVersion: string
    instantAvailable: boolean; storage: HotcloneStorageInfo[]; warnings: string[]
  } | null
  /** installed && !needsRepair && host?.ok && host.instantAvailable */
  ready: boolean
  /** One sentence for the callout when ready is false. Null when ready. */
  problem: string | null
  luxHostVersion: number | null
  checkedAt: number
  /**
   * Newest compatible tag the host just resolved on the default repository.
   * Null when that lookup failed. Absent on a status that did not look tags up.
   */
  release?: HotcloneRelease | null
  /** Set when tag lookup failed. The rest of the status is still valid. */
  releaseError?: string | null
}
/** A vX.Y.Z tag and the commit `git ls-remote` says it points at. */
export interface HotcloneRelease {
  repo: string
  tag: string
  commit: string
}
export type HotclonePluginAction = "install" | "update" | "repair" | "uninstall" | "check" | "resolve"
export interface HotclonePluginActionRequest {
  action: HotclonePluginAction
  /**
   * install of a custom repository, or resolve of one tag.
   * `commit` is the commit Host Tools showed. The helper checks it against a fresh lookup.
   */
  source?: { repo: string; tag: string; commit: string }
  /** install or update of the default repository. The tag and commit Host Tools showed. */
  expect?: { tag: string; commit: string }
}
export interface HotclonePluginActionResponse {
  ok: boolean
  status: HotclonePluginStatus
  log: string
  release?: HotcloneRelease | null
}

// ── Host facts ───────────────────────────────────────────────────────────────
export interface HotcloneNic {
  index: number; model: string; bridge: string; tag: number | null; mac: string | null
  /** Options hotclone drops when it rewrites the NIC: firewall, mtu, queues, link_down, rate, trunks. */
  extraOptions: string[]
}
export interface HotcloneDisk {
  key: string                 // virtio0, scsi0, efidisk0, tpmstate0, ide2 …
  volume: string | null       // null for `none`
  storage: string | null
  format: "qcow2" | "raw" | "iso" | "unknown"
  cdrom: boolean
  sizeBytes: number | null
  backingDepth: number        // qcow2 backing chain length
}
export interface HotcloneVmFacts {
  vmid: number; name: string
  status: "running" | "stopped" | "paused" | "unknown"
  template: boolean; lock: string | null
  ostype: string              // l26, win10, win11, w2k19 …
  agentEnabled: boolean; memoryMb: number
  description: string
  nics: HotcloneNic[]; disks: HotcloneDisk[]
  snapshots: string[]         // names other than `current`
}
export interface HotcloneHostFacts {
  node: string; rangeId: string; pool: string
  vms: HotcloneVmFacts[]
  storage: HotcloneStorageInfo[]
  memAvailableMb: number
  collectedAt: number
}
export interface HotcloneTargetProbe {
  poolExists: boolean; poolVms: Array<{ name: string; vmid: number }>
  /** `failed`: the host could not read the pool, so `poolVms` proves nothing. Undefined from a helper before v20. */
  poolRead?: "ok" | "failed"
  /** Pool members that are neither VMs nor storage. */
  otherMembers?: number
  bridgeVmbr: boolean; bridgeSdn: boolean; memAvailableMb: number; node: string
}
/** `starting`: the host cannot rule out that the job starts or runs. Only `done` and `missing` mean it does not. */
export type HotcloneHostJobState = "starting" | "waiting" | "running" | "done" | "missing"
export interface HotcloneCloneResult {
  target_vmid: number; source_vmid: number; name: string; ok: boolean
  elapsed_ms: number; error: string | null
  timings: {
    pause_ms: number | null; freeze_ms: number | null; migrate_ms: number | null; ready_ms: number | null
    /** Present in v0.1.0 output. 0 for an instant clone. */
    copy_ms?: number | null
  } | null
}
/** Which interpreter `hotclone-guest-exec` starts inside the guest. */
export type HotcloneGuestShell = "sh" | "powershell"
export interface HotcloneGuestExecResult {
  /** Exit code of the script inside the guest. */
  exitCode: number
  /** stdout then stderr, at most 65536 bytes. */
  output: string
}
/** What the guest agent reports for one target VM. Loopback and link-local addresses are left out. */
export interface HotcloneGuestAddresses {
  vmid: number
  agentOk: boolean
  /** IPv4 addresses, dotted. */
  ips: string[]
}
export interface HotcloneDependents {
  dependents: Array<{ vmid: number; name: string; pool: string | null; status: string }>
  layerBytes: number
}

// ── Plan (LUX → lux-host) ────────────────────────────────────────────────────
export interface HotclonePlanNet { model: string; bridge: string; tag?: number; mac: string }
export interface HotclonePlanDraftTarget { source_vmid: number; name: string; description: string; net: HotclonePlanNet[] }
export interface HotclonePlanDraft { version: 1; node: string; storage: string; targets: HotclonePlanDraftTarget[] }

// ── Compatibility and DNS ────────────────────────────────────────────────────
export interface HotcloneCompatIssue {
  code: string                // stable slug, e.g. "efi_disk", "vm_not_running"
  vm: string | null           // VM name, null for host-level issues
  message: string             // one sentence the admin reads
}
export interface HotcloneCompatReport { ok: boolean; blockers: HotcloneCompatIssue[]; warnings: HotcloneCompatIssue[] }

export type HotcloneDnsVia = { kind: "self" } | { kind: "vm"; vmName: string } | { kind: "preserve" }
export interface HotcloneDnsPlanEntry {
  /** Source VM name, exactly as in Proxmox. */
  vmName: string
  role: "dc" | "member"
  via: HotcloneDnsVia
}
export type HotcloneDnsPlan = HotcloneDnsPlanEntry[]

/** One clone-set member: the config entry joined with host facts. */
export interface HotcloneCloneMember {
  sourceVmName: string; sourceVmid: number; os: "linux" | "windows" | "other"
  vlan: number; ipLastOctet: number; hostname: string; isDc: boolean
}

// ── Records (API shape, camelCase) ───────────────────────────────────────────
export interface HotcloneSource {
  /** A LUX job recorded that it created this range. Without it, Delete keeps the range. */
  createdByLux?: boolean
  id: string; kind: HotcloneSourceKind
  blueprintId: string | null; goadLab: string | null; goadExtensions: string[]
  matchKey: string; label: string
  rangeId: string; rangeNumber: number | null; goadInstanceId: string | null
  ownerUsername: string
  status: HotcloneSourceStatus; statusDetail: string | null
  published: boolean; retiredAt: number | null
  replacesSourceId: string | null; generation: number
  contentHash: string | null
  vmCount: number; ramMb: number; pluginVersion: string | null
  cloneCount: number
  /** Live count of clones that still depend on this source. Null when the host scan failed. */
  dependentCount: number | null
  compat: HotcloneCompatReport | null
  /** Newest non-terminal job for this source, if any. */
  activeJobId: string | null
  createdAt: number; updatedAt: number; readyAt: number | null
  lastCheckedAt: number | null; lastClonedAt: number | null
}
/** What a non-admin deploy screen may see. No range ID, owner, facts, or config. */
export interface HotcloneAvailableSource {
  id: string; kind: HotcloneSourceKind; label: string
  goadLab: string | null; goadExtensions: string[]
  vmCount: number; ramMb: number; readyAt: number | null
  /** Blueprint sources: the blueprint config changed after the source was built. */
  stale: boolean
}
export interface HotcloneAvailability {
  pluginReady: boolean
  /** Exact match for the request, usable now. */
  source: HotcloneAvailableSource | null
  /** Why `source` is null when a source exists but cannot be used. One sentence. */
  reason: string | null
  /** GOAD only: sources for the same lab with a different extension set. */
  otherExtensionSets: string[][]
}
export interface HotcloneReadyVmSummary {
  name: string
  template: string | null
  vlan: number | null
  os: "linux" | "windows" | "other"
  ramMb: number
  cpus: number | null
  role: string | null
}
export interface HotcloneReadyItem {
  id: string
  kind: HotcloneSourceKind
  label: string
  blueprintId: string | null
  goadLab: string | null
  goadExtensions: string[]
  published: boolean
  vmCount: number
  ramMb: number
  vms: HotcloneReadyVmSummary[]
  vlans: number[]
  readyAt: number | null
  cloneCount: number
}
export interface HotcloneReadyCatalog {
  pluginReady: boolean
  items: HotcloneReadyItem[]
}
export interface HotcloneTargetRange {
  rangeId: string
  name: string
  rangeNumber: number | null
  rangeState: string
  testingEnabled: boolean
  /** Count of non-router VMs currently deployed in this range. */
  vmCount: number
  /** True when the range has a router VM but no other VMs. */
  routerOnly: boolean
}
export interface HotcloneTargetRangesResponse {
  ranges: HotcloneTargetRange[]
}
export interface HotcloneJob {
  id: string; kind: HotcloneJobKind; sourceId: string
  status: HotcloneJobStatus
  step: string | null; stepIndex: number; stepTotal: number
  error: string | null; errorCode: HotcloneErrorCode | null
  username: string; actorUsername: string
  targetRangeId: string | null
  /** Set when a GOAD deploy registered its workspace. */
  goadInstanceId: string | null
  cancelRequested: boolean; lineCount: number
  createdAt: number; startedAt: number | null; endedAt: number | null
}
export interface HotcloneClone {
  id: string; sourceId: string; jobId: string
  targetRangeId: string; targetRangeNumber: number | null; targetVmids: number[]
  ownerUsername: string; goadInstanceId: string | null
  createdAt: number; releasedAt: number | null
}

// ── Requests ─────────────────────────────────────────────────────────────────
export type HotcloneSourceCreateRequest =
  | {
      kind: "blueprint"
      /** Required when deploying a new Blueprint source; optional when converting an existing range. */
      blueprintId?: string
      label?: string
      publish?: boolean
      replacesSourceId?: string
      /** Convert this deployed range via full clone. Omit it to deploy a fresh Blueprint source range. */
      existingRangeId?: string
    }
  | {
      kind: "goad"
      lab: string
      extensions: string[]
      /** Fresh source range. Required unless `existingRangeId` is set. */
      rangeId?: string
      /** Adopt this deployed range instead of installing GOAD into a new one. */
      existingRangeId?: string
      label?: string
      publish?: boolean
      replacesSourceId?: string
    }
export interface HotcloneSourceCreateResponse { source: HotcloneSource; jobId: string | null }
export interface HotcloneSourcePatchRequest { published?: boolean; label?: string }
export type HotcloneSourceAction = "start" | "stop" | "recheck" | "rebuild" | "heal"
export interface HotcloneSourceActionRequest { action: HotcloneSourceAction }
export interface HotcloneSourceActionResponse { source: HotcloneSource; successor?: HotcloneSource; jobId?: string }

export type HotcloneDeployTarget =
  | { mode: "new"; rangeId: string; name: string; description?: string }
  | { mode: "existing"; rangeId: string }
export interface HotcloneDeployRequest {
  sourceId: string
  target: HotcloneDeployTarget
  /** Optional `network:` section snapshot, same shape the pending-network workflow merges. */
  networkRules?: Record<string, unknown>
  /** Optional additional GOAD extensions not in the Hot Clone source; installed after the instant clone finishes. */
  extraGoadExtensions?: string[]
  entry: HotcloneEntryPoint
}
export interface HotcloneDeployResponse { jobId: string; sourceId: string; targetRangeId: string }

// ── Durable job state (state_json) ───────────────────────────────────────────
/** Evidence that a job created a range. See `rangeIdentity` in destroy-gate.ts. */
export interface HotcloneRangeEvidence {
  /** The name sent with the create. A source's label can change later. */
  createdRangeName?: string
  /** True when Ludus returned the job marker right after the create. False when it hides descriptions. */
  rangeMarkerSeen?: boolean
  /** Set when this job deleted the range it created. That ID may belong to someone else now. */
  rangeRemovedAt?: number
  /** Set right before that delete. Alone, it means LUX never learned whether the delete happened. */
  rangeDeleteStartedAt?: number
}
/** What a rollback left on the host. Guards use it after the job ended as `rollback_failed`. */
export interface HotcloneRollbackLeftovers {
  /** Set when the host said the clone job does not run and will not start. */
  hostJobEndedAt?: number
  /** VMs the rollback could not remove. Undefined when that is not known. */
  rollbackVms?: Array<{ vmid: number; name?: string }>
}
/** On the source row: which job created its range and workspace. Written once, never from readiness. */
export interface HotcloneSourceCreation {
  jobId: string
  name: string
  startedAt: number
  rangeNumber?: number
  userId?: string
  markerSeen?: boolean
  hostJobUuid?: string
  goadInstanceId?: string
  /** LUX deleted the range. The ID may belong to someone else now. */
  rangeRemovedAt?: number
  /** Set right before that delete. Alone, it means LUX never learned whether the delete happened. */
  rangeDeleteStartedAt?: number
}
export interface HotcloneDeployState extends HotcloneRangeEvidence, HotcloneRollbackLeftovers {
  /** Set before `POST /ranges/create`. A resumed job that finds the range adopts it as its own. */
  createRangeStartedAt?: number
  createdRange?: boolean
  targetRangeNumber?: number
  targetUserId?: string
  prevConfigYaml?: string | null
  /** Existing targets: the config this job uploads. Rollback replaces only this exact text. */
  installedConfigYaml?: string
  bridgeKind?: "vmbr" | "sdn"
  hostJobUuid?: string
  hostLogOffset?: number
  targetVmids?: number[]
  /** source vmid → target vmid, name, MACs, os. Written when the clone starts. */
  members?: Array<{ sourceVmid: number; targetVmid: number; name: string; os: "linux" | "windows" | "other"; macs: string[]; isDc: boolean }>
  cloneDone?: boolean
  ludusDeployRequestedAt?: number
  goadInstanceId?: string
  completedSteps?: HotcloneDeployStep[]
}
export interface HotcloneSourceCreateState extends HotcloneRangeEvidence {
  createRangeStartedAt?: number; createdRange?: boolean; deployRequestedAt?: number; completedSteps?: HotcloneSourceCreateStep[]
}
export interface HotcloneSourceConvertState extends HotcloneRangeEvidence, HotcloneRollbackLeftovers {
  createRangeStartedAt?: number
  createdRange?: boolean
  targetRangeNumber?: number
  targetUserId?: string
  bridgeKind?: "vmbr" | "sdn"
  hostJobUuid?: string
  hostLogOffset?: number
  targetVmids?: number[]
  members?: Array<{ sourceVmid: number; targetVmid: number; name: string; os: "linux" | "windows" | "other"; macs: string[]; isDc: boolean }>
  cloneDone?: boolean
  ludusDeployRequestedAt?: number
  goadInstanceId?: string
  completedSteps?: HotcloneSourceConvertStep[]
}

// ── Conversion discovery & preflight ─────────────────────────────────────────
export type HotcloneConversionCandidateFilter = HotcloneSourceKind | "all"

export interface HotcloneConversionCandidate {
  rangeId: string
  rangeName: string
  rangeNumber: number | null
  rangeState: string
  testingEnabled: boolean
  ownerUsername: string
  ownerUserId: string
  isDefaultRange: boolean
  isPriorHotclone: boolean
  detectedKind: HotcloneSourceKind
  vmCount: number
  runningVmCount: number
  goadInstanceId: string | null
  goadLab: string | null
  goadExtensions: string[]
  eligible: boolean
  reasons: string[]
}
export interface HotcloneConversionCandidatesResponse {
  candidates: HotcloneConversionCandidate[]
}
export interface HotcloneConversionPreflightResponse {
  rangeId: string
  kind: HotcloneSourceKind
  eligible: boolean
  blockers: HotcloneCompatIssue[]
  warnings: HotcloneCompatIssue[]
  targetStorage: string | null
  migratesStorage: boolean
  vmCount: number
  runningVmCount: number
  stoppedVmCount: number
  goadInstanceId: string | null
  goadLab: string | null
  goadExtensions: string[]
}

/** `kept` VMs hold a VMID of the job but could not be removed or are not the job's VM. */
export interface HotcloneJobCleanup { removed: number[]; kept: Array<{ vmid: number; reason: string }> }

// ── Host op interface (implemented in host-ops.ts) ───────────────────────────
export interface HotcloneHostOps {
  status(): Promise<HotclonePluginStatus>
  /** Latest compatible tag on the default repository. Null when the host cannot read tags. */
  resolveDefaultRelease(): Promise<HotcloneRelease | null>
  /** One allowed tag on the default repository. Null when it is missing or the host is offline. */
  resolveDefaultTag(tag: string): Promise<HotcloneRelease | null>
  /** One allowed tag on a custom https repository. Requires the lux-host update key. */
  resolveSignedTag(repo: string, tag: string): Promise<HotcloneRelease | null>
  installPinned(tag: string, commit: string): Promise<string>
  installSigned(source: { repo: string; tag: string; commit: string }): Promise<string>
  repair(): Promise<string>
  uninstall(): Promise<string>
  facts(rangeId: string): Promise<HotcloneHostFacts>
  targetProbe(rangeId: string, rangeNumber: number): Promise<HotcloneTargetProbe>
  cloneStart(jobUuid: string, srcRangeId: string, tgtRangeId: string, draft: HotclonePlanDraft): Promise<{ vmids: number[] }>
  cloneStatus(jobUuid: string, offset: number): Promise<{ state: HotcloneHostJobState; rc: number | null; bytes: number; chunk: string }>
  cleanup(tgtRangeId: string, vmids: number[]): Promise<void>
  /** Removes only VMs that still match the job's own host plan (VMID, name, MACs, pool). */
  jobCleanup(jobUuid: string, tgtRangeId: string): Promise<HotcloneJobCleanup>
  guestReboot(tgtRangeId: string, vmid: number, waitSeconds: number): Promise<{ method: "reboot" | "stopstart"; agentOk: boolean; macs: string[] }>
  dependents(sourceVmids: number[]): Promise<HotcloneDependents>
  sourceHeal(srcRangeId: string): Promise<Array<{ vmid: number; status: string; action: "none" | "resumed" | "failed" }>>
  sourceGc(sourceVmids: number[]): Promise<{ freedBytes: number; removed: number; skipped: string[] }>
  /** `qm set <vmid> --onboot 1` so the VM starts when Proxmox boots. */
  setOnboot(vmids: number[]): Promise<void>
  goadCloneWorkspace(args: {
    goadPath: string; srcInstance: string; dstInstance: string; dstUser: string
    srcRangeId: string; dstRangeId: string; srcOctet: number; dstOctet: number; jobUuid: string
  }): Promise<void>
  goadRemoveWorkspace(goadPath: string, instanceId: string, jobUuid: string): Promise<void>
  /**
   * Runs a script inside a target VM through the QEMU guest agent (root on Linux, SYSTEM on Windows).
   * The helper accepts only a VMID in the Hot Clone band that is a member of pool `tgtRangeId`.
   * The agent addresses the VM by VMID, so this can never reach a source VM.
   */
  guestExec(
    tgtRangeId: string, vmid: number, shell: HotcloneGuestShell, script: string, timeoutSeconds?: number,
  ): Promise<HotcloneGuestExecResult>
  /** Addresses the guest agents report. Read-only. The gate before `ludus_network`. */
  guestAddresses(tgtRangeId: string, vmids: number[]): Promise<HotcloneGuestAddresses[]>
  /** Source conversion ops: full-clone into non-band VMIDs (100..799999) in an `HC*` source pool. */
  sourceCloneStart(jobUuid: string, srcRangeId: string, tgtRangeId: string, draft: HotclonePlanDraft): Promise<{ vmids: number[] }>
  sourceCleanup(jobUuid: string, tgtRangeId: string, vmids: number[]): Promise<void>
  sourceGuestExec(
    jobUuid: string, tgtRangeId: string, vmid: number, shell: HotcloneGuestShell, script: string, timeoutSeconds?: number,
  ): Promise<HotcloneGuestExecResult>
  sourceGuestAddresses(jobUuid: string, tgtRangeId: string, vmids: number[]): Promise<HotcloneGuestAddresses[]>
  sourceFinalize(jobUuid: string, tgtRangeId: string): Promise<void>
  /** Converts raw `efidisk*` disks on an `HC*` source VM to `qcow2` on an active file storage. */
  convertEfiDisk(rangeId: string, vmid: number, storage: string): Promise<HotcloneConvertEfiResult>
  /** Ensures `hotclone@pam` has `Datastore.AllocateSpace` (`PVEDatastoreUser`) on Proxmox VM storage. */
  ensureStorageAcl(linuxUser: string, storageId?: string): Promise<HotcloneStorageAclResult>
}

export interface HotcloneConvertEfiResult {
  converted: number
  vmid: number
  restarted: boolean
  agentReady: boolean
}

export interface HotcloneStorageAclResult {
  status: "ok" | "missing_user"
  checked: string[]
  granted: string[]
}

// ── Route responses (§4.1) ───────────────────────────────────────────────────
export type HotcloneAvailabilityQuery =
  | { kind: "blueprint"; blueprintId: string }
  | { kind: "goad"; lab: string; extensions: string[] }
export interface HotcloneSourcesResponse { sources: HotcloneSource[]; pluginReady: boolean }
/** An `HC*` range of the `hotclone` user that this LUX has no source row for. */
export interface HotcloneDiscoveredSource {
  rangeId: string
  label: string
  kind: HotcloneSourceKind
  goadLab: string | null
  goadExtensions: string[]
  goadInstanceId: string | null
  vmCount: number
  runningVmCount: number
  /** Why it cannot be added. One sentence, or null when it can. */
  reason: string | null
}
export interface HotcloneDiscoveredSourcesResponse { sources: HotcloneDiscoveredSource[] }
export interface HotcloneSourceDetailResponse {
  source: HotcloneSource; clones: HotcloneClone[]; jobs: HotcloneJob[]; facts: HotcloneHostFacts | null
}
export interface HotcloneDeploysResponse { jobs: HotcloneJob[] }
/** Body of every non-2xx Hot Clone response. `code` is absent only for an unexpected server error. */
export interface HotcloneErrorBody { error: string; code?: HotcloneErrorCode; [extra: string]: unknown }

// ── Job stream control frames (§4.3) ─────────────────────────────────────────
export type HotcloneStepState = "running" | "done" | "skipped" | "failed"
/**
 * Control frames written by `emitJobEvent`. On the wire:
 * `[STEP] {"step","index","total","state"}`, `[STATUS] {"status","error","errorCode"}`, `[EXIT] <status>`.
 * `[PING]` is sent by the stream route and is never stored.
 */
export type HotcloneJobEvent =
  | { type: "step"; step: string; index: number; total: number; state: HotcloneStepState }
  | { type: "status"; status: HotcloneJobStatus; error?: string | null; errorCode?: HotcloneErrorCode | null }
  | { type: "exit"; status: HotcloneJobStatus }

// ── Store rows (server only; never serialized to a non-admin) ────────────────
/** A source with the columns the workflows need. `HotcloneSource` is the API shape. */
export interface HotcloneSourceInternal extends HotcloneSource {
  ownerUserId: string | null
  configYaml: string | null
  facts: HotcloneHostFacts | null
  dnsPlan: HotcloneDnsPlan | null
  /** Null for a source that no LUX job created, or that an older LUX created. */
  creation?: HotcloneSourceCreation | null
  /** Found on the server and added, not built here. LUX does not change its VMs on its own. */
  imported?: boolean
}
/** `insertSource` input. The store generates `id` (`hcs_…`), `createdAt`, and `updatedAt`. */
export interface NewSourceRow {
  imported?: boolean
  kind: HotcloneSourceKind
  blueprintId?: string | null
  goadLab?: string | null
  /** Stored sorted. */
  goadExtensions?: string[]
  matchKey: string
  label: string
  rangeId: string
  rangeNumber?: number | null
  goadInstanceId?: string | null
  ownerUsername: string
  ownerUserId?: string | null
  /** Default `deploying`. */
  status?: HotcloneSourceStatus
  statusDetail?: string | null
  published?: boolean
  replacesSourceId?: string | null
  /** Default 1. */
  generation?: number
  configYaml?: string | null
  contentHash?: string | null
  pluginVersion?: string | null
}
/** `updateSource` patch. A key that is absent is left alone. `null` clears a nullable column. */
export interface SourceRowPatch {
  label: string
  rangeNumber: number | null
  goadInstanceId: string | null
  ownerUserId: string | null
  status: HotcloneSourceStatus
  statusDetail: string | null
  published: boolean
  retiredAt: number | null
  replacesSourceId: string | null
  generation: number
  configYaml: string | null
  contentHash: string | null
  facts: HotcloneHostFacts | null
  dnsPlan: HotcloneDnsPlan | null
  compat: HotcloneCompatReport | null
  vmCount: number
  ramMb: number
  pluginVersion: string | null
  cloneCount: number
  readyAt: number | null
  lastCheckedAt: number | null
  lastClonedAt: number | null
}

/** `payload_json` per job kind. Never holds an API key or a password. */
export interface HotcloneDeployPayload {
  request: HotcloneDeployRequest
  /** Linux account that owns a cloned GOAD workspace (`HotcloneCaller.linuxUser`). */
  linuxUser: string
  impersonating: boolean
}
export interface HotcloneSourceCreatePayload {
  blueprintId: string
  publish: boolean
  replacesSourceId: string | null
}
export interface HotcloneSourceConvertPayload {
  kind: HotcloneSourceKind
  sourceRangeId: string
  sourceRangeNumber: number
  targetRangeId: string
  sourceConfigYaml: string
  dnsPlan: HotcloneDnsPlan
  targetStorage: string
  operatorLinuxUser: string
  blueprintId: string | null
  goadLab: string | null
  goadExtensions: string[]
  sourceGoadInstanceId: string | null
  publish: boolean
  replacesSourceId: string | null
}
export type HotcloneSourceDeletePayload = Record<string, never>
export type HotcloneJobPayload =
  | HotcloneDeployPayload
  | HotcloneSourceCreatePayload
  | HotcloneSourceConvertPayload
  | HotcloneSourceDeletePayload
export type HotcloneJobState =
  | HotcloneDeployState
  | HotcloneSourceCreateState
  | HotcloneSourceConvertState
  | Record<string, unknown>

/** A job with its payload, durable state, and decrypted API key. */
export interface HotcloneJobInternal<P = HotcloneJobPayload, S = HotcloneJobState> extends HotcloneJob {
  payload: P
  state: S
  /** Null after a terminal status, or when the stored key cannot be decrypted. */
  apiKey: string | null
  /**
   * Admin key used to assign a newly created range. Source jobs run as
   * `hotclone`, which cannot call `/ranges/assign`. Null when the job has no
   * separate assign key, after a terminal status, or when decryption fails.
   */
  assignApiKey: string | null
}
/** `insertJob` input. The store generates `id` (`hcj_…`) and timestamps, and encrypts `apiKey`. */
export interface NewJobRow {
  kind: HotcloneJobKind
  sourceId: string
  username: string
  actorUsername: string
  targetRangeId?: string | null
  payload: HotcloneJobPayload
  /** Plain text. Stored as `api_key_enc`. */
  apiKey?: string | null
  /** Plain text admin key for `/ranges/assign`. Stored as `assign_api_key_enc`. */
  assignApiKey?: string | null
  stepTotal?: number
}
/** `updateJob` patch. A terminal `status` also clears stored API keys and sets `endedAt` when absent. */
export interface JobRowPatch {
  status: HotcloneJobStatus
  step: string | null
  stepIndex: number
  stepTotal: number
  error: string | null
  errorCode: HotcloneErrorCode | null
  targetRangeId: string | null
  lineCount: number
  startedAt: number | null
  endedAt: number | null
}
/** `insertClone` input. The store generates `id` (`hcc_…`) and `createdAt`. */
export interface NewCloneRow {
  sourceId: string
  jobId: string
  targetRangeId: string
  targetRangeNumber?: number | null
  targetVmids: number[]
  ownerUsername: string
  goadInstanceId?: string | null
}
