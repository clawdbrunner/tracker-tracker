// src/app/api/trackers/tracker-seed-rule.test.ts

import { beforeEach, describe, expect, it, vi } from "vitest"
import { authenticate } from "@/lib/api-helpers"
import { db } from "@/lib/db"
import { serializeTrackerResponse } from "@/lib/tracker-serializer"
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

vi.mock("@/lib/server-data", () => ({
  getTrackerForClient: vi.fn(async (id: number) => ({
    id,
    name: "Shadow",
    baseUrl: "https://shadow.example.test",
    platformType: "unit3d",
    isActive: true,
  })),
}))

const VALID_KEY = "abcd1234".repeat(8)

function makePatchRequest(body: unknown): Request {
  return new Request("http://localhost/api/trackers/7", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function mockUpdate() {
  const where = vi.fn().mockResolvedValue(undefined)
  const set = vi.fn().mockReturnValue({ where })
  ;(db.update as ReturnType<typeof vi.fn>).mockReturnValue({ set })
  return { set, where }
}

describe("[SG-api] PATCH /api/trackers/[id] seedRule", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(authenticate).mockResolvedValue({ encryptionKey: VALID_KEY })
  })

  it("[SG-api] saves a valid seedRule on the tracker", async () => {
    const { set } = mockUpdate()
    const seedRule = { minSeedHours: 72, minRatio: 1, satisfiedBy: "either" }

    const res = await PATCH(makePatchRequest({ seedRule }), {
      params: Promise.resolve({ id: "7" }),
    })

    expect(res.status).toBe(200)
    expect(set).toHaveBeenCalledTimes(1)
    const updates = set.mock.calls[0][0] as Record<string, unknown>
    expect(updates.seedRule).toEqual(seedRule)
  })

  it("[SG-api] seedRule null clears the column", async () => {
    const { set } = mockUpdate()

    const res = await PATCH(makePatchRequest({ seedRule: null }), {
      params: Promise.resolve({ id: "7" }),
    })

    expect(res.status).toBe(200)
    const updates = set.mock.calls[0][0] as Record<string, unknown>
    expect(updates).toHaveProperty("seedRule", null)
  })

  it("[SG-api] rejects an invalid seedRule with 400 seedRule error", async () => {
    const { set } = mockUpdate()

    const res = await PATCH(makePatchRequest({ seedRule: { satisfiedBy: "maybe", minRatio: 1 } }), {
      params: Promise.resolve({ id: "7" }),
    })

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/^seedRule /)
    expect(set).not.toHaveBeenCalled()
  })

  it("[SG-api] serializeTrackerResponse exposes seedRule on the tracker summary", () => {
    const seedRule = { minSeedHours: 72, minRatio: 1.0, satisfiedBy: "either" as const }
    const row = {
      id: 7,
      name: "Shadow",
      baseUrl: "https://shadow.example.test",
      apiPath: "/api/user",
      platformType: "unit3d",
      encryptedApiToken: "secret",
      encryptedLoginCredentials: null,
      isActive: true,
      lastPolledAt: null,
      lastError: null,
      lastErrorAt: null,
      consecutiveFailures: 0,
      pausedAt: null,
      userPausedAt: null,
      autoPauseAlertedAt: null,
      color: "#00d4ff",
      qbtTag: "shadow",
      mouseholeUrl: null,
      hideUnreadBadges: false,
      remoteUserId: null,
      platformMeta: null,
      avatarData: null,
      avatarMimeType: null,
      avatarCachedAt: null,
      avatarRemoteUrl: null,
      useProxy: false,
      countCrossSeedUnsatisfied: false,
      isFavorite: false,
      sortOrder: null,
      joinedAt: null,
      lastAccessAt: null,
      profileUrl: null,
      seedRule,
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
    }

    const result = serializeTrackerResponse(row, null, (v) => v ?? null)
    expect(result.seedRule).toEqual(seedRule)
  })
})
