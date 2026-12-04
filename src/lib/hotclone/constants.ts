/**
 * Hot Clone constants. Browser-safe.
 *
 * `HOTCLONE_PINS`, `HOTCLONE_DEFAULT_REPO`, and the VMID band are repeated in
 * `scripts/lux-host/lux-host`. `constants.test.ts` fails when they differ.
 */
export const HOTCLONE_DEFAULT_REPO = "https://github.com/ryokubaka/pve-hotclone"
export const HOTCLONE_DEFAULT_TAG = "v0.1.0"
export const HOTCLONE_PINS: Readonly<Record<string, string>> = {
  "v0.1.0": "d95a99500741e2bdf47cffe7cfcecfccfe1472b3",
}
export const HOTCLONE_MIN_LUX_HOST_VERSION = 10
export const HOTCLONE_VMID_MIN = 800000
export const HOTCLONE_VMID_MAX = 899999
export const HOTCLONE_SOURCE_RANGE_ID = /^HC[0-9A-Z]{6}$/
export const HOTCLONE_TARGET_RANGE_ID = /^[A-Za-z][A-Za-z0-9_-]{1,31}$/
export const HOTCLONE_DEPLOY_TAGS = "network,assign-ip,dns-rewrites"
export const HOTCLONE_MEMORY_HEADROOM_MB = 2048
export const HOTCLONE_MAX_CLONE_VMS = 64
export const HOTCLONE_STATUS_TTL_MS = 30_000
export const HOTCLONE_JOB_RETENTION = 200
export const HOTCLONE_ALLOWED_NIC_MODELS = ["virtio", "e1000", "e1000e", "rtl8139", "vmxnet3"] as const
