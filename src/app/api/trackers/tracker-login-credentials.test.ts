// src/app/api/trackers/tracker-login-credentials.test.ts

import { beforeEach, describe, expect, it, vi } from "vitest"
import { authenticate } from "@/lib/api-helpers"
import { decrypt } from "@/lib/crypto"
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
const KEY = Buffer.from(VALID_KEY, "hex")
const USERNAME = "fixture_user"
const PASSWORD = "Fixture-Pass-7f3a"

function makePatchRequest(body: unknown): Request {
  return new Request("http://localhost/api/trackers/1", {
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

describe("[PW-creds-api] PATCH /api/trackers/[id] loginCredentials", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(authenticate).mockResolvedValue({ encryptionKey: VALID_KEY })
  })

  it("[PW-creds-api] encrypts { username, password } into encryptedLoginCredentials and never returns them", async () => {
    const { set } = mockUpdate()

    const res = await PATCH(
      makePatchRequest({ loginCredentials: { username: USERNAME, password: PASSWORD } }),
      { params: Promise.resolve({ id: "1" }) }
    )

    expect(res.status).toBe(200)
    expect(db.update).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledTimes(1)
    const updates = set.mock.calls[0][0] as Record<string, unknown>
    expect(typeof updates.encryptedLoginCredentials).toBe("string")
    const ciphertext = updates.encryptedLoginCredentials as string
    expect(ciphertext).not.toContain(USERNAME)
    expect(ciphertext).not.toContain(PASSWORD)
    expect(JSON.parse(decrypt(ciphertext, KEY))).toEqual({ username: USERNAME, password: PASSWORD })

    const text = await res.text()
    expect(text).not.toContain(USERNAME)
    expect(text).not.toContain(PASSWORD)
    expect(text).not.toContain(ciphertext)
    const json = JSON.parse(text) as Record<string, unknown>
    expect(json.id).toBe(1)
    expect(json).not.toHaveProperty("encryptedLoginCredentials")
  })

  it("[PW-creds-api] trims the username but keeps the password verbatim", async () => {
    const { set } = mockUpdate()
    const res = await PATCH(
      makePatchRequest({ loginCredentials: { username: `  ${USERNAME}  `, password: ` ${PASSWORD} ` } }),
      { params: Promise.resolve({ id: "1" }) }
    )
    expect(res.status).toBe(200)
    const updates = set.mock.calls[0][0] as Record<string, unknown>
    expect(JSON.parse(decrypt(updates.encryptedLoginCredentials as string, KEY))).toEqual({
      username: USERNAME,
      password: ` ${PASSWORD} `,
    })
  })

  it("[PW-creds-api] loginCredentials: null clears the column", async () => {
    const { set } = mockUpdate()
    const res = await PATCH(makePatchRequest({ loginCredentials: null }), {
      params: Promise.resolve({ id: "1" }),
    })
    expect(res.status).toBe(200)
    const updates = set.mock.calls[0][0] as Record<string, unknown>
    expect(updates).toHaveProperty("encryptedLoginCredentials", null)
  })

  it("[PW-creds-api] loginCredentials without a password is a 400", async () => {
    const { set } = mockUpdate()
    const res = await PATCH(makePatchRequest({ loginCredentials: { username: "x" } }), {
      params: Promise.resolve({ id: "1" }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe("loginCredentials must be null or { username, password }")
    expect(set).not.toHaveBeenCalled()
  })

  it("[PW-creds-api] non-object loginCredentials is a 400", async () => {
    mockUpdate()
    const res = await PATCH(makePatchRequest({ loginCredentials: "nope" }), {
      params: Promise.resolve({ id: "1" }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe("loginCredentials must be null or { username, password }")
  })
})
