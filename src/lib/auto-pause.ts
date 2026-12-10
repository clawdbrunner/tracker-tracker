// src/lib/auto-pause.ts
//
// Functions: sanitizeErrorDetail, isAutoPaused, getAutoResumeAttempt, getAutoResumeBackoffMs,
//            getNextAutoResumeAt, isAutoResumeDue, getRealertIntervalMs, shouldSendStillPausedAlert,
//            notifyAutoPaused, notifyStillPaused, notifyRecovered
// Constants: POLL_FAILURE_THRESHOLD, AUTO_RESUME_BASE_MS, AUTO_RESUME_MAX_MS
//
// Auto-pause recovery policy for the tracker circuit breaker.
//
// A tracker is "auto-paused" when pausedAt is set AND userPausedAt is NULL.
// The scheduler retries auto-paused trackers on an exponential backoff
// (30m -> 1h -> 2h -> 4h -> capped 6h). The attempt index is derived from
// stored state: consecutiveFailures - POLL_FAILURE_THRESHOLD (each failed
// retry increments consecutiveFailures), measured from lastErrorAt.
// User-paused trackers are never retried, resumed, or alerted on here.

import { sendOpsAlert } from "@/lib/alert-notifier"

export const POLL_FAILURE_THRESHOLD = 4

export const AUTO_RESUME_BASE_MS = 30 * 60 * 1000
export const AUTO_RESUME_MAX_MS = 6 * 60 * 60 * 1000

const DEFAULT_REALERT_HOURS = 6
const MAX_ERROR_DETAIL = 300

interface PauseFields {
  pausedAt: Date | null
  userPausedAt: Date | null
  consecutiveFailures: number
  lastErrorAt: Date | null
  autoPauseAlertedAt?: Date | null
}

// ── Sanitization ─────────────────────────────────────────────────────────────

const SECRET_KEY_NAMES =
  "[\\w-]*(?:token|api[_-]?key|apikey|passkey|password|passwd|secret|session(?:[_-]?id)?|sid|mam_id|cookie|auth[_-]?key|pass|uid)"

/**
 * Make an arbitrary error string safe for logs and external alerts:
 * URLs reduced to their origin, auth headers / cookies / key=value secrets
 * and long opaque strings redacted, whitespace collapsed, truncated.
 */
export function sanitizeErrorDetail(raw: unknown, max = MAX_ERROR_DETAIL): string {
  let s = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : String(raw ?? "")

  // URLs → origin only (drops userinfo, path, query: any of which can carry tokens)
  s = s.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (m) => {
    try {
      const u = new URL(m)
      const rest = u.pathname.length > 1 || u.search || u.hash ? "/[redacted]" : ""
      return `${u.protocol}//${u.host}${rest}`
    } catch {
      return "[url redacted]"
    }
  })
  // Header-style secrets: everything up to end of line / quote
  s = s.replace(
    /\b(set-cookie|cookie|authorization|proxy-authorization|x-api-key|api-key)\s*[:=]\s*[^\n\r"']*/gi,
    "$1: [redacted]"
  )
  // Bearer/Basic credentials anywhere
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
  // key=value / key: value / "key":"value" where key looks secret
  s = s.replace(
    new RegExp(`(["']?)\\b(${SECRET_KEY_NAMES})\\1(\\s*[:=]\\s*)(["']?)[^\\s"'&;,}]+\\4`, "gi"),
    "$1$2$1$3$4[redacted]$4"
  )
  // Long opaque blobs (hex keys, JWTs, base64 session ids)
  s = s.replace(/\b[A-Fa-f0-9]{24,}\b/g, "[redacted]")
  s = s.replace(/[A-Za-z0-9_\-+/=.]{32,}/g, "[redacted]")

  s = s.replace(/\s+/g, " ").trim()
  if (s.length > max) s = `${s.slice(0, max - 1)}…`
  return s
}

// ── Backoff ──────────────────────────────────────────────────────────────────

export function isAutoPaused(t: Pick<PauseFields, "pausedAt" | "userPausedAt">): boolean {
  return !!t.pausedAt && !t.userPausedAt
}

/** 0 for the first retry after the pause, +1 per failed retry. */
export function getAutoResumeAttempt(consecutiveFailures: number): number {
  return Math.max(0, consecutiveFailures - POLL_FAILURE_THRESHOLD)
}

/** 30m, 1h, 2h, 4h, then capped at 6h. */
export function getAutoResumeBackoffMs(attempt: number): number {
  const n = Math.max(0, Math.min(attempt, 16))
  return Math.min(AUTO_RESUME_BASE_MS * 2 ** n, AUTO_RESUME_MAX_MS)
}

export function getNextAutoResumeAt(t: PauseFields): Date | null {
  if (!isAutoPaused(t)) return null
  const base = (t.lastErrorAt ?? t.pausedAt) as Date
  const backoff = getAutoResumeBackoffMs(getAutoResumeAttempt(t.consecutiveFailures))
  return new Date(new Date(base).getTime() + backoff)
}

export function isAutoResumeDue(t: PauseFields, now: number = Date.now()): boolean {
  const next = getNextAutoResumeAt(t)
  return next !== null && now >= next.getTime()
}

// ── Alerting ─────────────────────────────────────────────────────────────────

/** TT_ALERT_REPEAT_HOURS (default 6): "still paused" threshold and minimum re-alert spacing. */
export function getRealertIntervalMs(): number {
  const hours = Number.parseFloat(process.env.TT_ALERT_REPEAT_HOURS ?? "")
  const h = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_REALERT_HOURS
  return h * 60 * 60 * 1000
}

export function shouldSendStillPausedAlert(t: PauseFields, now: number = Date.now()): boolean {
  if (!isAutoPaused(t)) return false
  const interval = getRealertIntervalMs()
  const pausedFor = now - new Date(t.pausedAt as Date).getTime()
  if (pausedFor < interval) return false
  const last = t.autoPauseAlertedAt ? new Date(t.autoPauseAlertedAt).getTime() : null
  return last === null || now - last >= interval
}

interface AlertSubject {
  name: string
  lastError: string | null | undefined
  pausedAt: Date | null
}

function formatAlertBody(t: AlertSubject, now: number): string {
  const since = t.pausedAt ? new Date(t.pausedAt) : null
  const hours = since ? ((now - since.getTime()) / 3_600_000).toFixed(1) : "?"
  return [
    `Tracker: ${t.name}`,
    `Last error: ${sanitizeErrorDetail(t.lastError ?? "unknown") || "unknown"}`,
    `Paused since: ${since ? since.toISOString() : "unknown"} (${hours}h)`,
  ].join("\n")
}

export function notifyAutoPaused(t: AlertSubject, now: number = Date.now()): Promise<boolean> {
  return sendOpsAlert({
    title: `Tracker auto-paused: ${t.name}`,
    body: `${formatAlertBody(t, now)}\nPolling will be retried automatically with backoff.`,
    priority: 4,
    tags: ["warning"],
  })
}

export function notifyStillPaused(t: AlertSubject, now: number = Date.now()): Promise<boolean> {
  return sendOpsAlert({
    title: `Tracker still paused: ${t.name}`,
    body: formatAlertBody(t, now),
    priority: 4,
    tags: ["warning"],
  })
}

export function notifyRecovered(t: AlertSubject): Promise<boolean> {
  const since = t.pausedAt ? new Date(t.pausedAt) : null
  return sendOpsAlert({
    title: `Tracker recovered: ${t.name}`,
    body: `Tracker: ${t.name}\nPolling resumed after auto-pause${since ? ` (paused since ${since.toISOString()})` : ""}.`,
    priority: 3,
    tags: ["white_check_mark"],
  })
}
