// src/lib/notifications/dispatch.ts

import { eq } from "drizzle-orm"
import { MAM_BONUS_CAP } from "@/lib/adapters/constants"
import { db } from "@/lib/db"
import type { NotificationTargetRow } from "@/lib/db/schema"
import { notificationDeliveryState, notificationTargets, torrentGuardAlerts } from "@/lib/db/schema"
import {
  BUFFER_MILESTONE_DEFAULT_BYTES,
  RATIO_DROP_DELTA_DEFAULT,
  UNSATISFIED_LIMIT_PCT_DEFAULT,
  VIP_EXPIRING_DAYS_DEFAULT,
} from "@/lib/limits"
import { log } from "@/lib/logger"
import { decryptNotificationConfig } from "@/lib/notifications/decrypt"
import {
  type DeliveryResult,
  deliverDiscordWebhook,
  deliverNtfy,
} from "@/lib/notifications/deliver"
import { buildDiscordEmbed, buildNtfyMessage } from "@/lib/notifications/payload"
import {
  type DiscordConfig,
  isDiscordConfig,
  isNtfyConfig,
  type NotificationEventType,
  type NotificationThresholds,
  type NtfyConfig,
  parseThresholds,
  type SnapshotContext,
} from "@/lib/notifications/types"
import type { GuardReason, SeedRule } from "@/lib/seed-guard"
import {
  checkActiveHnrs,
  checkAnniversaryMilestone,
  checkBonusCapReached,
  checkBufferMilestoneCrossed,
  checkDownloadDisabled,
  checkHnrIncrease,
  checkRankChange,
  checkRatioBelowMinimumTransition,
  checkRatioDelta,
  checkUnsatisfiedLimitApproaching,
  checkVipExpiringSoon,
  checkWarnedTransition,
  checkZeroSeeding,
  EVENT_SNOOZE_MS,
} from "@/lib/tracker-events"

export async function dispatchNotifications(
  ctx: SnapshotContext,
  encryptionKey: Buffer,
  enabledTargets?: NotificationTargetRow[]
): Promise<void> {
  // Use pre-fetched targets if provided, otherwise query (backward-compat)
  let targets: NotificationTargetRow[]
  if (enabledTargets) {
    targets = enabledTargets
  } else {
    try {
      targets = await db
        .select()
        .from(notificationTargets)
        .where(eq(notificationTargets.enabled, true))
    } catch (err) {
      log.error(
        `dispatchNotifications: failed to query targets: ${err instanceof Error ? err.message : "Unknown"}`
      )
      return
    }
  }

  if (targets.length === 0) return

  // Batch-fetch all cooldown state for this tracker in one query
  let cooldownMap = new Map<string, Date | null>()
  try {
    const cooldownRows = await db
      .select({
        targetId: notificationDeliveryState.targetId,
        eventType: notificationDeliveryState.eventType,
        snoozedUntil: notificationDeliveryState.snoozedUntil,
      })
      .from(notificationDeliveryState)
      .where(eq(notificationDeliveryState.trackerId, ctx.trackerId))

    cooldownMap = new Map(cooldownRows.map((r) => [`${r.targetId}:${r.eventType}`, r.snoozedUntil]))
  } catch (err) {
    log.error(
      `dispatchNotifications: failed to fetch cooldown state for tracker ${ctx.trackerId}: ${err instanceof Error ? err.message : "Unknown"}. Proceeding without cooldown checks.`
    )
  }

  const now = new Date()

  for (const target of targets) {
    try {
      // Scope filter. null means all trackers, array means specific tracker IDs
      if (target.scope !== null && !target.scope.includes(ctx.trackerId)) continue

      const events = detectEvents(ctx, target)
      if (events.length === 0) continue

      // Pre-compute anniversary label once per target (avoid double-calling checkAnniversaryMilestone)
      const anniversaryLabel = events.includes("anniversary")
        ? checkAnniversaryMilestone(ctx.trackerJoinedAt)?.label
        : undefined
      const targetThresholds = parseThresholds(target.thresholds)

      // Per-type config decryption and shape check. Unknown types are skipped.
      let discordConfig: DiscordConfig | null = null
      let ntfyConfig: NtfyConfig | null = null
      if (target.type === "discord") {
        try {
          const raw = decryptNotificationConfig(target, encryptionKey)
          if (!isDiscordConfig(raw)) {
            log.error(
              `dispatchNotifications: decrypted config is not a valid DiscordConfig for "${target.name}" (id=${target.id})`
            )
            continue
          }
          discordConfig = raw
        } catch {
          log.error(
            `dispatchNotifications: cannot decrypt config for notification target "${target.name}" (id=${target.id})`
          )
          continue
        }
      } else if (target.type === "ntfy") {
        try {
          const raw = decryptNotificationConfig(target, encryptionKey)
          if (!isNtfyConfig(raw)) {
            log.error(
              `dispatchNotifications: decrypted config is not a valid NtfyConfig for "${target.name}" (id=${target.id})`
            )
            continue
          }
          ntfyConfig = raw
        } catch {
          log.error(
            `dispatchNotifications: cannot decrypt config for notification target "${target.name}" (id=${target.id})`
          )
          continue
        }
      } else {
        log.warn(
          `dispatchNotifications: skipping unsupported target type "${target.type}" for "${target.name}" (id=${target.id})`
        )
        continue
      }

      // Collect per-target delivery results
      let finalStatus: "delivered" | "failed" | "rate_limited" | null = null
      let finalError: string | null = null

      for (const event of events) {
        try {
          // Cooldown check. In-memory lookup from batched query
          const snoozedUntil = cooldownMap.get(`${target.id}:${event}`)
          if (snoozedUntil && now < snoozedUntil) continue

          let result: DeliveryResult
          if (discordConfig) {
            const embed = buildDiscordEmbed({
              eventType: event,
              trackerName: ctx.trackerName,
              includeTrackerName: target.includeTrackerName,
              storeUsernames: ctx.storeUsernames,
              data: buildEventData(event, ctx, targetThresholds, anniversaryLabel),
            })

            result = await deliverDiscordWebhook(target.id, discordConfig.webhookUrl, [embed])
          } else if (ntfyConfig) {
            const msg = buildNtfyMessage({
              eventType: event,
              trackerName: ctx.trackerName,
              includeTrackerName: target.includeTrackerName,
              storeUsernames: ctx.storeUsernames,
              data: buildEventData(event, ctx, targetThresholds, anniversaryLabel),
            })

            result = await deliverNtfy(target.id, ntfyConfig, msg)
          } else {
            continue
          }

          // Track worst-case status for this target: failed > rate_limited > delivered
          if (
            !finalStatus ||
            result.status === "failed" ||
            (result.status === "rate_limited" && finalStatus === "delivered")
          ) {
            finalStatus = result.status
            finalError = result.error ?? null
          }

          // Record cooldown only if delivered successfully
          if (result.success) {
            try {
              const snoozedUntilDate = new Date(now.getTime() + EVENT_SNOOZE_MS[event])
              await db
                .insert(notificationDeliveryState)
                .values({
                  targetId: target.id,
                  trackerId: ctx.trackerId,
                  eventType: event,
                  lastNotifiedAt: now,
                  snoozedUntil: snoozedUntilDate,
                })
                .onConflictDoUpdate({
                  target: [
                    notificationDeliveryState.targetId,
                    notificationDeliveryState.trackerId,
                    notificationDeliveryState.eventType,
                  ],
                  set: { lastNotifiedAt: now, snoozedUntil: snoozedUntilDate },
                })
            } catch (cooldownErr) {
              log.error(
                `dispatchNotifications: delivered "${event}" to "${target.name}" but failed to record cooldown (may re-send next cycle): ${cooldownErr instanceof Error ? cooldownErr.message : "Unknown"}`
              )
            }
          }
        } catch (err) {
          log.error(
            `dispatchNotifications: failed to deliver event "${event}" for target "${target.name}" (id=${target.id}): ${err instanceof Error ? err.message : "Unknown"}`
          )
        }
      }

      // Write delivery status
      if (finalStatus) {
        try {
          await db
            .update(notificationTargets)
            .set({
              lastDeliveryStatus: finalStatus,
              lastDeliveryAt: now,
              lastDeliveryError: finalError,
            })
            .where(eq(notificationTargets.id, target.id))
        } catch (statusErr) {
          log.error(
            `dispatchNotifications: delivered to "${target.name}" but failed to write delivery status: ${statusErr instanceof Error ? statusErr.message : "Unknown"}`
          )
        }
      }
    } catch (err) {
      log.error(
        `dispatchNotifications: failed processing target "${target.name}" (id=${target.id}): ${err instanceof Error ? err.message : "Unknown"}`
      )
    }
  }
}

export function detectEvents(
  ctx: SnapshotContext,
  target: NotificationTargetRow
): NotificationEventType[] {
  const events: NotificationEventType[] = []
  const thresholds = parseThresholds(target.thresholds)

  if (
    target.notifyRatioDrop &&
    checkRatioDelta(
      ctx.previousRatio,
      ctx.currentRatio,
      thresholds.ratioDropDelta ?? RATIO_DROP_DELTA_DEFAULT
    )
  ) {
    events.push("ratio_drop")
  }

  if (target.notifyHitAndRun && checkHnrIncrease(ctx.previousHnrs, ctx.currentHnrs)) {
    events.push("hit_and_run")
  }

  if (target.notifyTrackerDown && ctx.trackerDown) {
    events.push("tracker_down")
  }

  if (
    target.notifyBufferMilestone &&
    checkBufferMilestoneCrossed(
      ctx.currentBufferBytes,
      ctx.previousBufferBytes,
      BigInt(thresholds.bufferMilestoneBytes ?? BUFFER_MILESTONE_DEFAULT_BYTES)
    )
  ) {
    events.push("buffer_milestone")
  }

  if (target.notifyWarned && checkWarnedTransition(ctx.previousWarned, ctx.currentWarned)) {
    events.push("warned")
  }

  if (
    target.notifyRatioDanger &&
    checkRatioBelowMinimumTransition(ctx.previousRatio, ctx.currentRatio, ctx.minimumRatio)
  ) {
    events.push("ratio_danger")
  }

  if (target.notifyZeroSeeding && checkZeroSeeding(ctx.currentSeedingCount, ctx.trackerIsActive)) {
    events.push("zero_seeding")
  }

  if (target.notifyRankChange) {
    const newGroup = checkRankChange(ctx.currentGroup, ctx.previousGroup)
    if (newGroup) events.push("rank_change")
  }

  if (target.notifyAnniversary && checkAnniversaryMilestone(ctx.trackerJoinedAt)) {
    events.push("anniversary")
  }

  if (target.notifyBonusCap) {
    const capLimit = (thresholds?.bonusCapLimit as number | undefined) ?? MAM_BONUS_CAP
    if (
      checkBonusCapReached(
        ctx.platformContext?.currentSeedbonus ?? null,
        ctx.platformContext?.previousSeedbonus ?? null,
        capLimit
      )
    ) {
      events.push("bonus_cap")
    }
  }

  if (target.notifyVipExpiring) {
    const days = (thresholds?.vipExpiringDays as number | undefined) ?? VIP_EXPIRING_DAYS_DEFAULT
    if (checkVipExpiringSoon(ctx.platformContext?.vipUntil ?? null, days)) {
      events.push("vip_expiring")
    }
  }

  if (target.notifyUnsatisfiedLimit) {
    const pct =
      (thresholds?.unsatisfiedLimitPercent as number | undefined) ?? UNSATISFIED_LIMIT_PCT_DEFAULT
    if (
      checkUnsatisfiedLimitApproaching(
        ctx.platformContext?.unsatisfiedCount ?? null,
        ctx.platformContext?.unsatisfiedLimit ?? null,
        pct
      )
    ) {
      events.push("unsatisfied_limit")
    }
  }

  if (target.notifyActiveHnrs) {
    if (
      checkActiveHnrs(
        ctx.platformContext?.inactiveHnrCount ?? null,
        ctx.platformContext?.previousInactiveHnrCount ?? null
      )
    ) {
      events.push("active_hnrs")
    }
  }

  if (target.notifyDownloadDisabled) {
    if (
      checkDownloadDisabled(
        ctx.platformContext?.canDownload ?? null,
        ctx.platformContext?.previousCanDownload ?? null
      )
    ) {
      events.push("download_disabled")
    }
  }

  return events
}

export function buildEventData(
  event: NotificationEventType,
  ctx: SnapshotContext,
  thresholds?: NotificationThresholds | null,
  anniversaryLabel?: string
): Record<string, unknown> {
  switch (event) {
    case "ratio_drop":
      return { previousRatio: ctx.previousRatio, currentRatio: ctx.currentRatio }
    case "hit_and_run":
      return { previousHnrs: ctx.previousHnrs, currentHnrs: ctx.currentHnrs }
    case "tracker_down":
      return { error: ctx.trackerError ?? "Unknown error" }
    case "buffer_milestone":
      return { bufferBytes: Number(ctx.currentBufferBytes ?? 0n) }
    case "warned":
      return {}
    case "ratio_danger":
      return { currentRatio: ctx.currentRatio, minimumRatio: ctx.minimumRatio }
    case "zero_seeding":
      return {}
    case "rank_change":
      return { newGroup: ctx.currentGroup, previousGroup: ctx.previousGroup }
    case "anniversary":
      return { label: anniversaryLabel ?? "Anniversary" }
    case "bonus_cap": {
      const effectiveCap = (thresholds?.bonusCapLimit as number | undefined) ?? MAM_BONUS_CAP
      return { currentBonus: ctx.platformContext?.currentSeedbonus ?? null, capLimit: effectiveCap }
    }
    case "vip_expiring":
      return { vipUntil: ctx.platformContext?.vipUntil ?? null }
    case "unsatisfied_limit":
      return {
        count: ctx.platformContext?.unsatisfiedCount ?? null,
        limit: ctx.platformContext?.unsatisfiedLimit ?? null,
      }
    case "active_hnrs":
      return { count: ctx.platformContext?.inactiveHnrCount ?? null }
    case "download_disabled":
      return {}
    default:
      return {}
  }
}

export async function dispatchPrewarnAlert(
  tracker: { id: number; name: string },
  row: { torrentId: number; name: string },
  targets: NotificationTargetRow[],
  encryptionKey: Buffer,
  storeUsernames: boolean
): Promise<void> {
  const now = new Date()

  for (const target of targets) {
    try {
      if (!target.enabled || !target.notifyPrewarn) continue
      if (target.scope !== null && !target.scope.includes(tracker.id)) continue

      let discordConfig: DiscordConfig | null = null
      let ntfyConfig: NtfyConfig | null = null
      if (target.type === "discord") {
        try {
          const raw = decryptNotificationConfig(target, encryptionKey)
          if (!isDiscordConfig(raw)) {
            log.error(
              `dispatchPrewarnAlert: decrypted config is not a valid DiscordConfig for "${target.name}" (id=${target.id})`
            )
            continue
          }
          discordConfig = raw
        } catch {
          log.error(
            `dispatchPrewarnAlert: cannot decrypt config for notification target "${target.name}" (id=${target.id})`
          )
          continue
        }
      } else if (target.type === "ntfy") {
        try {
          const raw = decryptNotificationConfig(target, encryptionKey)
          if (!isNtfyConfig(raw)) {
            log.error(
              `dispatchPrewarnAlert: decrypted config is not a valid NtfyConfig for "${target.name}" (id=${target.id})`
            )
            continue
          }
          ntfyConfig = raw
        } catch {
          log.error(
            `dispatchPrewarnAlert: cannot decrypt config for notification target "${target.name}" (id=${target.id})`
          )
          continue
        }
      } else {
        log.warn(
          `dispatchPrewarnAlert: skipping unsupported target type "${target.type}" for "${target.name}" (id=${target.id})`
        )
        continue
      }

      const input = {
        eventType: "prewarn_new" as const,
        trackerName: tracker.name,
        includeTrackerName: target.includeTrackerName,
        storeUsernames,
        data: { name: row.name, torrentId: row.torrentId },
      }

      let result: DeliveryResult
      if (discordConfig) {
        const embed = buildDiscordEmbed(input)
        result = await deliverDiscordWebhook(target.id, discordConfig.webhookUrl, [embed])
      } else if (ntfyConfig) {
        const msg = buildNtfyMessage(input)
        result = await deliverNtfy(target.id, ntfyConfig, msg)
      } else {
        continue
      }

      try {
        await db
          .update(notificationTargets)
          .set({
            lastDeliveryStatus: result.status,
            lastDeliveryAt: now,
            lastDeliveryError: result.error ?? null,
          })
          .where(eq(notificationTargets.id, target.id))
      } catch (statusErr) {
        log.error(
          `dispatchPrewarnAlert: delivered to "${target.name}" but failed to write delivery status: ${statusErr instanceof Error ? statusErr.message : "Unknown"}`
        )
      }
    } catch (err) {
      log.error(
        `dispatchPrewarnAlert: failed processing target "${target.name}" (id=${target.id}): ${err instanceof Error ? err.message : "Unknown"}`
      )
    }
  }
}

export interface TorrentAlertData {
  clientId: number
  hash: string
  name: string
  reason: GuardReason
  trackerName: string
  seededHours: number
  ratio: number
  rule: SeedRule
}

export async function dispatchTorrentAlert(
  trackerId: number,
  event: "seed_rule_violation",
  data: TorrentAlertData,
  encryptionKey: Buffer
): Promise<void> {
  const now = new Date()

  let targets: NotificationTargetRow[]
  try {
    targets = await db.select().from(notificationTargets).where(eq(notificationTargets.enabled, true))
  } catch (err) {
    log.error(
      `dispatchTorrentAlert: failed to query targets: ${err instanceof Error ? err.message : "Unknown"}`
    )
    return
  }

  const eligible = targets.filter(
    (t) => t.notifySeedRule && (t.scope === null || t.scope.includes(trackerId))
  )
  if (eligible.length === 0) return

  try {
    const inserted = await db.insert(torrentGuardAlerts).values({ clientId: data.clientId, hash: data.hash, reason: data.reason, trackerId }).onConflictDoNothing({ target: [torrentGuardAlerts.clientId, torrentGuardAlerts.hash, torrentGuardAlerts.reason] }).returning({ id: torrentGuardAlerts.id })
    if (inserted.length === 0) return
  } catch (err) {
    log.error(
      `dispatchTorrentAlert: failed to record dedupe row: ${err instanceof Error ? err.message : "Unknown"}`
    )
    return
  }

  for (const target of eligible) {
    try {
      let discordConfig: DiscordConfig | null = null
      let ntfyConfig: NtfyConfig | null = null
      if (target.type === "discord") {
        try {
          const raw = decryptNotificationConfig(target, encryptionKey)
          if (!isDiscordConfig(raw)) {
            log.error(
              `dispatchTorrentAlert: decrypted config is not a valid DiscordConfig for "${target.name}" (id=${target.id})`
            )
            continue
          }
          discordConfig = raw
        } catch {
          log.error(
            `dispatchTorrentAlert: cannot decrypt config for notification target "${target.name}" (id=${target.id})`
          )
          continue
        }
      } else if (target.type === "ntfy") {
        try {
          const raw = decryptNotificationConfig(target, encryptionKey)
          if (!isNtfyConfig(raw)) {
            log.error(
              `dispatchTorrentAlert: decrypted config is not a valid NtfyConfig for "${target.name}" (id=${target.id})`
            )
            continue
          }
          ntfyConfig = raw
        } catch {
          log.error(
            `dispatchTorrentAlert: cannot decrypt config for notification target "${target.name}" (id=${target.id})`
          )
          continue
        }
      } else {
        log.warn(
          `dispatchTorrentAlert: skipping unsupported target type "${target.type}" for "${target.name}" (id=${target.id})`
        )
        continue
      }

      const input = {
        eventType: event,
        trackerName: data.trackerName,
        includeTrackerName: target.includeTrackerName,
        storeUsernames: true,
        data: data as unknown as Record<string, unknown>,
      }

      let result: DeliveryResult
      if (discordConfig) {
        const embed = buildDiscordEmbed(input)
        result = await deliverDiscordWebhook(target.id, discordConfig.webhookUrl, [embed])
      } else if (ntfyConfig) {
        const msg = buildNtfyMessage(input)
        result = await deliverNtfy(target.id, ntfyConfig, msg)
      } else {
        continue
      }

      try {
        await db
          .update(notificationTargets)
          .set({
            lastDeliveryStatus: result.status,
            lastDeliveryAt: now,
            lastDeliveryError: result.error ?? null,
          })
          .where(eq(notificationTargets.id, target.id))
      } catch (statusErr) {
        log.error(
          `dispatchTorrentAlert: delivered to "${target.name}" but failed to write delivery status: ${statusErr instanceof Error ? statusErr.message : "Unknown"}`
        )
      }
    } catch (err) {
      log.error(
        `dispatchTorrentAlert: failed processing target "${target.name}" (id=${target.id}): ${err instanceof Error ? err.message : "Unknown"}`
      )
    }
  }
}
