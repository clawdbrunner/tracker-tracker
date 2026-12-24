// src/app/api/notifications/notification-routes.test.ts
//
// Route-level tests for /api/notifications: ntfy creation and GET redaction.

import { beforeEach, describe, expect, it, vi } from "vitest"
import { authenticate } from "@/lib/api-helpers"
import { encrypt } from "@/lib/crypto"
import { db } from "@/lib/db"
import { GET, POST } from "./route"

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

const TOPIC_URL = "https://ntfy.example.com/tt-alerts"
const TOKEN = "tk_FIXTURE_ntfy_0001"
const KEY = Buffer.from("abcd1234".repeat(8), "hex")

const FULL_ROW = {
  id: 1,
  name: "ntfy alerts",
  type: "ntfy",
  enabled: true,
  hasConfig: true,
  encryptedConfig: encrypt(JSON.stringify({ topicUrl: TOPIC_URL, token: TOKEN }), KEY),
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
  thresholds: null,
  includeTrackerName: true,
  scope: null,
  lastDeliveryStatus: null,
  lastDeliveryAt: null,
  lastDeliveryError: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
} as Record<string, unknown>

function makePostRequest(body: unknown): Request {
  return new Request("http://localhost/api/notifications", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("[NT1-api] POST /api/notifications creates an ntfy target", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(authenticate).mockResolvedValue({ encryptionKey: "abcd1234".repeat(8) })
  })

  it("[NT1-api] creates an ntfy target with an encrypted config", async () => {
    const values = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 1, name: "ntfy alerts" }]),
    })
    ;(db.insert as ReturnType<typeof vi.fn>).mockReturnValue({ values })

    const res = await POST(
      makePostRequest({
        name: "ntfy alerts",
        type: "ntfy",
        config: { topicUrl: TOPIC_URL, token: TOKEN },
      })
    )

    expect(res.status).toBe(201)
    expect(db.insert).toHaveBeenCalledTimes(1)
    expect(values).toHaveBeenCalledTimes(1)
    const inserted = values.mock.calls[0][0] as Record<string, unknown>
    expect(inserted.type).toBe("ntfy")
    expect(typeof inserted.encryptedConfig).toBe("string")
    expect(inserted.encryptedConfig).not.toContain(TOKEN)
    expect(inserted.encryptedConfig).not.toContain(TOPIC_URL)
    expect(inserted.encryptedConfig).not.toContain("tt-alerts")
  })

  it("[NT1-api] rejects an http topicUrl with 400", async () => {
    const values = vi.fn()
    ;(db.insert as ReturnType<typeof vi.fn>).mockReturnValue({ values })

    const res = await POST(
      makePostRequest({
        name: "ntfy alerts",
        type: "ntfy",
        config: { topicUrl: "http://ntfy.example.com/tt-alerts" },
      })
    )

    expect(res.status).toBe(400)
    expect(db.insert).not.toHaveBeenCalled()
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/^ntfy /)
    expect(body.error).not.toMatch(/not yet supported/)
  })
})

describe("[NTR-redact] GET /api/notifications redacts ntfy config", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(authenticate).mockResolvedValue({ encryptionKey: "abcd1234".repeat(8) })
  })

  it("[NTR-redact] returns no token, topicUrl or encryptedConfig", async () => {
    let capturedCols: Record<string, unknown> | undefined
    const from = vi.fn(async () => {
      const cols = capturedCols ?? {}
      return [Object.fromEntries(Object.keys(cols).map((k) => [k, FULL_ROW[k]]))]
    })
    const select = vi.fn().mockImplementation((cols: Record<string, unknown>) => {
      capturedCols = cols
      return { from }
    })
    ;(db.select as ReturnType<typeof vi.fn>).mockImplementation(select)

    const res = await GET()

    expect(res.status).toBe(200)
    expect(select).toHaveBeenCalledTimes(1)
    const cols = select.mock.calls[0][0] as Record<string, unknown>
    expect(cols).toBeTypeOf("object")
    expect("encryptedConfig" in cols).toBe(false)

    const body = (await res.json()) as Record<string, unknown>[]
    const json = JSON.stringify(body)
    expect(json).not.toContain(TOKEN)
    expect(json).not.toContain(TOPIC_URL)
    expect(json).not.toContain("tt-alerts")
    expect(json).not.toContain("ntfy.example.com")
    expect(body).toHaveLength(1)
    expect("encryptedConfig" in body[0]).toBe(false)
    expect("config" in body[0]).toBe(false)
    expect(body[0].type).toBe("ntfy")
  })
})
