// src/lib/seed-guard.ts
//
// Report-only seed-rule guard for download clients. Compares the previous
// cachedTorrents snapshot with the current client store after a deep poll and
// reports torrents that left the client, stopped, or lost their tracker tag
// before the tracker's seed rule was satisfied. Never mutates qBittorrent.

import { eq, isNotNull } from "drizzle-orm"
import { db } from "@/lib/db"
import { downloadClients, trackers } from "@/lib/db/schema"
import { parseTorrentTags } from "@/lib/fleet"
import { log } from "@/lib/logger"
import { dispatchTorrentAlert } from "@/lib/notifications/dispatch"

export interface SeedRule {
  minSeedHours?: number
  minRatio?: number
  satisfiedBy: "either" | "both"
}

export type GuardReason = "removed" | "stopped" | "untagged"

export const STOPPED_STATES = new Set([
  "pausedUP",
  "pausedDL",
  "stoppedUP",
  "stoppedDL",
  "error",
  "missingFiles",
])

export interface CachedTorrent {
  hash: string
  name: string
  state: string
  tags: string
  ratio: number
  seedingTime: number
  completedAt: number
}

export interface DetectInput {
  previous: CachedTorrent[]
  current: Map<string, { state: string; tags: string }>
  removedHashes: string[]
  isFullSync: boolean
  trackers: { id: number; name: string; qbtTag: string | null; seedRule: SeedRule | null }[]
}

export interface SeedRuleViolation {
  trackerId: number
  trackerName: string
  hash: string
  name: string
  reason: GuardReason
  seededHours: number
  ratio: number
  rule: SeedRule
}

export interface RunSeedGuardInput {
  clientId: number
  previous: CachedTorrent[] | null
  current: Map<string, { state: string; tags: string }>
  removedHashes: string[]
  isFullSync: boolean
  encryptionKey: Buffer
}

const ALLOWED_RULE_KEYS = new Set(["minSeedHours", "minRatio", "satisfiedBy"])

export function validateSeedRule(raw: unknown): string | null {
  if (raw === null) return null
  if (typeof raw !== "object" || Array.isArray(raw)) return "seedRule must be an object or null"
  const r = raw as Record<string, unknown>
  for (const key of Object.keys(r)) {
    if (!ALLOWED_RULE_KEYS.has(key)) return `seedRule has unknown key "${key}"`
  }
  if (r.satisfiedBy !== "either" && r.satisfiedBy !== "both") {
    return 'seedRule satisfiedBy must be "either" or "both"'
  }
  if (r.minSeedHours !== undefined) {
    if (
      typeof r.minSeedHours !== "number" ||
      !Number.isFinite(r.minSeedHours) ||
      r.minSeedHours <= 0 ||
      r.minSeedHours > 8760
    ) {
      return "seedRule minSeedHours must be a number greater than 0 and at most 8760"
    }
  }
  if (r.minRatio !== undefined) {
    if (
      typeof r.minRatio !== "number" ||
      !Number.isFinite(r.minRatio) ||
      r.minRatio <= 0 ||
      r.minRatio > 100
    ) {
      return "seedRule minRatio must be a number greater than 0 and at most 100"
    }
  }
  if (r.minSeedHours === undefined && r.minRatio === undefined) {
    return "seedRule needs minSeedHours or minRatio"
  }
  return null
}

export function isSeedRuleMet(rule: SeedRule, seedingTimeSec: number, ratio: number): boolean {
  const hoursOk =
    rule.minSeedHours === undefined ? undefined : seedingTimeSec / 3600 >= rule.minSeedHours
  const ratioOk = rule.minRatio === undefined ? undefined : ratio >= rule.minRatio
  const checks = [hoursOk, ratioOk].filter((c): c is boolean => c !== undefined)
  if (rule.satisfiedBy === "either") return checks.some(Boolean)
  return checks.every(Boolean)
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

export function detectSeedRuleViolations(input: DetectInput): SeedRuleViolation[] {
  const violations: SeedRuleViolation[] = []

  for (const prev of input.previous) {
    if (!(prev.completedAt > 0)) continue

    const tags = parseTorrentTags(prev.tags)
    const tracker = input.trackers.find(
      (t) => t.seedRule !== null && t.qbtTag !== null && tags.includes(t.qbtTag.toLowerCase())
    )
    if (!tracker?.seedRule || !tracker.qbtTag) continue
    const rule = tracker.seedRule
    if (isSeedRuleMet(rule, prev.seedingTime, prev.ratio)) continue

    const cur = input.current.get(prev.hash)
    let reason: GuardReason | null = null
    if (input.removedHashes.includes(prev.hash) || (input.isFullSync && !cur)) {
      reason = "removed"
    } else if (!cur) {
      continue
    } else if (STOPPED_STATES.has(cur.state)) {
      reason = "stopped"
    } else if (!parseTorrentTags(cur.tags).includes(tracker.qbtTag.toLowerCase())) {
      reason = "untagged"
    } else {
      continue
    }

    violations.push({
      trackerId: tracker.id,
      trackerName: tracker.name,
      hash: prev.hash,
      name: prev.name,
      reason,
      seededHours: round1(prev.seedingTime / 3600),
      ratio: prev.ratio,
      rule,
    })
  }

  return violations
}

export async function readCachedTorrents(clientId: number): Promise<CachedTorrent[] | null> {
  try {
    const rows = await db
      .select({ cachedTorrents: downloadClients.cachedTorrents })
      .from(downloadClients)
      .where(eq(downloadClients.id, clientId))
      .limit(1)
    const cached = rows[0]?.cachedTorrents
    return Array.isArray(cached) ? (cached as CachedTorrent[]) : null
  } catch (err) {
    log.debug(
      `seed guard: failed to read cached torrents for client ${clientId}: ${err instanceof Error ? err.message : "Unknown"}`
    )
    return null
  }
}

export async function runSeedGuard(input: RunSeedGuardInput): Promise<void> {
  const { clientId, previous, current, removedHashes, isFullSync, encryptionKey } = input
  try {
    if (!previous || previous.length === 0) return

    const trackerRows = await db
      .select({
        id: trackers.id,
        name: trackers.name,
        qbtTag: trackers.qbtTag,
        seedRule: trackers.seedRule,
      })
      .from(trackers)
      .where(isNotNull(trackers.seedRule))
    if (trackerRows.length === 0) return

    const violations = detectSeedRuleViolations({
      previous,
      current,
      removedHashes,
      isFullSync,
      trackers: trackerRows,
    })

    for (const v of violations) {
      await dispatchTorrentAlert(
        v.trackerId,
        "seed_rule_violation",
        {
          clientId,
          hash: v.hash,
          name: v.name,
          reason: v.reason,
          trackerName: v.trackerName,
          seededHours: v.seededHours,
          ratio: v.ratio,
          rule: v.rule,
        },
        encryptionKey
      )
    }
  } catch (err) {
    log.warn(
      `seed guard failed for client ${clientId}: ${err instanceof Error ? err.message : "Unknown"}`
    )
  }
}
