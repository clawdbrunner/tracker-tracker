// src/lib/__tests__/notification-ntfy.test.ts
//
// Fail-first tests for the ntfy notification target: validation, payload,
// delivery, log redaction and dispatch wiring. Fixtures and stubs only.

import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { encrypt } from "@/lib/crypto"
import type { NotificationTargetRow } from "@/lib/db/schema"
import type { NotificationTargetType, SnapshotContext } from "@/lib/notifications/types"

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn().mockResolvedValue([]),
    transaction: vi.fn(),
  },
}))

const TOPIC_URL = "https://ntfy.example.com/tt-alerts"
const TOKEN = "tk_FIXTURE_ntfy_0001"
const WEBHOOK_URL = "https://discord.com/api/webhooks/123/abc"
const KEY = Buffer.from("abcd1234".repeat(8), "hex")

const TARGET_ID = 7

const MSG = {
  title: "New Hit & Run",
  body: "Test Tracker received a new Hit & Run",
  priority: 5 as const,
  tags: ["tracker-tracker", "hit_and_run"],
}

type FetchCall = { url: string; init: RequestInit | undefined }

function stubFetch(
  expectedUrl: string,
  respond: (url: string, init: RequestInit | undefined) => unknown
) {
  const calls: FetchCall[] = []
  const mock = vi.fn(async (url: unknown, init?: RequestInit) => {
    const href = String(url)
    if (href !== expectedUrl) throw new Error(`unexpected fetch ${href}`)
    calls.push({ url: href, init })
    return respond(href, init)
  })
  vi.stubGlobal("fetch", mock)
  return { mock, calls }
}

function okResponse() {
  return { ok: true, status: 200, statusText: "OK", headers: { get: () => null } }
}

function errorResponse(status: number, statusText: string, headers: Record<string, string> = {}) {
  return {
    ok: false,
    status,
    statusText,
    headers: { get: (k: string) => headers[k] ?? null },
  }
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>
}

async function freshDeliver() {
  vi.resetModules()
  const g = globalThis as typeof globalThis & { __notificationCircuits?: unknown }
  delete g.__notificationCircuits
  return import("@/lib/notifications/deliver")
}

// ─── validate ─────────────────────────────────────────────────────────────────

describe("[NT1-validate] ntfy config validation", () => {
  let validateNotificationConfig: typeof import("@/lib/notifications/validate").validateNotificationConfig

  beforeEach(async () => {
    ;({ validateNotificationConfig } = await import("@/lib/notifications/validate"))
  })

  function validate(config: Record<string, unknown>): string | null {
    return validateNotificationConfig("ntfy" as NotificationTargetType, config)
  }

  function expectRejected(config: Record<string, unknown>, pattern?: RegExp): string {
    const result = validate(config)
    expect(typeof result).toBe("string")
    const msg = result as string
    expect(msg).toMatch(/^ntfy /)
    expect(msg).not.toMatch(/not yet supported/)
    expect(msg).toMatch(/topicUrl|token/)
    if (pattern) expect(msg).toMatch(pattern)
    return msg
  }

  it("[NT1-validate] accepts an https topicUrl without a token", () => {
    expect(validate({ topicUrl: TOPIC_URL })).toBeNull()
  })

  it("[NT1-validate] accepts an https topicUrl with a token", () => {
    expect(validate({ topicUrl: TOPIC_URL, token: TOKEN })).toBeNull()
  })

  it("[NT1-validate] rejects an http topicUrl", () => {
    expectRejected({ topicUrl: "http://ntfy.example.com/tt-alerts" }, /https/)
  })

  it("[NT1-validate] rejects a topicUrl with userinfo", () => {
    expectRejected({ topicUrl: "https://u:p@ntfy.example.com/tt-alerts" })
  })

  it("[NT1-validate] rejects a topicUrl with a query string", () => {
    expectRejected({ topicUrl: "https://ntfy.example.com/tt-alerts?x=1" })
  })

  it("[NT1-validate] rejects a topicUrl with a fragment", () => {
    expectRejected({ topicUrl: "https://ntfy.example.com/tt-alerts#f" })
  })

  it("[NT1-validate] rejects a topicUrl with no topic segment", () => {
    expectRejected({ topicUrl: "https://ntfy.example.com/" })
  })

  it("[NT1-validate] rejects a topicUrl with extra path segments", () => {
    expectRejected({ topicUrl: "https://ntfy.example.com/a/b" })
  })

  it("[NT1-validate] rejects a private network host", () => {
    expectRejected({ topicUrl: "https://192.168.1.10/tt-alerts" }, /private or reserved/)
  })

  it("[NT1-validate] rejects a loopback IPv4 host", () => {
    expectRejected({ topicUrl: "https://127.0.0.1/tt-alerts" }, /private or reserved/)
  })

  it("[NT1-validate] rejects a localhost host", () => {
    expectRejected({ topicUrl: "https://localhost/tt-alerts" }, /private or reserved/)
  })

  it("[NT1-validate] rejects a token containing whitespace", () => {
    expectRejected({ topicUrl: TOPIC_URL, token: "tk_FIXTURE ntfy" })
  })

  it("[NT1-validate] rejects a token containing CRLF", () => {
    expectRejected({ topicUrl: TOPIC_URL, token: "tk_FIXTURE\r\nX-Injected: 1" })
  })

  it("[NT1-validate] rejects an empty token", () => {
    expectRejected({ topicUrl: TOPIC_URL, token: "" })
  })
})

// ─── payload ──────────────────────────────────────────────────────────────────

describe("[NT1-payload] buildNtfyMessage", () => {
  it("[NT1-payload] hit_and_run maps to title, priority 5 and tags", async () => {
    const { buildNtfyMessage } = await import("@/lib/notifications/payload")
    const msg = buildNtfyMessage({
      eventType: "hit_and_run",
      trackerName: "MyTracker",
      includeTrackerName: true,
      storeUsernames: true,
      data: { previousHnrs: 0, currentHnrs: 1 },
    })
    expect(msg.title).toBe("New Hit & Run")
    expect(msg.priority).toBe(5)
    expect(msg.tags).toEqual(["tracker-tracker", "hit_and_run"])
    expect(msg.body).toContain("MyTracker")
  })

  it("[NT1-payload] active_hnrs has priority 5", async () => {
    const { buildNtfyMessage } = await import("@/lib/notifications/payload")
    const msg = buildNtfyMessage({
      eventType: "active_hnrs",
      trackerName: "MyTracker",
      includeTrackerName: true,
      storeUsernames: true,
      data: { count: 2 },
    })
    expect(msg.priority).toBe(5)
    expect(msg.tags).toEqual(["tracker-tracker", "active_hnrs"])
  })

  it("[NT1-payload] warned maps to title Account Warning and priority 4", async () => {
    const { buildNtfyMessage } = await import("@/lib/notifications/payload")
    const msg = buildNtfyMessage({
      eventType: "warned",
      trackerName: "MyTracker",
      includeTrackerName: true,
      storeUsernames: true,
      data: {},
    })
    expect(msg.title).toBe("Account Warning")
    expect(msg.priority).toBe(4)
  })

  it("[NT1-payload] omits the tracker name when includeTrackerName is false", async () => {
    const { buildNtfyMessage } = await import("@/lib/notifications/payload")
    const msg = buildNtfyMessage({
      eventType: "hit_and_run",
      trackerName: "SecretTracker",
      includeTrackerName: false,
      storeUsernames: true,
      data: { previousHnrs: 0, currentHnrs: 1 },
    })
    expect(msg.body).toContain("A tracker")
    expect(msg.body).not.toContain("SecretTracker")
  })

  it("[NT1-payload] includes the tracker name when includeTrackerName is true", async () => {
    const { buildNtfyMessage } = await import("@/lib/notifications/payload")
    const msg = buildNtfyMessage({
      eventType: "hit_and_run",
      trackerName: "VisibleTracker",
      includeTrackerName: true,
      storeUsernames: true,
      data: { previousHnrs: 0, currentHnrs: 1 },
    })
    expect(msg.body).toContain("VisibleTracker")
  })
})

// ─── deliver ──────────────────────────────────────────────────────────────────

describe("[NT1-deliver] deliverNtfy", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("[NT1-deliver] posts the message with a bearer token and returns delivered", async () => {
    const { calls } = stubFetch(TOPIC_URL, okResponse)
    const { deliverNtfy } = await freshDeliver()
    const result = await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL, token: TOKEN }, MSG)

    expect(result).toEqual({ success: true, status: "delivered" })
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]
    expect(url).toBe(TOPIC_URL)
    expect(init?.method).toBe("POST")
    expect(init?.redirect).toBe("error")
    expect(init?.body).toBe(MSG.body)
    const headers = headersOf(init)
    expect(headers["Content-Type"]).toBe("text/plain; charset=utf-8")
    expect(headers.Title).toBe("New Hit & Run")
    expect(headers.Priority).toBe("5")
    expect(headers.Tags).toBe("tracker-tracker,hit_and_run")
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`)
  })

  it("[NT1-deliver] sends no Authorization header when no token is configured", async () => {
    const { calls } = stubFetch(TOPIC_URL, okResponse)
    const { deliverNtfy } = await freshDeliver()
    const result = await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL }, MSG)

    expect(result).toEqual({ success: true, status: "delivered" })
    const headers = headersOf(calls[0].init)
    expect("Authorization" in headers).toBe(false)
    expect(Object.keys(headers)).not.toContain("Authorization")
  })

  it("[NT1-deliver] strips CR/LF from the Title header", async () => {
    const { calls } = stubFetch(TOPIC_URL, okResponse)
    const { deliverNtfy } = await freshDeliver()
    await deliverNtfy(
      TARGET_ID,
      { topicUrl: TOPIC_URL },
      { ...MSG, title: "Line1\r\nInjected: yes" }
    )
    const headers = headersOf(calls[0].init)
    expect(headers.Title).not.toMatch(/[\r\n]/)
    expect(headers.Title).toContain("Line1")
    expect(headers.Title).toContain("Injected: yes")
  })

  it("[NT1-deliver] maps 429 to rate_limited and opens the breaker after 3 hits", async () => {
    stubFetch(TOPIC_URL, () => errorResponse(429, "Too Many Requests", { "Retry-After": "10" }))
    const { deliverNtfy, getCircuitState } = await freshDeliver()

    const first = await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL }, MSG)
    expect(first).toEqual({
      success: false,
      status: "rate_limited",
      error: "Rate limited by ntfy",
    })
    await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL }, MSG)
    await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL }, MSG)

    const state = getCircuitState(TARGET_ID)
    expect(state.openUntil).toBeInstanceOf(Date)
    expect(state.openUntil?.getTime()).toBeGreaterThan(Date.now())
  })

  it("[NT1-deliver] maps 500 to failed with an error that leaks neither URL nor token", async () => {
    stubFetch(TOPIC_URL, () => errorResponse(500, "Internal Server Error"))
    const { deliverNtfy } = await freshDeliver()
    const result = await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL, token: TOKEN }, MSG)

    expect(result.success).toBe(false)
    expect(result.status).toBe("failed")
    expect(typeof result.error).toBe("string")
    expect(result.error).not.toContain(TOPIC_URL)
    expect(result.error).not.toContain(TOKEN)
    expect(result.error).not.toContain("ntfy.example.com")
  })
})

// ─── log redaction ────────────────────────────────────────────────────────────

describe("[NT1-log] deliverNtfy never logs the URL or token", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("[NT1-log] keeps topicUrl and token out of every log call and returned error", async () => {
    const { log } = await import("@/lib/logger")
    const { deliverNtfy } = await freshDeliver()

    stubFetch(TOPIC_URL, okResponse)
    await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL, token: TOKEN }, MSG)

    stubFetch(TOPIC_URL, () => errorResponse(429, "Too Many Requests", { "Retry-After": "10" }))
    await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL, token: TOKEN }, MSG)

    stubFetch(TOPIC_URL, () => errorResponse(500, "Internal Server Error"))
    await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL, token: TOKEN }, MSG)

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        if (String(url) !== TOPIC_URL) throw new Error(`unexpected fetch ${String(url)}`)
        throw new Error(`connect ECONNREFUSED ${TOPIC_URL} ${TOKEN}`)
      })
    )
    await deliverNtfy(TARGET_ID, { topicUrl: TOPIC_URL, token: TOKEN }, MSG)

    const spies = [
      log.warn as unknown as ReturnType<typeof vi.fn>,
      log.error as unknown as ReturnType<typeof vi.fn>,
      log.info as unknown as ReturnType<typeof vi.fn>,
      log.debug as unknown as ReturnType<typeof vi.fn>,
    ]
    const serialized = JSON.stringify(spies.flatMap((spy) => spy.mock.calls))
    expect(serialized).not.toContain(TOKEN)
    expect(serialized).not.toContain(TOPIC_URL)
    expect(serialized).not.toContain("ntfy.example.com")
    expect(serialized).not.toContain("tt-alerts")
    expect(serialized).not.toContain(WEBHOOK_URL)
  })
})

// ─── dispatch ─────────────────────────────────────────────────────────────────

describe("[NT1-dispatch] dispatchNotifications with an ntfy target", () => {
  const encryptedConfig = encrypt(JSON.stringify({ topicUrl: TOPIC_URL, token: TOKEN }), KEY)

  function makeNtfyTarget(overrides: Partial<NotificationTargetRow> = {}): NotificationTargetRow {
    return {
      id: 11,
      name: "ntfy alerts",
      type: "ntfy",
      enabled: true,
      encryptedConfig,
      notifyRatioDrop: false,
      notifyHitAndRun: true,
      notifyTrackerDown: false,
      notifyBufferMilestone: false,
      notifyWarned: true,
      notifyRatioDanger: false,
      notifyZeroSeeding: false,
      notifyRankChange: false,
      notifyAnniversary: false,
      notifyBonusCap: false,
      notifyVipExpiring: false,
      notifyUnsatisfiedLimit: false,
      notifyActiveHnrs: true,
      notifyDownloadDisabled: false,
      notifyPrewarn: false,
      notifySeedRule: false,
      thresholds: null,
      includeTrackerName: true,
      scope: null,
      lastDeliveryStatus: null,
      lastDeliveryAt: null,
      lastDeliveryError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    }
  }

  function makeContext(overrides: Partial<SnapshotContext> = {}): SnapshotContext {
    return {
      trackerId: 1,
      trackerName: "Test Tracker",
      storeUsernames: true,
      currentRatio: 1.5,
      previousRatio: 1.5,
      currentHnrs: 0,
      previousHnrs: 0,
      currentBufferBytes: 10000000000n,
      previousBufferBytes: 10000000000n,
      trackerDown: false,
      trackerError: null,
      currentWarned: false,
      previousWarned: false,
      currentSeedingCount: 10,
      currentGroup: "Power User",
      previousGroup: "Power User",
      trackerIsActive: true,
      trackerPausedAt: null,
      trackerJoinedAt: "2020-01-01",
      minimumRatio: 0.6,
      platformContext: undefined,
      ...overrides,
    }
  }

  async function setupDb() {
    const { db } = await import("@/lib/db")
    const insertValues = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
    })
    const insert = vi.fn().mockReturnValue({ values: insertValues })
    const where = vi.fn().mockResolvedValue(undefined)
    const set = vi.fn().mockReturnValue({ where })
    const update = vi.fn().mockReturnValue({ set })
    const select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
    })
    ;(db.select as ReturnType<typeof vi.fn>).mockImplementation(select)
    ;(db.insert as ReturnType<typeof vi.fn>).mockImplementation(insert)
    ;(db.update as ReturnType<typeof vi.fn>).mockImplementation(update)
    return { insert, insertValues, update, set, where }
  }

  beforeEach(() => {
    vi.resetModules()
    const g = globalThis as typeof globalThis & { __notificationCircuits?: unknown }
    delete g.__notificationCircuits
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("[NT1-dispatch] HnR increase sends one ntfy POST and upserts a cooldown row", async () => {
    const dbSpies = await setupDb()
    const { calls } = stubFetch(TOPIC_URL, okResponse)
    const { dispatchNotifications } = await import("@/lib/notifications/dispatch")

    const ctx = makeContext({ previousHnrs: 0, currentHnrs: 1 })
    await dispatchNotifications(ctx, KEY, [makeNtfyTarget()])

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(TOPIC_URL)
    expect(headersOf(calls[0].init).Title).toBe("New Hit & Run")
    expect(dbSpies.insert).toHaveBeenCalledTimes(1)
  })

  it("[NT1-dispatch] warned transition sends one ntfy POST", async () => {
    await setupDb()
    const { calls } = stubFetch(TOPIC_URL, okResponse)
    const { dispatchNotifications } = await import("@/lib/notifications/dispatch")

    const ctx = makeContext({ previousWarned: false, currentWarned: true })
    await dispatchNotifications(ctx, KEY, [makeNtfyTarget()])

    expect(calls).toHaveLength(1)
    expect(headersOf(calls[0].init).Title).toBe("Account Warning")
  })

  it("[NT1-dispatch] active_hnrs sends one ntfy POST with priority 5", async () => {
    await setupDb()
    const { calls } = stubFetch(TOPIC_URL, okResponse)
    const { dispatchNotifications } = await import("@/lib/notifications/dispatch")

    const ctx = makeContext({
      platformContext: {
        currentSeedbonus: null,
        previousSeedbonus: null,
        vipUntil: null,
        unsatisfiedCount: null,
        unsatisfiedLimit: null,
        inactiveHnrCount: 2,
        previousInactiveHnrCount: 0,
        canDownload: null,
        previousCanDownload: null,
      },
    })
    await dispatchNotifications(ctx, KEY, [makeNtfyTarget()])

    expect(calls).toHaveLength(1)
    expect(headersOf(calls[0].init).Priority).toBe("5")
  })

  it("[NT1-dispatch] only the in-scope target is delivered", async () => {
    await setupDb()
    const { calls } = stubFetch(TOPIC_URL, okResponse)
    const { dispatchNotifications } = await import("@/lib/notifications/dispatch")

    const ctx = makeContext({ trackerId: 5, previousHnrs: 0, currentHnrs: 1 })
    const inScope = makeNtfyTarget({ id: 21, scope: [ctx.trackerId] })
    const outOfScope = makeNtfyTarget({
      id: 22,
      name: "other",
      scope: [999],
      encryptedConfig: encrypt(JSON.stringify({ topicUrl: "https://ntfy.example.com/other" }), KEY),
    })
    await dispatchNotifications(ctx, KEY, [inScope, outOfScope])

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(TOPIC_URL)
  })
})

// ─── loopback (optional, direct deliverNtfy, validate bypassed) ───────────────

describe("[NT1-loopback] deliverNtfy against a 127.0.0.1 node:http stub", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("[NT1-loopback] posts method, headers and body to the local server", async () => {
    let received: {
      method?: string
      headers: Record<string, string | string[] | undefined>
      body: string
    } | null = null

    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => {
        body += chunk
      })
      req.on("end", () => {
        received = { method: req.method, headers: req.headers, body }
        res.statusCode = 200
        res.end("ok")
      })
    })

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      const { port } = server.address() as AddressInfo
      const topicUrl = `http://127.0.0.1:${port}/tt-alerts`

      const { deliverNtfy } = await freshDeliver()
      const result = await deliverNtfy(TARGET_ID, { topicUrl, token: TOKEN }, MSG)

      expect(result).toEqual({ success: true, status: "delivered" })
      expect(received).not.toBeNull()
      const req = received as unknown as {
        method?: string
        headers: Record<string, string | string[] | undefined>
        body: string
      }
      expect(req.method).toBe("POST")
      expect(req.headers["content-type"]).toBe("text/plain; charset=utf-8")
      expect(req.headers.title).toBe("New Hit & Run")
      expect(req.headers.priority).toBe("5")
      expect(req.headers.tags).toBe("tracker-tracker,hit_and_run")
      expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`)
      expect(req.body).toBe(MSG.body)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
