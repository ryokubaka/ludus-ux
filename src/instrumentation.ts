import { applyNodeTlsFromLudusEnv } from "@/lib/settings/tls-insecure-env"
import { getProductionAppSecretFailureMessage } from "@/lib/settings/app-secret-policy"

/**
 * Server TLS: same policy as `server/ws-server.ts` (Docker runs `node ws-server.js`).
 * See `LUDUS_TLS_INSECURE` in `.env.example`.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    applyNodeTlsFromLudusEnv()
    const secretErr = getProductionAppSecretFailureMessage()
    if (secretErr) {
      throw new Error(`[ludus-ux] ${secretErr}`)
    }
    // Periodic Ludus source git pulls so catalog/install tip stays current.
    const { startSourceAutoSyncLoop } = await import("@/lib/sources/source-auto-sync")
    startSourceAutoSyncLoop()
    const { startDeployLogClockLoop } = await import("@/lib/logs/deploy-log-clock-recorder")
    startDeployLogClockLoop()
    const { startRangeVnetLoop } = await import("@/lib/sdn/range-vnet-control")
    startRangeVnetLoop()
    // Exercises follow deleted ranges and VMs, and grade on time, even when nobody has one open.
    const { ensureExerciseCheckScheduler } = await import("@/lib/exercise/grading-engine")
    ensureExerciseCheckScheduler()
    const { startExercisePlatform } = await import("@/lib/exercise/platform/slot-jobs")
    startExercisePlatform()
    // Hot Clone jobs outlive a restart: the host clone and the Ludus deploy keep running.
    // Both deploy handlers are registered before the runner resumes active jobs.
    const { registerDeployJobHandlers } = await import("@/lib/hotclone/deploy-service")
    registerDeployJobHandlers()
    const { resumeHotcloneJobs } = await import("@/lib/hotclone/job-runner")
    resumeHotcloneJobs()
    // Warm plugin status cache in the background so first Hot Clone UI loads are instant.
    const { getPluginStatus } = await import("@/lib/hotclone/plugin-service")
    void getPluginStatus().catch(() => {})
  }
}
