// src/lib/adapters/unit3d-numeric.test.ts
import { beforeEach, describe, expect, it, vi } from "vitest"
import { parseBytes } from "@/lib/parser"
import fixture from "./__fixtures__/c0fc3a1f-zenith-user-shape.json"
import { Unit3dAdapter } from "./unit3d"

const BASE_URL = "https://znth.cx"
const API_PATH = "/api/user"
const TOKEN = "dummy-zenith-token-0000"

const UPLOADED = 5497558138880
const DOWNLOADED = 1099511627776
const EXPECTED_BUFFER = 4398046511104n

function mockJson(body: unknown) {
  return vi.spyOn(global, "fetch").mockResolvedValueOnce({
    ok: true,
    json: async () => body,
  } as Response)
}

function zenithBody(overrides: Record<string, unknown> = {}) {
  return { ...structuredClone(fixture), uploaded: UPLOADED, downloaded: DOWNLOADED, ...overrides }
}

describe("UNIT3D numeric fields (Zenith shape)", () => {
  const adapter = new Unit3dAdapter()

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("FF: zenith shape: int bytes, derived buffer", async () => {
    mockJson(zenithBody())

    const stats = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH)

    expect(stats.uploadedBytes).toBe(5497558138880n)
    expect(stats.downloadedBytes).toBe(1099511627776n)
    expect(stats.bufferBytes).toBe(EXPECTED_BUFFER)
    expect(stats.ratio).toBe(0.5)
    expect(stats.seedbonus).toBeNull()
  })

  it("FF: string seedbonus parses", async () => {
    mockJson(zenithBody({ seedbonus: "964533.23" }))

    const stats = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH)

    expect(stats.seedbonus).toBe(964533.23)
    expect(stats.uploadedBytes).toBe(5497558138880n)
    expect(stats.downloadedBytes).toBe(1099511627776n)
    expect(stats.bufferBytes).toBe(EXPECTED_BUFFER)
  })

  it("[S1-seedbonus-num] JSON-number seedbonus maps to a number", async () => {
    mockJson(zenithBody({ seedbonus: 1234.5 }))

    const stats = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH)

    expect(stats.seedbonus).toBe(1234.5)
  })

  it("FF: absent buffer derives", async () => {
    const body = zenithBody()
    delete (body as Record<string, unknown>).buffer
    mockJson(body)

    const stats = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH)

    expect(stats.bufferBytes).toBe(EXPECTED_BUFFER)
  })

  it("FF: numeric buffer used as sent", async () => {
    mockJson(zenithBody({ buffer: 123456789 }))

    const stats = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH)

    expect(stats.uploadedBytes).toBe(5497558138880n)
    expect(stats.downloadedBytes).toBe(1099511627776n)
    expect(stats.bufferBytes).toBe(123456789n)
  })

  it("FF: null uploaded is a named Error", async () => {
    mockJson(zenithBody({ uploaded: null }))

    const err = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH).then(
      () => null,
      (e: unknown) => e
    )

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(TypeError)
    expect((err as Error).message).toContain("uploaded")
  })

  it("FF: absent downloaded is a named Error", async () => {
    const body = zenithBody()
    delete (body as Record<string, unknown>).downloaded
    mockJson(body)

    const err = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH).then(
      () => null,
      (e: unknown) => e
    )

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(TypeError)
    expect((err as Error).message).toContain("downloaded")
  })

  it("garbage buffer is an Error", async () => {
    mockJson(zenithBody({ buffer: true }))

    const boolErr = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH).then(
      () => null,
      (e: unknown) => e
    )

    expect(boolErr).toBeInstanceOf(Error)
    expect(boolErr).not.toBeInstanceOf(TypeError)
    expect((boolErr as Error).message).toContain("buffer")

    mockJson(zenithBody({ buffer: "not bytes" }))

    const stringErr = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH).then(
      () => null,
      (e: unknown) => e
    )

    expect(stringErr).toBeInstanceOf(Error)
    expect(stringErr).not.toBeInstanceOf(TypeError)
  })

  it("string-form UNIT3D unchanged", async () => {
    mockJson({
      username: "JohnDoe",
      group: "Power User",
      uploaded: "500.25 GiB",
      downloaded: "125.50 GiB",
      ratio: "3.99",
      buffer: "374.75 GiB",
      seeding: 156,
      leeching: 2,
      seedbonus: "12500.00",
      hit_and_runs: 0,
    })

    const stats = await adapter.fetchStats("https://aither.cc", "fake-token", "/api/user")

    expect(stats.uploadedBytes).toBe(parseBytes("500.25 GiB"))
    expect(stats.downloadedBytes).toBe(parseBytes("125.50 GiB"))
    expect(stats.bufferBytes).toBe(parseBytes("374.75 GiB"))
    expect(stats.ratio).toBe(3.99)
    expect(stats.seedbonus).toBe(12500)
  })

  it("active_events ignored", async () => {
    mockJson(zenithBody())

    const stats = await adapter.fetchStats(BASE_URL, TOKEN, API_PATH)

    expect(stats.username).toBe(fixture.username)
    expect(stats.group).toBe(fixture.group)
  })
})
