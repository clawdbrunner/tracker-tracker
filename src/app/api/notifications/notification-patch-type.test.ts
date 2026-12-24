// src/app/api/notifications/notification-patch-type.test.ts

import { beforeEach, describe, expect, it, vi } from "vitest"
import { authenticate } from "@/lib/api-helpers"
import { decrypt, encrypt } from "@/lib/crypto"
import { db } from "@/lib/db"
import { PATCH } from "./[id]/route"

vi.mock("@/lib/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-helpers")>()
  return {
    ...actual,
    authenticate: vi.fn(),
  }
})

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

const VALID_KEY = "abcd1234".repeat(8)
const KEY = Buffer.from(VALID_KEY, "hex")
const TOPIC_URL = "https://ntfy.example.com/tt-alerts"

function makeExistingNtfy(): Record<string, unknown> {
  return {
    id: 1,
    name: "ntfy alerts",
    type: "ntfy",
    enabled: true,
    encryptedConfig: encrypt(JSON.stringify({ topicUrl: TOPIC_URL }), KEY),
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
    thresholds: null,
    includeTrackerName: true,
    scope: null,
    lastDeliveryStatus: null,
    lastDeliveryAt: null,
    lastDeliveryError: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  }
}

function mockSelect(existing: Record<string, unknown>) {
  const limit = vi.fn().mockResolvedValue([existing])
  const where = vi.fn().mockReturnValue({ limit })
  const from = vi.fn().mockReturnValue({ where })
  ;(db.select as ReturnType<typeof vi.fn>).mockReturnValue({ from })
}

function mockUpdate() {
  const where = vi.fn().mockResolvedValue(undefined)
  const set = vi.fn().mockReturnValue({ where })
  ;(db.update as ReturnType<typeof vi.fn>).mockReturnValue({ set })
  return { set, where }
}

function makePatchRequest(body: unknown): Request {
  return new Request("http://localhost/api/notifications/1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("[N1-patch] PATCH /api/notifications/[id] validates config against the stored type", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(authenticate).mockResolvedValue({ encryptionKey: VALID_KEY })
  })

  it("[N1-patch] a body type cannot pick a weaker validator: ntfy target + discord config → 400 ntfy error, no update", async () => {
    mockSelect(makeExistingNtfy())
    mockUpdate()

    const res = await PATCH(
      makePatchRequest({
        type: "discord",
        config: {
          webhookUrl: "https://discord.com/api/webhooks/1/abc",
          topicUrl: "http://10.0.0.5/x",
        },
      }),
      { params: Promise.resolve({ id: "1" }) }
    )

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/^ntfy /)
    expect(db.update).not.toHaveBeenCalled()
  })

  it("[N1-ok] a valid ntfy config on an ntfy target → 200 and the update is written", async () => {
    mockSelect(makeExistingNtfy())
    const { set } = mockUpdate()

    const res = await PATCH(
      makePatchRequest({ config: { topicUrl: "https://ntfy.example.com/tt-alerts" } }),
      { params: Promise.resolve({ id: "1" }) }
    )

    expect(res.status).toBe(200)
    expect(db.update).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledTimes(1)
    const updates = set.mock.calls[0][0] as Record<string, unknown>
    expect(typeof updates.encryptedConfig).toBe("string")
    expect(JSON.parse(decrypt(updates.encryptedConfig as string, KEY))).toEqual({
      topicUrl: "https://ntfy.example.com/tt-alerts",
    })
  })

  it("[N1-patch] notifyPrewarn is accepted as a boolean toggle", async () => {
    mockSelect(makeExistingNtfy())
    const { set } = mockUpdate()

    const res = await PATCH(makePatchRequest({ notifyPrewarn: true }), {
      params: Promise.resolve({ id: "1" }),
    })

    expect(res.status).toBe(200)
    expect(db.update).toHaveBeenCalledTimes(1)
    const updates = set.mock.calls[0][0] as Record<string, unknown>
    expect(updates.notifyPrewarn).toBe(true)
  })
})
