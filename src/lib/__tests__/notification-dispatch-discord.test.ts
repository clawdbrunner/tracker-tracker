// src/lib/__tests__/notification-dispatch-discord.test.ts
//
// Pins the existing Discord dispatch path and the unknown-type skip. These
// tests must pass on the unchanged sources as well as after ntfy is wired in.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { encrypt } from "@/lib/crypto"
import type { NotificationTargetRow } from "@/lib/db/schema"
import type { SnapshotContext } from "@/lib/notifications/types"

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

const WEBHOOK_URL = "https://discord.com/api/webhooks/123/abc"
const KEY = Buffer.from("abcd1234".repeat(8), "hex")

function makeTarget(overrides: Partial<NotificationTargetRow> = {}): NotificationTargetRow {
  return {
    id: 1,
    name: "Test Target",
    type: "discord",
    enabled: true,
    encryptedConfig: encrypt(JSON.stringify({ webhookUrl: WEBHOOK_URL }), KEY),
    notifyRatioDrop: false,
    notifyHitAndRun: true,
    notifyTrackerDown: false,
    notifyBufferMilestone: false,
    notifyWarned: false,
    notifyRatioDanger: false,
    notifyZeroSeeding: false,
    notifyRankChange: false,
    notifyAnniversary: false,
    notifyBonusCap: false,
    notifyVipExpiring: false,
    notifyUnsatisfiedLimit: false,
    notifyActiveHnrs: false,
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
  return { insert, update }
}

function stubFetch(expectedUrl: string, respond: () => unknown) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  const mock = vi.fn(async (url: unknown, init?: RequestInit) => {
    const href = String(url)
    if (href !== expectedUrl) throw new Error(`unexpected fetch ${href}`)
    calls.push({ url: href, init })
    return respond()
  })
  vi.stubGlobal("fetch", mock)
  return { mock, calls }
}

const OK = { ok: true, status: 200, statusText: "OK", headers: { get: () => null } }

describe("[NTD-discord] Discord target dispatch is unchanged", () => {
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

  it("[NTD-discord] sends one Discord embed for an HnR increase", async () => {
    await setupDb()
    const { calls } = stubFetch(WEBHOOK_URL, () => OK)
    const { dispatchNotifications } = await import("@/lib/notifications/dispatch")

    const ctx = makeContext({ previousHnrs: 0, currentHnrs: 1 })
    await dispatchNotifications(ctx, KEY, [makeTarget()])

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(WEBHOOK_URL)
    expect(calls[0].init?.method).toBe("POST")
    const headers = (calls[0].init?.headers ?? {}) as Record<string, string>
    expect(headers["Content-Type"]).toBe("application/json")
    const payload = JSON.parse(String(calls[0].init?.body)) as {
      embeds: { title: string }[]
    }
    expect(payload.embeds).toHaveLength(1)
    expect(payload.embeds[0].title).toBe("New Hit & Run")
  })
})

describe("[NTD-unknown] Unknown target types are skipped", () => {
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

  it("[NTD-unknown] a gotify target triggers no fetch and logs the skip warning", async () => {
    await setupDb()
    const { log } = await import("@/lib/logger")
    const fetchMock = vi.fn(async (url: unknown) => {
      throw new Error(`unexpected fetch ${String(url)}`)
    })
    vi.stubGlobal("fetch", fetchMock)
    const { dispatchNotifications } = await import("@/lib/notifications/dispatch")

    const ctx = makeContext({ previousHnrs: 0, currentHnrs: 1 })
    await dispatchNotifications(ctx, KEY, [makeTarget({ type: "gotify" })])

    expect(fetchMock).not.toHaveBeenCalled()
    const warnMock = log.warn as unknown as ReturnType<typeof vi.fn>
    const messages = warnMock.mock.calls.map((args) => JSON.stringify(args))
    expect(messages.some((m) => m.includes("skipping unsupported target type"))).toBe(true)
  })
})
