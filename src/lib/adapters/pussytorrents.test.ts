// src/lib/adapters/pussytorrents.test.ts

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { findRegistryEntry } from "@/data/tracker-registry"
import { sanitizeNetworkError } from "@/lib/error-utils"
import { DEFAULT_API_PATHS, getAdapter, VALID_PLATFORM_TYPES } from "./index"
import { PussytorrentsAdapter, parsePtProfile } from "./pussytorrents"

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.reject(new Error("unstubbed fetch"))
  )
})
afterEach(() => {
  vi.restoreAllMocks()
})

const BASE_URL = "https://pussytorrents.org"
const CREDS_JSON = JSON.stringify({ username: "ptuser", password: "s3cret-PASS-xyz" })
const COOKIE_VALUE = "COOKIE-VALUE-xyz"

const FIXTURE_A = `<!doctype html><html><head><title>PussyTorrents</title></head><body>
  <a href="/user/account/logout">Logout</a>
  <span class="profile-uploaded-details">12.50 GB</span>
  <span class="profile-downloaded-details">3.25 GB</span>
  <span class="profile-ratio-details">3.846</span>
  <div class="div-menu-item" title="Uploaded (Seeding)">7</div>
  <div class="div-menu-item" title="Downloaded (Leeching)">1</div>
  <p>Bonus Points: 1,234.5</p>
  <p>Hit &amp; Runs: 2</p>
  <p>Class: Power User</p>
</body></html>`

const FIXTURE_B = `<!doctype html><html><head><title>PussyTorrents</title></head><body>
  <a href="/user/account/logout">Logout</a>
  <p>Uploaded: 12.50 GB</p>
  <p>Downloaded: 3.25 GB</p>
  <p>Ratio: 3.846</p>
  <p>Seeding: 7</p>
  <p>Leeching: 1</p>
  <p>Bonus: 1,234.5</p>
  <p>H&amp;R: 2</p>
  <p>Class: Power User</p>
</body></html>`

function loginOkResponse(): Response {
  return {
    status: 302,
    ok: false,
    headers: {
      getSetCookie: () => [`ptsess=${COOKIE_VALUE}; path=/; HttpOnly`],
      get: () => null,
    },
    text: async () => "",
  } as unknown as Response
}

function pageResponse(html: string, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: status === 200 ? "OK" : "Error",
    headers: { get: () => null },
    text: async () => html,
  } as unknown as Response
}

function headersOf(call: unknown[]): Record<string, string> {
  return ((call[1] as RequestInit | undefined)?.headers ?? {}) as Record<string, string>
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error("expected rejection")
    },
    (e: unknown) => e as Error
  )
}

describe("PussytorrentsAdapter", () => {
  it("[PT-login] login posts the form then fetches the profile with the session cookie", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValueOnce(loginOkResponse()).mockResolvedValueOnce(pageResponse(FIXTURE_A))

    const adapter = new PussytorrentsAdapter()
    const stats = await adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile")

    expect(fetchMock).toHaveBeenCalledTimes(2)

    const loginCall = fetchMock.mock.calls[0]
    expect(loginCall[0]).toBe("https://pussytorrents.org/user/account/login/")
    const loginInit = loginCall[1] as RequestInit
    expect(loginInit.method).toBe("POST")
    expect(loginInit.redirect).toBe("manual")
    const body = loginInit.body as string
    expect(body).toContain("username=ptuser")
    expect(body).toContain("password=s3cret-PASS-xyz")
    expect(body).toContain("remember_me=on")

    const profileCall = fetchMock.mock.calls[1]
    expect(profileCall[0]).toBe("https://pussytorrents.org/profile/ptuser")
    expect(headersOf(profileCall).Cookie).toBe(`ptsess=${COOKIE_VALUE}`)

    expect(stats.uploadedBytes).toBe(12500000000n)
  })

  it("[PT-login] each poll is one login plus one profile request, never more", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(loginOkResponse())
      .mockResolvedValueOnce(pageResponse(FIXTURE_A))
      .mockResolvedValueOnce(loginOkResponse())
      .mockResolvedValueOnce(pageResponse(FIXTURE_A))

    const adapter = new PussytorrentsAdapter()
    await adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile")
    await adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile")

    expect(fetchMock).toHaveBeenCalledTimes(4)
    const methods = fetchMock.mock.calls.map((call) => (call[1] as RequestInit).method)
    expect(methods).toEqual(["POST", undefined, "POST", undefined])
    expect(fetchMock.mock.calls[0][0]).toBe("https://pussytorrents.org/user/account/login/")
    expect(fetchMock.mock.calls[1][0]).toBe("https://pussytorrents.org/profile/ptuser")
    expect(fetchMock.mock.calls[2][0]).toBe("https://pussytorrents.org/user/account/login/")
    expect(fetchMock.mock.calls[3][0]).toBe("https://pussytorrents.org/profile/ptuser")
  })
})

describe("parsePtProfile", () => {
  it("[PT-fields] every stat is mapped from the TL-style profile", () => {
    const stats = parsePtProfile(FIXTURE_A, "ptuser")
    expect(stats.username).toBe("ptuser")
    expect(stats.group).toBe("Power User")
    expect(stats.uploadedBytes).toBe(12500000000n)
    expect(stats.downloadedBytes).toBe(3250000000n)
    expect(stats.ratio).toBeCloseTo(3.846)
    expect(stats.bufferBytes).toBe(9250000000n)
    expect(stats.seedingCount).toBe(7)
    expect(stats.leechingCount).toBe(1)
    expect(stats.seedbonus).toBeCloseTo(1234.5)
    expect(stats.hitAndRuns).toBe(2)
    expect(stats.requiredRatio).toBeNull()
    expect(stats.warned).toBeNull()
    expect(stats.freeleechTokens).toBeNull()
  })

  it("[PT-fields] plain-label profile maps the same values", () => {
    const stats = parsePtProfile(FIXTURE_B, "ptuser")
    expect(stats.username).toBe("ptuser")
    expect(stats.group).toBe("Power User")
    expect(stats.uploadedBytes).toBe(12500000000n)
    expect(stats.downloadedBytes).toBe(3250000000n)
    expect(stats.ratio).toBeCloseTo(3.846)
    expect(stats.bufferBytes).toBe(9250000000n)
    expect(stats.seedingCount).toBe(7)
    expect(stats.leechingCount).toBe(1)
    expect(stats.seedbonus).toBeCloseTo(1234.5)
    expect(stats.hitAndRuns).toBe(2)
    expect(stats.requiredRatio).toBeNull()
    expect(stats.warned).toBeNull()
    expect(stats.freeleechTokens).toBeNull()
  })

  it("[PT-fields] infinite ratio is 0 and absent bonus/H&R are null", () => {
    const html = `<!doctype html><html><body>
      <a href="/user/account/logout">Logout</a>
      <p>Uploaded: 1.00 GB</p>
      <p>Downloaded: 0 B</p>
      <p>Ratio: ∞</p>
    </body></html>`
    const stats = parsePtProfile(html, "ptuser")
    expect(stats.uploadedBytes).toBe(1000000000n)
    expect(stats.downloadedBytes).toBe(0n)
    expect(stats.ratio).toBe(0)
    expect(stats.seedbonus).toBeNull()
    expect(stats.hitAndRuns).toBeNull()
  })

  it("[PT-fields] missing uploaded/downloaded throws a named error", () => {
    const html = `<!doctype html><html><body>
      <a href="/user/account/logout">Logout</a>
      <p>Class: Power User</p>
    </body></html>`
    expect(() => parsePtProfile(html, "ptuser")).toThrow("Could not find PussyTorrents profile stats")
  })
})

describe("PussytorrentsAdapter auth failures", () => {
  it("[PT-authfail] bad password: login page with alert-error", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValueOnce({
      status: 200,
      ok: true,
      statusText: "OK",
      headers: { getSetCookie: () => [], get: () => null },
      text: async () => `<div class="alert alert-error">Invalid username or password</div>`,
    } as unknown as Response)

    const adapter = new PussytorrentsAdapter()
    const err = await captureError(adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile"))

    expect(err).toBeInstanceOf(Error)
    expect(err.message).not.toContain("s3cret-PASS-xyz")
    expect(sanitizeNetworkError(err.message, "Poll failed")).toBe("Invalid credentials")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("[PT-authfail] login 401 is an auth failure", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValueOnce({
      status: 401,
      ok: false,
      statusText: "Unauthorized",
      headers: { getSetCookie: () => [], get: () => null },
      text: async () => "",
    } as unknown as Response)

    const adapter = new PussytorrentsAdapter()
    const err = await captureError(adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile"))

    expect(err).toBeInstanceOf(Error)
    expect(err.message).not.toContain("s3cret-PASS-xyz")
    expect(sanitizeNetworkError(err.message, "Poll failed")).toBe("Authentication failed")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("[PT-authfail] expired session (profile 302) sets Session expired without a re-login", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(loginOkResponse())
      .mockResolvedValueOnce(pageResponse("", 302))

    const adapter = new PussytorrentsAdapter()
    const err = await captureError(adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile"))

    expect(err).toBeInstanceOf(Error)
    expect(sanitizeNetworkError(err.message, "Poll failed")).toBe("Session expired")
    expect(err.message).not.toContain(COOKIE_VALUE)
    expect(err.message).not.toContain("s3cret-PASS-xyz")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("[PT-authfail] profile page without a logout link is an expired session", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(loginOkResponse())
      .mockResolvedValueOnce(
        pageResponse(`<!doctype html><html><body><form action="/user/account/login/">login</form></body></html>`)
      )

    const adapter = new PussytorrentsAdapter()
    const err = await captureError(adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile"))

    expect(err).toBeInstanceOf(Error)
    expect(sanitizeNetworkError(err.message, "Poll failed")).toBe("Session expired")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("[PT-authfail] profile 401 is an auth failure with no secret", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(loginOkResponse())
      .mockResolvedValueOnce(pageResponse("", 401))

    const adapter = new PussytorrentsAdapter()
    const err = await captureError(adapter.fetchStats(BASE_URL, CREDS_JSON, "/profile"))

    expect(err).toBeInstanceOf(Error)
    expect(sanitizeNetworkError(err.message, "Poll failed")).toBe("Authentication failed")
    expect(err.message).not.toContain(COOKIE_VALUE)
    expect(err.message).not.toContain("s3cret-PASS-xyz")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("[PT-authfail] fetchRaw records the error instead of throwing", async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValueOnce({
      status: 401,
      ok: false,
      statusText: "Unauthorized",
      headers: { getSetCookie: () => [], get: () => null },
      text: async () => "",
    } as unknown as Response)

    const adapter = new PussytorrentsAdapter()
    const calls = await adapter.fetchRaw(BASE_URL, CREDS_JSON, "/profile")

    expect(calls).toHaveLength(1)
    expect(calls[0].label).toBe("Profile Page")
    expect(calls[0].endpoint).toBe("/profile/ptuser")
    expect(calls[0].data).toBeNull()
    expect(typeof calls[0].error).toBe("string")
    expect(calls[0].error?.length).toBeGreaterThan(0)
    expect(calls[0].error).not.toContain("s3cret-PASS-xyz")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("PussytorrentsAdapter registration", () => {
  it("[PT-reg] adapter registered and selectable", () => {
    expect(getAdapter("pussytorrents")).toBeInstanceOf(PussytorrentsAdapter)
    expect(VALID_PLATFORM_TYPES).toContain("pussytorrents")
    expect(DEFAULT_API_PATHS.pussytorrents).toBe("/profile")
    const entry = findRegistryEntry("https://pussytorrents.org")
    expect(entry?.slug).toBe("pussytorrents")
    expect(entry?.platform).toBe("pussytorrents")
  })
})
