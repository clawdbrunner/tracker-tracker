// src/lib/notifications/deliver.ts

import { sanitizeNetworkError } from "@/lib/error-utils"
import { NOTIFICATION_COOLDOWN_MAX_MS } from "@/lib/limits"
import { log } from "@/lib/logger"
import type { DiscordEmbed, NtfyMessage } from "./payload"
import type { NtfyConfig } from "./types"

export interface CircuitState {
  failures: number
  openUntil: Date | null
}

// HMR-safe circuit breaker state — one per notification target
const g = globalThis as typeof globalThis & {
  __notificationCircuits?: Map<number, CircuitState>
}
function getCircuits(): Map<number, CircuitState> {
  if (!g.__notificationCircuits) g.__notificationCircuits = new Map<number, CircuitState>()
  return g.__notificationCircuits
}

const MAX_FAILURES = 3
const DEFAULT_COOLDOWN_MS = 60_000

export function getCircuitState(targetId: number): CircuitState {
  return getCircuits().get(targetId) ?? { failures: 0, openUntil: null }
}

export function resetCircuitBreaker(targetId: number): void {
  getCircuits().delete(targetId)
}

function isCircuitOpen(targetId: number): boolean {
  const state = getCircuitState(targetId)
  if (!state.openUntil) return false
  if (new Date() > state.openUntil) {
    resetCircuitBreaker(targetId)
    return false
  }
  return true
}

function recordFailure(targetId: number, retryAfterMs?: number): void {
  const circuits = getCircuits()
  const state = circuits.get(targetId) ?? { failures: 0, openUntil: null }
  state.failures++
  if (state.failures >= MAX_FAILURES) {
    const cooldown = retryAfterMs ?? DEFAULT_COOLDOWN_MS
    state.openUntil = new Date(Date.now() + cooldown)
    log.warn(`Notification circuit breaker opened for target ${targetId} — ${cooldown}ms cooldown`)
  }
  circuits.set(targetId, state)
}

function recordSuccess(targetId: number): void {
  resetCircuitBreaker(targetId)
}

export interface DeliveryResult {
  success: boolean
  status: "delivered" | "failed" | "rate_limited"
  error?: string
}

export async function deliverDiscordWebhook(
  targetId: number,
  webhookUrl: string,
  embeds: DiscordEmbed[]
): Promise<DeliveryResult> {
  if (isCircuitOpen(targetId)) {
    return { success: false, status: "failed", error: "Circuit breaker open — skipping delivery" }
  }

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds }),
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    })

    if (res.ok) {
      recordSuccess(targetId)
      return { success: true, status: "delivered" }
    }

    if (res.status === 429) {
      const rawRetryAfter = Number(res.headers.get("Retry-After") ?? "60")
      const retryAfter = Math.min(
        Number.isFinite(rawRetryAfter) ? rawRetryAfter * 1000 : 60_000,
        NOTIFICATION_COOLDOWN_MAX_MS
      ) // cap at 5 min
      recordFailure(targetId, retryAfter)
      log.warn(`Discord rate limit for target ${targetId} — retry after ${retryAfter}ms`)
      return { success: false, status: "rate_limited", error: "Rate limited by Discord" }
    }

    const raw = `Webhook API error: ${res.status} ${res.statusText}`
    log.error(`Notification delivery failed for target ${targetId}: ${raw}`)
    recordFailure(targetId)
    return { success: false, status: "failed", error: sanitizeNetworkError(raw, "Delivery failed") }
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Unknown error"
    log.error(`Notification delivery failed for target ${targetId}: ${raw}`)
    recordFailure(targetId)
    return { success: false, status: "failed", error: sanitizeNetworkError(raw, "Delivery failed") }
  }
}

export async function deliverNtfy(targetId: number, config: NtfyConfig, msg: NtfyMessage): Promise<DeliveryResult> {
  if (isCircuitOpen(targetId)) {
    return { success: false, status: "failed", error: "Circuit breaker open — skipping delivery" }
  }

  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    Title: msg.title.replace(/[\r\n]/g, ""),
    Priority: String(msg.priority),
    Tags: msg.tags.join(",").replace(/[\r\n]/g, ""),
  }
  if (config.token) headers.Authorization = `Bearer ${config.token}`

  try {
    const res = await fetch(config.topicUrl, {
      method: "POST",
      headers,
      body: msg.body,
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    })

    if (res.ok) {
      recordSuccess(targetId)
      return { success: true, status: "delivered" }
    }

    if (res.status === 429) {
      const rawRetryAfter = Number(res.headers.get("Retry-After") ?? "60")
      const retryAfter = Math.min(
        Number.isFinite(rawRetryAfter) ? rawRetryAfter * 1000 : 60_000,
        NOTIFICATION_COOLDOWN_MAX_MS
      )
      recordFailure(targetId, retryAfter)
      log.warn(`ntfy rate limit for target ${targetId} — retry after ${retryAfter}ms`)
      return { success: false, status: "rate_limited", error: "Rate limited by ntfy" }
    }

    log.error(`ntfy delivery failed for target ${targetId}: HTTP ${res.status}`)
    recordFailure(targetId)
    return {
      success: false,
      status: "failed",
      error: sanitizeNetworkError(`ntfy API error: ${res.status}`, "Delivery failed"),
    }
  } catch (err) {
    log.error(`ntfy delivery failed for target ${targetId}: ${err instanceof Error ? err.name : "Error"}`)
    recordFailure(targetId)
    return { success: false, status: "failed", error: "Delivery failed" }
  }
}
