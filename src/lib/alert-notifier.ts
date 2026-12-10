// src/lib/alert-notifier.ts
//
// Functions: getAlertNotifier, sendOpsAlert, _resetAlertNotifierForTest
//
// Minimal, pluggable operator-alert notifier used by the tracker auto-pause
// path. Independent of the user-configured notification targets: it is driven
// purely by env so it works even when the app UI is unreachable.
//
//   TT_ALERT_NTFY_URL    full ntfy topic URL (e.g. https://ntfy.sh/my-topic)
//   TT_ALERT_NTFY_TOKEN  optional; sent as the Authorization header
//                        ("Bearer <token>" unless it already has a scheme)
//
// When TT_ALERT_NTFY_URL is unset the notifier is a no-op that logs once.
// The URL and token are never logged.

import { log } from "@/lib/logger"

export interface OpsAlert {
  title: string
  body: string
  /** ntfy priority 1-5 (default 3) */
  priority?: number
  tags?: string[]
}

export interface AlertNotifier {
  readonly kind: "ntfy" | "noop"
  send(alert: OpsAlert): Promise<boolean>
}

const NTFY_TIMEOUT_MS = 10_000

const g = globalThis as typeof globalThis & { __alertNoopLogged?: boolean }

function authHeader(token: string): string {
  return /^(Bearer|Basic)\s/i.test(token) ? token : `Bearer ${token}`
}

function createNtfyNotifier(url: string, token: string | undefined): AlertNotifier {
  return {
    kind: "ntfy",
    async send(alert) {
      const headers: Record<string, string> = {
        "Content-Type": "text/plain; charset=utf-8",
        Title: alert.title,
        Priority: String(alert.priority ?? 3),
      }
      if (alert.tags?.length) headers.Tags = alert.tags.join(",")
      if (token) headers.Authorization = authHeader(token)
      try {
        const res = await fetch(url, {
          method: "POST",
          headers,
          body: alert.body,
          signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
        })
        if (!res.ok) {
          log.warn({ status: res.status, title: alert.title }, "ops alert delivery failed (ntfy)")
          return false
        }
        return true
      } catch (err) {
        // Deliberately log only the error name; messages from fetch can echo the URL.
        log.warn(
          { error: err instanceof Error ? err.name : "unknown", title: alert.title },
          "ops alert delivery failed (ntfy)"
        )
        return false
      }
    },
  }
}

const noopNotifier: AlertNotifier = {
  kind: "noop",
  async send(alert) {
    if (!g.__alertNoopLogged) {
      g.__alertNoopLogged = true
      log.info(
        { title: alert.title },
        "TT_ALERT_NTFY_URL not set; ops alerts are disabled (logged once)"
      )
    }
    return false
  },
}

/** Resolve the notifier from env at call time (so config changes need no code path changes). */
export function getAlertNotifier(): AlertNotifier {
  const url = process.env.TT_ALERT_NTFY_URL?.trim()
  if (!url) return noopNotifier
  const token = process.env.TT_ALERT_NTFY_TOKEN?.trim() || undefined
  return createNtfyNotifier(url, token)
}

/** Send an ops alert; never throws. */
export async function sendOpsAlert(alert: OpsAlert): Promise<boolean> {
  try {
    return await getAlertNotifier().send(alert)
  } catch {
    return false
  }
}

/** Exposed for testing: re-arm the "log once" flag of the no-op notifier. */
export function _resetAlertNotifierForTest(): void {
  g.__alertNoopLogged = false
}
