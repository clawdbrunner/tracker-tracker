// src/lib/prewarn/monitor.ts
//
// Functions: recordPrewarns, runPrewarnPoll, runPrewarnPolls, resetPrewarnPollState
// Constants: PREWARN_POLL_INTERVAL_MS

import { and, eq, isNotNull } from "drizzle-orm"
import { decrypt } from "@/lib/crypto"
import { db } from "@/lib/db"
import type { NotificationTargetRow } from "@/lib/db/schema"
import { trackerPrewarns, trackers } from "@/lib/db/schema"
import { log } from "@/lib/logger"
import { dispatchPrewarnAlert } from "@/lib/notifications/dispatch"
import { type PrewarnRow, parsePrewarnRows } from "@/lib/prewarn/parse"
import {
  fetchPrewarnPage,
  prewarnDeps,
  type Unit3dLoginCredentials,
} from "@/lib/prewarn/unit3d-session"

export const PREWARN_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000

export type PrewarnTracker = {
  id: number
  name: string
  baseUrl: string
  platformType: string
  isActive: boolean
  useProxy: boolean
  encryptedLoginCredentials: string | null
}

const lastPollAt = new Map<number, number>()

export function resetPrewarnPollState(): void {
  lastPollAt.clear()
}

export async function recordPrewarns(trackerId: number, rows: PrewarnRow[]): Promise<PrewarnRow[]> {
  if (rows.length === 0) return []
  const inserted = await db
    .insert(trackerPrewarns)
    .values(
      rows.map((row) => ({
        trackerId,
        torrentId: row.torrentId,
        name: row.name,
      }))
    )
    .onConflictDoNothing({ target: [trackerPrewarns.trackerId, trackerPrewarns.torrentId] })
    .returning({ torrentId: trackerPrewarns.torrentId, name: trackerPrewarns.name })
  return inserted as unknown as PrewarnRow[]
}

function decryptCredentials(
  encrypted: string,
  encryptionKey: Buffer
): Unit3dLoginCredentials | null {
  try {
    const parsed = JSON.parse(decrypt(encrypted, encryptionKey)) as unknown
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as Record<string, unknown>).username !== "string" ||
      typeof (parsed as Record<string, unknown>).password !== "string"
    ) {
      return null
    }
    const { username, password } = parsed as { username: string; password: string }
    if (!username || !password) return null
    return { username, password }
  } catch {
    return null
  }
}

export async function runPrewarnPoll(
  tracker: PrewarnTracker,
  encryptionKey: Buffer,
  targets: NotificationTargetRow[],
  storeUsernames: boolean
): Promise<void> {
  try {
    if (!tracker.isActive) return
    if (tracker.platformType !== "unit3d") return
    if (tracker.encryptedLoginCredentials === null) return
    if (tracker.useProxy) {
      log.info(`prewarn: skipping tracker ${tracker.id} (proxy not supported for prewarn)`)
      return
    }
    const now = prewarnDeps.now()
    const last = lastPollAt.get(tracker.id)
    if (last !== undefined && now - last < PREWARN_POLL_INTERVAL_MS) return
    lastPollAt.set(tracker.id, now)

    const creds = decryptCredentials(tracker.encryptedLoginCredentials, encryptionKey)
    if (!creds) {
      log.warn(`prewarn: invalid login credentials for tracker ${tracker.id}`)
      return
    }

    const html = await fetchPrewarnPage(tracker.id, tracker.baseUrl, creds)
    const rows = parsePrewarnRows(html)

    const newRows = await recordPrewarns(tracker.id, rows)
    for (const row of newRows) {
      await dispatchPrewarnAlert({ id: tracker.id, name: tracker.name }, row, targets, encryptionKey, storeUsernames)
    }
  } catch (err) {
    log.error(
      `prewarn poll failed for tracker ${tracker.id}: ${err instanceof Error ? err.message : "Unknown"}`
    )
  }
}

export async function runPrewarnPolls(
  encryptionKey: Buffer,
  targets: NotificationTargetRow[],
  storeUsernames: boolean
): Promise<void> {
  try {
    const rows = await db
      .select({
        id: trackers.id,
        name: trackers.name,
        baseUrl: trackers.baseUrl,
        platformType: trackers.platformType,
        isActive: trackers.isActive,
        useProxy: trackers.useProxy,
        encryptedLoginCredentials: trackers.encryptedLoginCredentials,
      })
      .from(trackers)
      .where(and(eq(trackers.isActive, true), isNotNull(trackers.encryptedLoginCredentials)))

    for (const tracker of rows) {
      await runPrewarnPoll(tracker, encryptionKey, targets, storeUsernames)
    }
  } catch (err) {
    log.error(
      `prewarn poll failed: ${err instanceof Error ? err.message : "Unknown"}`
    )
  }
}
