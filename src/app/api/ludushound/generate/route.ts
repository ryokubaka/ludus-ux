import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import {
  requireLudushoundSession,
  resolveLudushoundSession,
} from "@/lib/ludushound/ludushound-session"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import {
  buildLudushoundBinary,
  ensureLudushoundWorkspace,
  probeLudushoundHost,
  readRemoteTextFile,
  runLudushoundGenerate,
  writeLudushoundRangeId,
  writeRemoteTextFile,
} from "@/lib/ludushound/ludushound-ssh"
import {
  buildLudushoundRequiredTemplates,
  auditTemplates,
} from "@/lib/templates/ludushound-templates"
import { assertLudushoundTemplatesReady } from "@/lib/templates/ludushound-template-assert"
import {
  isValidLudushoundWorkspaceId,
  validateLudushoundArgs,
  type LudushoundGenerateArgs,
  DEFAULT_NEO4J_PASS,
  DEFAULT_NEO4J_USER,
} from "@/lib/ludushound/ludushound-wizard-args"
import { resolveLudushoundPath } from "@/lib/core/runtime-paths"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { ludusRequest } from "@/lib/ludus/ludus-client"

type GenerateBody = {
  mode: "full" | "attackpath"
  workspaceId?: string
  rangeId?: string
  localRoles?: boolean
  /** full + neo4j */
  bloodhoundSource?: "external" | "filesmap"
  server?: string
  user?: string
  pass?: string
  aliveComputers?: string[]
  /** filesmap JSON text uploaded from browser */
  filesMapJsonContent?: string
  /** attackpath */
  attackPathContent?: string
  domainController?: string
}

export async function POST(request: NextRequest) {
  const gate = await requireLudushoundSession(request)
  if (!gate.ok) return gate.response
  try {
    return await generate(request, gate.ctx)
  } catch (err) {
    // SSH and workspace failures carry the reason; a bare 500 hides it.
    logLuxRouteAction(request, gate.ctx.session, { outcome: "failure", detail: "generate failed" })
    return NextResponse.json({ error: (err as Error).message || "LudusHound generate failed" }, { status: 500 })
  }
}

type LudushoundContext = NonNullable<Awaited<ReturnType<typeof resolveLudushoundSession>>>

async function generate(request: NextRequest, ctx: LudushoundContext): Promise<NextResponse> {
  const body = (await request.json().catch(() => null)) as GenerateBody | null
  if (!body || !body.mode) {
    return NextResponse.json({ error: "mode is required" }, { status: 400 })
  }

  let workspaceId: string
  if (body.workspaceId !== undefined && body.workspaceId !== "") {
    if (typeof body.workspaceId !== "string" || !isValidLudushoundWorkspaceId(body.workspaceId.trim())) {
      return NextResponse.json({ error: "Invalid workspaceId" }, { status: 400 })
    }
    workspaceId = body.workspaceId.trim()
  } else {
    workspaceId = `lh-${randomUUID().slice(0, 8)}`
  }

  const probe = await probeLudushoundHost(ctx.creds)
  if (probe.error) {
    return NextResponse.json({ error: `Could not check the Ludus host: ${probe.error}` }, { status: 502 })
  }
  if (!probe.repoPresent) {
    return NextResponse.json(
      { error: `Clone LudusHound to ${probe.ludushoundPath} first.` },
      { status: 400 },
    )
  }
  if (!probe.binaryPresent) {
    // Building LudusHound installs Go and writes under /opt on the host — admin only.
    const isAdmin = await liveSessionIsAdmin(ctx.session)
    if (!isAdmin) {
      logLuxRouteAction(request, ctx.session, { outcome: "failure", detail: "binary missing (admin required)" })
      return NextResponse.json(
        {
          error:
            "LudusHound is not built on the host yet. Ask an administrator to install Go and build LudusHound first.",
        },
        { status: 403 },
      )
    }
    const built = await buildLudushoundBinary()
    if (!built.ok) {
      return NextResponse.json({ error: built.error || "Failed to build LudusHound" }, { status: 500 })
    }
  }

  const wsDir = await ensureLudushoundWorkspace(workspaceId, ctx)
  if (body.rangeId?.trim()) {
    await writeLudushoundRangeId(workspaceId, body.rangeId.trim(), ctx)
  }

  const output = `${wsDir}/out/LudusHound.yml`
  const root = resolveLudushoundPath()
  let args: LudushoundGenerateArgs

  if (body.mode === "attackpath") {
    if (!body.attackPathContent?.trim() || !body.domainController?.trim()) {
      return NextResponse.json(
        { error: "attackPathContent and domainController are required" },
        { status: 400 },
      )
    }
    const attackPath = `${wsDir}/uploads/attackpath.json`
    await writeRemoteTextFile(attackPath, body.attackPathContent, ctx)
    args = {
      mode: "attackpath",
      attackPath,
      domainController: body.domainController.trim(),
      output,
      localRoles: !!body.localRoles,
    }
  } else if (body.bloodhoundSource === "filesmap") {
    if (!body.filesMapJsonContent?.trim() || !body.aliveComputers?.length) {
      return NextResponse.json(
        { error: "filesMapJsonContent and aliveComputers are required" },
        { status: 400 },
      )
    }
    const filesMapJson = `${wsDir}/uploads/filesMap.json`
    await writeRemoteTextFile(filesMapJson, body.filesMapJsonContent, ctx)
    args = {
      mode: "full",
      source: "filesmap",
      filesMapJson,
      aliveComputers: body.aliveComputers,
      output,
      localRoles: !!body.localRoles,
    }
  } else {
    if (!body.aliveComputers?.length) {
      return NextResponse.json({ error: "aliveComputers is required" }, { status: 400 })
    }
    args = {
      mode: "full",
      source: "external",
      server: (body.server || "").trim(),
      user: (body.user || DEFAULT_NEO4J_USER).trim(),
      pass: body.pass ?? DEFAULT_NEO4J_PASS,
      aliveComputers: body.aliveComputers,
      output,
      localRoles: !!body.localRoles,
    }
  }

  const validation = validateLudushoundArgs(args)
  if (validation) {
    return NextResponse.json({ error: validation }, { status: 400 })
  }

  const result = await runLudushoundGenerate(args, wsDir, ctx)
  if (!result.ok) {
    logLuxRouteAction(request, ctx.session, { outcome: "failure", detail: "generate failed" })
    return NextResponse.json(
      {
        error: "LudusHound generate failed",
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.code,
        workspaceId,
      },
      { status: 500 },
    )
  }

  const yamlText = await readRemoteTextFile(output, ctx)
  if (!yamlText.trim()) {
    return NextResponse.json(
      { error: "LudusHound produced an empty YAML file", stdout: result.stdout, workspaceId },
      { status: 500 },
    )
  }

  const tplAssert = await assertLudushoundTemplatesReady(ctx.apiKey, {
    yamlText,
  })

  // Also return inventory-based audit even when not ready (client can show chips)
  let templateAudit = tplAssert.summary
  if (!tplAssert.ok) {
    const req = buildLudushoundRequiredTemplates({ yamlText })
    templateAudit = tplAssert.summary.required.length
      ? tplAssert.summary
      : auditTemplates(req.required, [], [])
  }

  logLuxRouteAction(request, ctx.session)
  return NextResponse.json({
    ok: true,
    workspaceId,
    outputPath: output,
    ludushoundPath: root,
    yaml: yamlText,
    stdout: result.stdout,
    stderr: result.stderr,
    templatesReady: tplAssert.ok,
    templateAudit,
    templatesError: tplAssert.ok ? undefined : tplAssert.error,
  })
}

/** Optional: fetch templates inventory for client-side chips without generate. */
export async function GET(request: NextRequest) {
  const ctx = await resolveLudushoundSession(request, { requireSshCreds: false })
  if (!ctx) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }
  const tplRes = await ludusRequest("/templates", {
    method: "GET",
    apiKey: ctx.apiKey,
    timeout: 60_000,
  })
  if (tplRes.error) {
    return NextResponse.json({ error: tplRes.error }, { status: 502 })
  }
  return NextResponse.json({ templates: tplRes.data })
}
