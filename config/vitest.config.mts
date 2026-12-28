import path from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const configDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.join(configDir, "..")

export default defineConfig({
  // tsconfig keeps jsx "preserve" for Next. Vite cannot analyze preserved JSX
  // when a test imports a .tsx module, so tests compile it here.
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}", "server/**/*.test.ts"],
    root: projectRoot,
    setupFiles: [path.join(configDir, "vitest-data-dir.ts")],
    // Negative-path tests log the failure they are asserting. The suite
    // prints results only; a failing test still reports its assertion.
    silent: true,
    // The Windows unit container shares one SQLite file. Parallel workers
    // lock it, or fail WAL mode on the Docker Desktop mount.
    ...(process.env.LUX_VITEST_MAX_WORKERS
      ? {
          maxWorkers: Number(process.env.LUX_VITEST_MAX_WORKERS),
          fileParallelism: Number(process.env.LUX_VITEST_MAX_WORKERS) > 1,
        }
      : {}),
  },
  resolve: {
    alias: {
      "@": path.join(projectRoot, "src"),
      "server-only": path.join(configDir, "vitest-server-only-stub.ts"),
    },
  },
})
