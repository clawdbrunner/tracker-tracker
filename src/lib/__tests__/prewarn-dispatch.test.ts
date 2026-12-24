// src/lib/__tests__/prewarn-dispatch.test.ts

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { encrypt } from "@/lib/crypto"
import type { NotificationTargetRow } from "@/lib/db/schema"
import { resetCircuitBreaker } from "@/lib/notifications/deliver"

const KEY = Buffer.from("abcd1234".repeat(8), "hex")
const TOPIC_URL = "https://ntfy.example.com/tt-alerts"
const WEBHOOK_URL = "https://discord.com/api/webhooks/123/abc"
const ROW = { torrentId: 6115, name: "South.Park.S01.1080p & Extras" }

const statusUpdates: Array<Record<string, unknown>> = []

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(() => ({
      set: vi.fn((vals: Record<string, unknown>) => {
        statusUpdates.push(vals)
        return { where: vi.fn(async () => undefined) }
      }),
    })),
    delete: vi.fn(),
    execute: vi.fn().mockResolvedValue([]),
    transaction: vi.fn(),
  },
}))

function makeTarget(overrides: Partial<NotificationTargetRow> = {}): NotificationTargetRow {
  return {
    id: 1,
    name: "Test Target",
    type: "ntfy",
    enabled: true,
    encryptedConfig: encrypt(JSON.stringify({ topicUrl: TOPIC_URL }), KEY),
    notifyRatioDrop: false,
    notifyHitAndRun: false,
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
    notifyPrewarn: true,
    thresholds: null,
    includeTrackerName: true,
    scope: null,
    lastDeliveryStatus: null,
    lastDeliveryAt: null,
    lastDeliveryError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as NotificationTargetRow
}

function okFetch() {
  const fn = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input)
    if (url === TOPIC_URL || url === WEBHOOK_URL) {
      return new Response("ok", { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

describe("[PW-dispatch] dispatchPrewarnAlert", () => {
  beforeEach(() => {
    statusUpdates.length = 0
    resetCircuitBreaker(1)
    resetCircuitBreaker(2)
    resetCircuitBreaker(3)
    resetCircuitBreaker(4)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("[PW-dispatch] ntfy target gets one POST with Title/Priority 5/body; disabled + out-of-scope targets get nothing", async () => {
    const fetchMock = okFetch()
    const { dispatchPrewarnAlert } = await import("@/lib/notifications/dispatch")

    const targets = [
      makeTarget({ id: 1, type: "ntfy", notifyPrewarn: true, scope: null }),
      makeTarget({
        id: 2,
        type: "ntfy",
        name: "off",
        notifyPrewarn: false,
        scope: null,
        encryptedConfig: encrypt(JSON.stringify({ topicUrl: "https://ntfy.example.com/other" }), KEY),
      }),
      makeTarget({ id: 3, type: "ntfy", name: "scoped", notifyPrewarn: true, scope: [999] }),
    ]

    await dispatchPrewarnAlert({ id: 7, name: "Shadow" }, ROW, targets, KEY, false)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(TOPIC_URL)
    expect(init.method).toBe("POST")
    const headers = init.headers as Record<string, string>
    expect(headers.Title).toBe("Torrent Prewarned")
    expect(headers.Priority).toBe("5")
    expect(String(init.body)).toContain(ROW.name)
    expect(statusUpdates).toHaveLength(1)
    expect(statusUpdates[0].lastDeliveryStatus).toBe("delivered")
  })

  it("[PW-dispatch] discord target with notifyPrewarn gets one webhook POST titled Torrent Prewarned", async () => {
    const fetchMock = okFetch()
    const { dispatchPrewarnAlert } = await import("@/lib/notifications/dispatch")

    const targets = [
      makeTarget({
        id: 4,
        type: "discord",
        notifyPrewarn: true,
        scope: null,
        encryptedConfig: encrypt(JSON.stringify({ webhookUrl: WEBHOOK_URL }), KEY),
      }),
    ]

    await dispatchPrewarnAlert({ id: 7, name: "Shadow" }, ROW, targets, KEY, false)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(WEBHOOK_URL)
    expect(init.method).toBe("POST")
    const payload = JSON.parse(String(init.body)) as {
      embeds: Array<{ title: string; description: string }>
    }
    expect(payload.embeds).toHaveLength(1)
    expect(payload.embeds[0].title).toBe("Torrent Prewarned")
    expect(payload.embeds[0].description).toContain(ROW.name)
    expect(statusUpdates).toHaveLength(1)
    expect(statusUpdates[0].lastDeliveryStatus).toBe("delivered")
  })

  it("[PW-dispatch] event payload helpers cover prewarn_new", async () => {
    const { buildNtfyMessage, buildDiscordEmbed } = await import("@/lib/notifications/payload")
    const msg = buildNtfyMessage({
      eventType: "prewarn_new",
      trackerName: "Shadow",
      includeTrackerName: true,
      storeUsernames: false,
      data: { name: ROW.name, torrentId: ROW.torrentId },
    })
    expect(msg.title).toBe("Torrent Prewarned")
    expect(msg.priority).toBe(5)
    expect(msg.body).toContain(ROW.name)
    expect(msg.tags).toEqual(["tracker-tracker", "prewarn_new"])

    const embed = buildDiscordEmbed({
      eventType: "prewarn_new",
      trackerName: "Shadow",
      includeTrackerName: true,
      storeUsernames: false,
      data: { name: ROW.name, torrentId: ROW.torrentId },
    })
    expect(embed.title).toBe("Torrent Prewarned")
    expect(embed.description).toContain("Keep seeding to avoid a hit and run")
  })
})
