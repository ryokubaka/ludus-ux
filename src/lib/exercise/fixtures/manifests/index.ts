import { readFileSync } from "fs"
import path from "path"

/** Copies of ludus-source-meow blueprints at ec5bfc0, without lab passwords. */
const dir = path.join(process.cwd(), "src/lib/exercise/fixtures/manifests")
export const FIXTURE_BLUEPRINTS = ["training-range", "training-range-lite", "training-control-zone"]
export const fixtureManifest = (bp: string) => readFileSync(path.join(dir, `${bp}.yml`), "utf8")
export const fixtureConfig = (bp: string, rangeId = "EX1") => readFileSync(path.join(dir, `${bp}.range-config.yml`), "utf8").replaceAll("{{ range_id }}", rangeId)
export const fixtureFetcher = async (id: string) => {
  const bp = id.split("/").pop()!
  return FIXTURE_BLUEPRINTS.includes(bp) ? fixtureManifest(bp) : null
}
