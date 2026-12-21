/**
 * Hot Clone constants. Browser-safe.
 *
 * `HOTCLONE_DEFAULT_REPO`, the tag floor and ceiling, and the VMID band are
 * repeated in `scripts/lux-host/lux-host`. `constants.test.ts` fails when they differ.
 * The commit those tags point at is resolved on the host, not stored here.
 */
export const HOTCLONE_DEFAULT_REPO = "https://github.com/ryokubaka/pve-hotclone"
/** Oldest pve-hotclone tag this LUX build will install. Inclusive. */
export const HOTCLONE_MIN_TAG = "v0.2.0"
/** First pve-hotclone tag this LUX build will not install. Exclusive. Stays inside 0.2.x. */
export const HOTCLONE_MAX_TAG = "v0.3.0"
export const HOTCLONE_MIN_LUX_HOST_VERSION = 15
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
