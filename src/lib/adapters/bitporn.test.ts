// src/lib/adapters/bitporn.test.ts

import { afterEach, describe, expect, it, vi } from "vitest"
import { findRegistryEntry } from "@/data/tracker-registry"
import { BitpornAdapter, parseBpMe } from "./bitporn"
import { DEFAULT_API_PATHS, getAdapter, VALID_PLATFORM_TYPES } from "./index"

const ME = {
  username: "bpuser",
  class: "User",
  uploaded: 53687091200,
  downloaded: 1073741824,
  ratio: 50,
  bon: 1234.5,
  seeding: 7,
  leeching: 1,
  hnr_pending: 2,
  hnr_open: 3,
}

const CREDS_JSON = JSON.stringify({ username: "bpuser", password: "s3cret-PASS-xyz" })
const TOKEN = "tok_0123456789abcdef0123456789abcdef"
const COOKIE_VALUE = "SESSION-COOKIE-abc"

function loginOkResponse(): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: {
      getSetCookie: () => [`sid=${COOKIE_VALUE}; Path=/; HttpOnly`],
    } as unknown as Headers,
  } as Response
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: { getSetCookie: () => [] } as unknown as Headers,
    json: async () => body,
  } as Response
}

function headersOf(call: unknown[]): Record<string, string> {
  return ((call[1] as RequestInit | undefined)?.headers ?? {}) as Record<string, string>
}

describe("BitpornAdapter", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("[BP-login] cookie login posts JSON credentials then sends the session cookie to /api/me", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(loginOkResponse())
      .mockResolvedValueOnce(jsonResponse(ME))
    vi.stubGlobal("fetch", fetchMock)

    const adapter = new BitpornAdapter()
    const stats = await adapter.fetchStats("https://bitporn.eu", CREDS_JSON, "/api/me")

    expect(fetchMock).toHaveBeenCalledTimes(2)

    const loginCall = fetchMock.mock.calls[0]
    expect(loginCall[0]).toBe("https://bitporn.eu/api/auth/login")
    expect((loginCall[1] as RequestInit).method).toBe("POST")
    expect(JSON.parse((loginCall[1] as RequestInit).body as string)).toEqual({
      username: "bpuser",
      password: "s3cret-PASS-xyz",
    })

    const meCall = fetchMock.mock.calls[1]
    expect(meCall[0]).toBe("https://bitporn.eu/api/me")
    expect(headersOf(meCall).Cookie).toBe(`sid=${COOKIE_VALUE}`)

    expect(stats.uploadedBytes).toBe(53687091200n)
  })

  it("[BP-login] token mode skips login and sends a Bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(ME))
    vi.stubGlobal("fetch", fetchMock)

    const adapter = new BitpornAdapter()
    const stats = await adapter.fetchStats("https://bitporn.eu", TOKEN, "/api/me")

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const meCall = fetchMock.mock.calls[0]
    expect(meCall[0]).toBe("https://bitporn.eu/api/me")
    expect(headersOf(meCall).Authorization).toBe(`Bearer ${TOKEN}`)
    expect(stats.username).toBe("bpuser")
  })

  it("[BP-fields] every /api/me field is mapped", () => {
    const stats = parseBpMe(ME, "x")
    expect(stats.uploadedBytes).toBe(53687091200n)
    expect(stats.downloadedBytes).toBe(1073741824n)
    expect(stats.ratio).toBe(50)
    expect(stats.seedbonus).toBe(1234.5)
    expect(stats.seedingCount).toBe(7)
    expect(stats.leechingCount).toBe(1)
    expect(stats.hitAndRuns).toBe(3)
    expect(stats.platformMeta).toEqual({ hnrPending: 2, hnrOpen: 3 })
    expect(stats.username).toBe("bpuser")
    expect(stats.group).toBe("User")
    expect(stats.bufferBytes).toBe(52613349376n)
    expect(stats.requiredRatio).toBeNull()
  })

  it("[BP-fields] numeric strings and a {user:{...}} wrapper parse the same", () => {
    const wrapped = {
      user: {
        username: "bpuser",
        class: "User",
        uploaded: "53687091200",
        downloaded: "1073741824",
        ratio: "50",
        bon: "1234.5",
        seeding: "7",
        leeching: "1",
        hnr_pending: "2",
        hnr_open: "3",
      },
    }
    const stats = parseBpMe(wrapped, "x")
    expect(stats.uploadedBytes).toBe(53687091200n)
    expect(stats.downloadedBytes).toBe(1073741824n)
    expect(stats.ratio).toBe(50)
    expect(stats.seedbonus).toBe(1234.5)
    expect(stats.seedingCount).toBe(7)
    expect(stats.leechingCount).toBe(1)
    expect(stats.hitAndRuns).toBe(3)
    expect(stats.platformMeta).toEqual({ hnrPending: 2, hnrOpen: 3 })
    expect(stats.username).toBe("bpuser")
    expect(stats.group).toBe("User")
    expect(stats.bufferBytes).toBe(52613349376n)
    expect(stats.requiredRatio).toBeNull()
  })

  it("[BP-fields] missing uploaded throws a named error", () => {
    const { uploaded: _omitted, ...rest } = ME
    expect(() => parseBpMe(rest, "x")).toThrow(
      "BitPorn /api/me response missing uploaded/downloaded"
    )
  })

  it("[BP-authfail] login 401 rejects with an auth error that leaks no secret", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({}, 401))
    vi.stubGlobal("fetch", fetchMock)

    const adapter = new BitpornAdapter()
    const err = await adapter
      .fetchStats("https://bitporn.eu", CREDS_JSON, "/api/me")
      .then(() => null)
      .catch((e: unknown) => e as Error)

    expect(err).toBeInstanceOf(Error)
    expect(err?.message.startsWith("BitPorn authentication failed")).toBe(true)
    expect(err?.message).not.toContain("s3cret-PASS-xyz")
  })

  it("[BP-authfail] expired session (/api/me 401) rejects without leaking the cookie", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(loginOkResponse())
      .mockResolvedValueOnce(jsonResponse({}, 401))
    vi.stubGlobal("fetch", fetchMock)

    const adapter = new BitpornAdapter()
    const err = await adapter
      .fetchStats("https://bitporn.eu", CREDS_JSON, "/api/me")
      .then(() => null)
      .catch((e: unknown) => e as Error)

    expect(err).toBeInstanceOf(Error)
    expect(err?.message.startsWith("BitPorn authentication failed")).toBe(true)
    expect(err?.message).not.toContain(COOKIE_VALUE)
    expect(err?.message).not.toContain("s3cret-PASS-xyz")
  })

  it("[BP-authfail] token 401 does not leak the token", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({}, 401))
    vi.stubGlobal("fetch", fetchMock)

    const adapter = new BitpornAdapter()
    const err = await adapter
      .fetchStats("https://bitporn.eu", TOKEN, "/api/me")
      .then(() => null)
      .catch((e: unknown) => e as Error)

    expect(err).toBeInstanceOf(Error)
    expect(err?.message.startsWith("BitPorn authentication failed")).toBe(true)
    expect(err?.message).not.toContain(TOKEN)
  })

  it("[BP-authfail] fetchRaw records the error instead of throwing", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({}, 401))
    vi.stubGlobal("fetch", fetchMock)

    const adapter = new BitpornAdapter()
    const calls = await adapter.fetchRaw("https://bitporn.eu", CREDS_JSON, "/api/me")

    expect(calls).toHaveLength(1)
    expect(calls[0].label).toBe("Account (/api/me)")
    expect(calls[0].endpoint).toBe("/api/me")
    expect(calls[0].data).toBeNull()
    expect(calls[0].error?.startsWith("BitPorn authentication failed")).toBe(true)
  })

  it("[BP-reg] adapter registered and selectable", () => {
    expect(getAdapter("bitporn")).toBeInstanceOf(BitpornAdapter)
    expect(VALID_PLATFORM_TYPES).toContain("bitporn")
    expect(DEFAULT_API_PATHS.bitporn).toBe("/api/me")
    const entry = findRegistryEntry("https://bitporn.eu")
    expect(entry?.slug).toBe("bitporn")
    expect(entry?.platform).toBe("bitporn")
  })
})
