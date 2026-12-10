// src/lib/__tests__/auto-pause.test.ts
//
// Tests for tracker auto-pause recovery + ops alerting:
//   auto-pause.ts      — backoff schedule, due derivation, re-alert policy, sanitizeErrorDetail
//   alert-notifier.ts  — ntfy POST, no-op when env unset (logs once)
//   tracker-scheduler  — end-to-end lifecycle against a stateful in-memory fake of the trackers row:
//                        4 failures -> auto-pause -> one alert; backoff retries; recovery; no-spam;
//                        user-paused trackers never polled/resumed/alerted; secrets never leak.
//
// No network (fetch is stubbed), no real DB (db is mocked).

import { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
  },
}))

vi.mock("@/lib/adapters", () => ({
  getAdapter: vi.fn(),
  buildFetchOptions: vi.fn().mockReturnValue({}),
}))

vi.mock("@/lib/crypto", () => ({
  decrypt: vi.fn().mockReturnValue("plain-token"),
  encrypt: vi.fn(),
}))

vi.mock("@/lib/privacy", () => ({
  maskUsername: vi.fn((v: string) => `▓${v.length}`),
}))

vi.mock("@/lib/tunnel", () => ({
  buildProxyAgentFromSettings: vi.fn().mockReturnValue(undefined),
}))

vi.mock("@/lib/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock("@/lib/alert-pruning", () => ({
  pruneDismissedAlerts: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@/lib/server-data", () => ({
  recordDatabaseSize: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@/data/tracker-registry", () => ({
  findRegistryEntry: vi.fn().mockReturnValue(undefined),
}))

vi.mock("node-cron", () => ({
  default: { schedule: vi.fn().mockReturnValue({ stop: vi.fn() }) },
}))

vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchNotifications: vi.fn().mockResolvedValue(undefined),
}))

import { getAdapter } from "@/lib/adapters"
import { _resetAlertNotifierForTest, getAlertNotifier, sendOpsAlert } from "@/lib/alert-notifier"
import {
  AUTO_RESUME_MAX_MS,
  getAutoResumeBackoffMs,
  getNextAutoResumeAt,
  getRealertIntervalMs,
  isAutoResumeDue,
  sanitizeErrorDetail,
  shouldSendStillPausedAlert,
} from "@/lib/auto-pause"
import { db } from "@/lib/db"
import { log } from "@/lib/logger"
import { POLL_FAILURE_THRESHOLD, pollAllTrackers, pollTracker } from "@/lib/tracker-scheduler"

// ---------------------------------------------------------------------------
// Constants / helpers
// ---------------------------------------------------------------------------

const KEY = Buffer.alloc(32, 7)
const MIN = 60_000
const HOUR = 60 * MIN
const T0 = new Date("2026-12-01T00:00:00.000Z").getTime()
const NTFY_URL = "https://ntfy.example/tt-alerts-topic"

const SECRETS = {
  token: "SECRETTOKEN123abc",
  cookie: "COOKIEVAL999xyz",
  bearer: "BEARERSECRETqwe",
  passkey: "PASSKEY0001zz",
}
const SECRET_ERROR = `GET https://tracker.example/api/user?api_token=${SECRETS.token} failed (500); Cookie: mam_id=${SECRETS.cookie}; Authorization: Bearer ${SECRETS.bearer}; passkey=${SECRETS.passkey}`

interface FakeRow {
  id: number
  name: string
  baseUrl: string
  apiPath: string
  platformType: string
  encryptedApiToken: string
  isActive: boolean
  useProxy: boolean
  remoteUserId: number | null
  platformMeta: string | null
  joinedAt: string | null
  lastPolledAt: Date | null
  lastError: string | null
  lastErrorAt: Date | null
  consecutiveFailures: number
  pausedAt: Date | null
  userPausedAt: Date | null
  autoPauseAlertedAt: Date | null
  updatedAt: Date
}

let row: FakeRow
const failureSetArgs: Record<string, unknown>[] = []

function makeRow(overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    id: 1,
    name: "Aither",
    baseUrl: "https://aither.example",
    apiPath: "/api/user",
    platformType: "unit3d",
    encryptedApiToken: "enc",
    isActive: true,
    useProxy: false,
    remoteUserId: null,
    platformMeta: null,
    joinedAt: null,
    lastPolledAt: new Date(T0 - 2 * HOUR),
    lastError: null,
    lastErrorAt: null,
    consecutiveFailures: 0,
    pausedAt: null,
    userPausedAt: null,
    autoPauseAlertedAt: null,
    updatedAt: new Date(T0),
    ...overrides,
  }
}

const SETTINGS = {
  storeUsernames: true,
  snapshotRetentionDays: null,
  trackerPollIntervalMinutes: 60,
  proxyEnabled: false,
  proxyType: "socks5",
  proxyHost: null,
  proxyPort: 1080,
  proxyUsername: null,
  encryptedProxyPassword: null,
}

/** Thenable query chain: every builder method returns itself, awaiting resolves `rows`. */
function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {}
  for (const m of ["from", "where", "orderBy", "limit", "onConflictDoUpdate"]) {
    c[m] = vi.fn(() => c)
  }
  c.returning = vi.fn(() => Promise.resolve(rows))
  // biome-ignore lint/suspicious/noThenProperty: intentional thenable to mimic drizzle builders
  c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
    Promise.resolve(rows).then(res, rej)
  return c
}

/**
 * Apply an update's `set` payload to the in-memory row. The failure path uses SQL
 * expressions; emulate their documented semantics (asserted separately below):
 *   consecutiveFailures = cf + 1
 *   pausedAt            = COALESCE(pausedAt, cf+1 >= T ? now : NULL)
 *   autoPauseAlertedAt  = (pausedAt IS NULL AND userPausedAt IS NULL AND cf+1 >= T) ? now : prev
 */
function applySet(arg: Record<string, unknown>) {
  if (typeof arg.lastError === "string") {
    failureSetArgs.push(arg)
    const prev = { ...row }
    const now = arg.lastErrorAt as Date
    row.consecutiveFailures = prev.consecutiveFailures + 1
    row.pausedAt =
      prev.pausedAt ?? (row.consecutiveFailures >= POLL_FAILURE_THRESHOLD ? now : null)
    row.autoPauseAlertedAt =
      !prev.pausedAt && !prev.userPausedAt && row.consecutiveFailures >= POLL_FAILURE_THRESHOLD
        ? now
        : prev.autoPauseAlertedAt
    row.lastError = arg.lastError
    row.lastErrorAt = now
    return
  }
  for (const [k, v] of Object.entries(arg)) {
    if (!(v instanceof SQL)) (row as unknown as Record<string, unknown>)[k] = v
  }
}

function installFakeDb() {
  ;(db.select as ReturnType<typeof vi.fn>).mockImplementation((cols?: Record<string, unknown>) => {
    if (cols && "storeUsernames" in cols && "trackerPollIntervalMinutes" in cols)
      return chain([SETTINGS])
    if (cols && "ratio" in cols) return chain([]) // previous snapshot
    if (cols && "consecutiveFailures" in cols) return chain([{ ...row }])
    return chain([]) // notification targets etc.
  })
  ;(db.update as ReturnType<typeof vi.fn>).mockImplementation(() => {
    const c = chain([])
    c.set = vi.fn((arg: Record<string, unknown>) => {
      applySet(arg)
      c.returning = vi.fn(() =>
        Promise.resolve([
          { consecutiveFailures: row.consecutiveFailures, pausedAt: row.pausedAt },
        ])
      )
      return c
    })
    return c
  })
  ;(db.insert as ReturnType<typeof vi.fn>).mockImplementation(() => {
    const c = chain([])
    c.values = vi.fn(() => c)
    return c
  })
  ;(db.delete as ReturnType<typeof vi.fn>).mockImplementation(() => chain([]))
}

const STATS = {
  uploadedBytes: 1000n,
  downloadedBytes: 500n,
  ratio: 2,
  bufferBytes: 500n,
  seedingCount: 5,
  leechingCount: 0,
  seedbonus: null,
  hitAndRuns: null,
  requiredRatio: null,
  warned: false,
  freeleechTokens: null,
  shareScore: null,
  username: "user",
  group: "User",
}

function adapterFailing(message = SECRET_ERROR) {
  const a = { fetchStats: vi.fn().mockRejectedValue(new Error(message)) }
  ;(getAdapter as ReturnType<typeof vi.fn>).mockReturnValue(a)
  return a
}

function adapterSucceeding() {
  const a = { fetchStats: vi.fn().mockResolvedValue(STATS) }
  ;(getAdapter as ReturnType<typeof vi.fn>).mockReturnValue(a)
  return a
}

const fetchMock = vi.fn()

function alertTitles(): string[] {
  return fetchMock.mock.calls.map(
    (c) => ((c[1] as RequestInit).headers as Record<string, string>).Title
  )
}

function setNow(ms: number) {
  vi.setSystemTime(new Date(ms))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ["Date"] })
  setNow(T0)
  failureSetArgs.length = 0
  row = makeRow()
  installFakeDb()
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 }))
  vi.stubGlobal("fetch", fetchMock)
  vi.stubEnv("TT_ALERT_NTFY_URL", NTFY_URL)
  vi.stubEnv("TT_ALERT_NTFY_TOKEN", "tk_ntfy_secret")
  vi.stubEnv("TT_ALERT_REPEAT_HOURS", "")
  _resetAlertNotifierForTest()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// ---------------------------------------------------------------------------
// Pure policy
// ---------------------------------------------------------------------------

describe("auto-resume backoff schedule", () => {
  it("is 30m -> 1h -> 2h -> 4h -> capped at 6h", () => {
    expect([0, 1, 2, 3, 4, 5, 20, 1000].map(getAutoResumeBackoffMs)).toEqual([
      30 * MIN,
      HOUR,
      2 * HOUR,
      4 * HOUR,
      6 * HOUR,
      6 * HOUR,
      6 * HOUR,
      6 * HOUR,
    ])
    expect(AUTO_RESUME_MAX_MS).toBe(6 * HOUR)
  })

  it("derives the attempt from consecutiveFailures and measures from lastErrorAt", () => {
    const base = {
      pausedAt: new Date(T0),
      userPausedAt: null,
      lastErrorAt: new Date(T0 + HOUR),
    }
    expect(getNextAutoResumeAt({ ...base, consecutiveFailures: 4 })?.getTime()).toBe(
      T0 + HOUR + 30 * MIN
    )
    expect(getNextAutoResumeAt({ ...base, consecutiveFailures: 6 })?.getTime()).toBe(
      T0 + HOUR + 2 * HOUR
    )
    expect(isAutoResumeDue({ ...base, consecutiveFailures: 4 }, T0 + HOUR + 29 * MIN)).toBe(false)
    expect(isAutoResumeDue({ ...base, consecutiveFailures: 4 }, T0 + HOUR + 30 * MIN)).toBe(true)
  })

  it("never schedules a user-paused or unpaused tracker", () => {
    const t = { consecutiveFailures: 9, lastErrorAt: new Date(T0) }
    expect(
      getNextAutoResumeAt({ ...t, pausedAt: new Date(T0), userPausedAt: new Date(T0) })
    ).toBeNull()
    expect(getNextAutoResumeAt({ ...t, pausedAt: null, userPausedAt: null })).toBeNull()
  })

  it("re-alert interval defaults to 6h and is configurable via TT_ALERT_REPEAT_HOURS", () => {
    expect(getRealertIntervalMs()).toBe(6 * HOUR)
    vi.stubEnv("TT_ALERT_REPEAT_HOURS", "2")
    expect(getRealertIntervalMs()).toBe(2 * HOUR)
    vi.stubEnv("TT_ALERT_REPEAT_HOURS", "nonsense")
    expect(getRealertIntervalMs()).toBe(6 * HOUR)
  })

  it("still-paused alert requires >N hours paused and >N hours since the last alert", () => {
    const t = {
      pausedAt: new Date(T0),
      userPausedAt: null,
      consecutiveFailures: 6,
      lastErrorAt: new Date(T0),
      autoPauseAlertedAt: new Date(T0),
    }
    expect(shouldSendStillPausedAlert(t, T0 + 6 * HOUR - 1)).toBe(false)
    expect(shouldSendStillPausedAlert(t, T0 + 6 * HOUR)).toBe(true)
    expect(
      shouldSendStillPausedAlert({ ...t, autoPauseAlertedAt: new Date(T0 + 6 * HOUR) }, T0 + 9 * HOUR)
    ).toBe(false)
    expect(shouldSendStillPausedAlert({ ...t, userPausedAt: new Date(T0) }, T0 + 99 * HOUR)).toBe(
      false
    )
  })
})

describe("sanitizeErrorDetail", () => {
  it("removes tokens, cookies, bearer creds and URL paths/queries but keeps the host", () => {
    const out = sanitizeErrorDetail(SECRET_ERROR)
    for (const s of Object.values(SECRETS)) expect(out).not.toContain(s)
    expect(out).toContain("https://tracker.example")
    expect(out).toContain("failed (500)")
  })

  it("redacts userinfo, JSON secrets and long opaque blobs", () => {
    const out = sanitizeErrorDetail(
      `https://user:hunter2@h.example/x {"apikey":"abc123def"} sid=${"a".repeat(40)} ${"f0".repeat(16)}`
    )
    expect(out).not.toContain("hunter2")
    expect(out).not.toContain("abc123def")
    expect(out).not.toContain("a".repeat(40))
    expect(out).not.toContain("f0".repeat(16))
  })

  it("truncates to 300 chars and keeps harmless messages intact", () => {
    expect(sanitizeErrorDetail("x ".repeat(400)).length).toBeLessThanOrEqual(300)
    expect(sanitizeErrorDetail("Failed to connect to aither.cc: ECONNREFUSED")).toBe(
      "Failed to connect to aither.cc: ECONNREFUSED"
    )
  })
})

describe("alert notifier", () => {
  it("is a no-op that logs once when TT_ALERT_NTFY_URL is unset", async () => {
    vi.stubEnv("TT_ALERT_NTFY_URL", "")
    expect(getAlertNotifier().kind).toBe("noop")
    expect(await sendOpsAlert({ title: "a", body: "b" })).toBe(false)
    expect(await sendOpsAlert({ title: "c", body: "d" })).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    const noopLogs = (log.info as ReturnType<typeof vi.fn>).mock.calls.filter((c) =>
      String(c[1]).includes("TT_ALERT_NTFY_URL not set")
    )
    expect(noopLogs).toHaveLength(1)
  })

  it("POSTs to the ntfy URL with the token as Authorization, never logging URL/token", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
    expect(await sendOpsAlert({ title: "T", body: "B", tags: ["warning"] })).toBe(false)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(NTFY_URL)
    expect(init.method).toBe("POST")
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tk_ntfy_secret")
    const logged = JSON.stringify((log.warn as ReturnType<typeof vi.fn>).mock.calls)
    expect(logged).not.toContain("tk_ntfy_secret")
    expect(logged).not.toContain("tt-alerts-topic")
  })
})

// ---------------------------------------------------------------------------
// Scheduler lifecycle
// ---------------------------------------------------------------------------

describe("auto-pause lifecycle via scheduler", () => {
  it("4 consecutive failures auto-pause the tracker and fire exactly one alert", async () => {
    const adapter = adapterFailing()
    for (let i = 0; i < POLL_FAILURE_THRESHOLD; i++) {
      setNow(T0 + i * HOUR)
      await pollTracker(1, KEY, false)
    }
    expect(row.pausedAt?.getTime()).toBe(T0 + 3 * HOUR)
    expect(row.userPausedAt).toBeNull()
    expect(alertTitles()).toEqual(["Tracker auto-paused: Aither"])
    const body = String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)
    expect(body).toContain("Tracker: Aither")
    expect(body).toContain("Paused since: 2026-12-01T03:00:00.000Z")

    // Next scheduler ticks before the first backoff elapses: no poll, no alert
    setNow(T0 + 3 * HOUR + 25 * MIN)
    await pollAllTrackers(KEY)
    expect(adapter.fetchStats).toHaveBeenCalledTimes(POLL_FAILURE_THRESHOLD)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("failure update keeps pausedAt via COALESCE (pause time does not move on retries)", async () => {
    adapterFailing()
    await pollTracker(1, KEY, false)
    const q = new PgDialect().sqlToQuery(failureSetArgs[0]?.pausedAt as SQL)
    expect(q.sql).toMatch(/^COALESCE\("trackers"."paused_at", CASE WHEN/)
    const a = new PgDialect().sqlToQuery(failureSetArgs[0]?.autoPauseAlertedAt as SQL)
    expect(a.sql).toContain('"trackers"."user_paused_at" IS NULL')
  })

  it("retry success resumes: clears pausedAt/consecutiveFailures and sends one recovered notice", async () => {
    row = makeRow({
      consecutiveFailures: 4,
      pausedAt: new Date(T0),
      lastErrorAt: new Date(T0),
      lastError: "Poll failed",
      autoPauseAlertedAt: new Date(T0),
    })
    const adapter = adapterSucceeding()

    setNow(T0 + 29 * MIN)
    await pollAllTrackers(KEY)
    expect(adapter.fetchStats).not.toHaveBeenCalled()

    setNow(T0 + 30 * MIN)
    await pollAllTrackers(KEY)
    expect(adapter.fetchStats).toHaveBeenCalledTimes(1)
    expect(row.pausedAt).toBeNull()
    expect(row.consecutiveFailures).toBe(0)
    expect(row.lastError).toBeNull()
    expect(row.autoPauseAlertedAt).toBeNull()
    expect(row.userPausedAt).toBeNull()
    expect(alertTitles()).toEqual(["Tracker recovered: Aither"])

    // Healthy again: next tick only polls on the normal interval, no extra notices
    setNow(T0 + 35 * MIN)
    await pollAllTrackers(KEY)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("retry failure stays paused, advances backoff, and only re-alerts once per N hours", async () => {
    row = makeRow({
      consecutiveFailures: 4,
      pausedAt: new Date(T0),
      lastErrorAt: new Date(T0),
      lastError: "Poll failed",
      autoPauseAlertedAt: new Date(T0),
    })
    const adapter = adapterFailing()
    const pollTimes: number[] = []
    const alertTimes: number[] = []

    // Cron ticks every 5 minutes for 13 hours
    for (let t = T0 + 5 * MIN; t <= T0 + 13 * HOUR; t += 5 * MIN) {
      setNow(t)
      const polls = adapter.fetchStats.mock.calls.length
      const alerts = fetchMock.mock.calls.length
      await pollAllTrackers(KEY)
      if (adapter.fetchStats.mock.calls.length > polls) pollTimes.push(t - T0)
      if (fetchMock.mock.calls.length > alerts) alertTimes.push(t - T0)
      expect(row.pausedAt?.getTime()).toBe(T0) // never cleared, never moved
    }

    // Retries at +30m, then gaps of 1h, 2h, 4h, 6h (capped)
    expect(pollTimes).toEqual([
      30 * MIN,
      90 * MIN,
      3 * HOUR + 30 * MIN,
      7 * HOUR + 30 * MIN,
      13 * HOUR + 30 * MIN,
    ].filter((x) => x <= 13 * HOUR))
    expect(row.consecutiveFailures).toBe(4 + pollTimes.length)

    // No alert on any failed retry; only "still paused" at 6h and 12h
    expect(alertTitles()).toEqual(["Tracker still paused: Aither", "Tracker still paused: Aither"])
    expect(alertTimes).toEqual([6 * HOUR, 12 * HOUR])
  })

  it("never polls, resumes or alerts on a user-paused tracker", async () => {
    for (const pausedAt of [null, new Date(T0 - 48 * HOUR)]) {
      row = makeRow({
        userPausedAt: new Date(T0 - 48 * HOUR),
        pausedAt,
        consecutiveFailures: pausedAt ? 9 : 0,
        lastErrorAt: pausedAt,
        autoPauseAlertedAt: null,
      })
      const before = { ...row }
      const adapter = adapterSucceeding()
      for (let t = T0; t <= T0 + 24 * HOUR; t += 30 * MIN) {
        setNow(t)
        await pollAllTrackers(KEY)
      }
      expect(adapter.fetchStats).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(row).toEqual(before)
    }
  })

  it("does not send an auto-pause alert when a user-paused tracker crosses the threshold", async () => {
    row = makeRow({ userPausedAt: new Date(T0 - HOUR), consecutiveFailures: 3 })
    adapterFailing()
    await pollTracker(1, KEY, false, undefined, undefined, undefined, true)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(row.userPausedAt?.getTime()).toBe(T0 - HOUR)
    expect(row.autoPauseAlertedAt).toBeNull()
  })

  it("is a no-op notifier when env is unset (lifecycle still works)", async () => {
    vi.stubEnv("TT_ALERT_NTFY_URL", "")
    adapterFailing()
    for (let i = 0; i < POLL_FAILURE_THRESHOLD; i++) await pollTracker(1, KEY, false)
    expect(row.pausedAt).not.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("never leaks credentials into alerts or logs, but logs the sanitized raw cause", async () => {
    adapterFailing()
    for (let i = 0; i < POLL_FAILURE_THRESHOLD; i++) {
      setNow(T0 + i * HOUR)
      await pollTracker(1, KEY, false)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const alerts = JSON.stringify(
      fetchMock.mock.calls.map((c) => {
        const init = c[1] as RequestInit
        return { body: init.body, title: (init.headers as Record<string, string>).Title }
      })
    )
    const logs = JSON.stringify(
      ["debug", "info", "warn", "error"].map(
        (lvl) => (log[lvl as keyof typeof log] as ReturnType<typeof vi.fn>).mock.calls
      )
    )
    for (const s of Object.values(SECRETS)) {
      expect(alerts).not.toContain(s)
      expect(logs).not.toContain(s)
    }
    // Diagnosable: the underlying cause (host + status) is in both the log and the alert
    expect(logs).toContain("rawError")
    expect(logs).toContain("https://tracker.example/[redacted] failed (500)")
    expect(alerts).toContain("failed (500)")
    // DB-stored lastError remains the generic user-facing message
    expect(row.lastError).toBe("Poll failed")
  })
})
