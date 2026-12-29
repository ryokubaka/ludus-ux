import { NextRequest, NextResponse } from "next/server"
import { getSettings } from "@/lib/settings/settings-store"
import { requireLudushoundSession } from "@/lib/ludushound/ludushound-session"
import { isLudushoundSshConfigured, probeLudushoundHost } from "@/lib/ludushound/ludushound-ssh"
import { isLudushoundCollectionInstalled } from "@/lib/ludushound/ludushound-ansible-requirements"
import type { LudushoundStatus } from "@/lib/core/types"

export async function GET(request: NextRequest) {
  const gate = await requireLudushoundSession(request)
  if (!gate.ok) return gate.response
  const { ctx } = gate

  const settings = getSettings()
  if (!settings.ludushoundEnabled) {
    const body: LudushoundStatus = {
      configured: false,
      enabled: false,
      ludushoundPath: settings.ludushoundPath,
      repoPresent: false,
      binaryPresent: false,
      goAvailable: false,
      collectionInstalled: false,
      collectionTarballPresent: false,
      collectionTarballPath: "",
      message: "LudusHound integration disabled (ENABLE_LUDUSHOUND=false).",
    }
    return NextResponse.json(body)
  }

  if (!isLudushoundSshConfigured()) {
    const body: LudushoundStatus = {
      configured: false,
      enabled: true,
      ludushoundPath: settings.ludushoundPath,
      repoPresent: false,
      binaryPresent: false,
      goAvailable: false,
      collectionInstalled: false,
      collectionTarballPresent: false,
      collectionTarballPath: "",
      message: "SSH not configured. Set LUDUS_SSH_HOST.",
    }
    return NextResponse.json(body)
  }

  const probe = await probeLudushoundHost(ctx.creds)
  let collectionInstalled = false
  try {
    collectionInstalled = await isLudushoundCollectionInstalled(ctx.apiKey)
  } catch {
    /* ansible list may fail; surface host probe anyway */
  }

  const body: LudushoundStatus = {
    configured: probe.configured,
    enabled: true,
    ludushoundPath: probe.ludushoundPath,
    repoPresent: probe.repoPresent,
    binaryPresent: probe.binaryPresent,
    goAvailable: probe.goAvailable,
    collectionInstalled,
    collectionTarballPresent: probe.collectionTarballPresent,
    collectionTarballPath: probe.collectionTarballPath,
    error: probe.error,
    message: probe.error
      ? `Could not check the Ludus host: ${probe.error}`
      : !probe.repoPresent
      ? `LudusHound not found at ${probe.ludushoundPath}. Use “Clone repo” below (needs host SSH for PROXMOX_SSH_USER and git on the Ludus host), or clone manually.`
      : undefined,
  }
  return NextResponse.json(body)
}
