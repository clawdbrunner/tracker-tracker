// src/lib/adapters/xbtit.test.ts

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { findRegistryEntry } from "@/data/tracker-registry"
import {
  buildFetchOptions,
  DEFAULT_API_PATHS,
  getAdapter,
  VALID_PLATFORM_TYPES,
} from "./index"
import {
  assertLoginHeaders,
  buildLoginRequest,
  isCloudflareChallenge,
  isLoggedOutPage,
  parseXbtitCredentials,
  parseXbtitPage,
  parseXbtitSize,
  resetXbtitCookieCache,
  sendLogin,
  XBTIT_CF_ERROR,
  XbtitAdapter,
} from "./xbtit"

beforeEach(() => {
  vi.spyOn(global, "fetch").mockImplementation(() => Promise.reject(new Error("unstubbed fetch")))
})
afterEach(() => {
  vi.restoreAllMocks()
})

const BASE_URL = "https://hd-space.org"
const VALID_TOKEN = JSON.stringify({ username: "tester", password: "s3cret", uid: "1001" })

const USERCP_HTML = `<!doctype html>
<html>
<head><title>HD-Space :: User Control Panel</title></head>
<body>
<div id="header">
  Welcome back <a href="index.php?page=userdetails&amp;id=1001">tester</a> (Members)
  <a href="index.php?page=usercp">User CP</a>
  <a href="logout.php">Logout</a>
</div>
<table class="header_stats">
  <tr>
    <td class="green">UP: 12.50 GB</td>
    <td class="red">DL: 3.25 GB</td>
    <td class="yellow">Ratio: 3.846</td>
    <td>Bonus: 1,234.50</td>
  </tr>
</table>
<table class="usercp">
  <tr><td>Seeding: 7</td><td>Leeching: 1</td></tr>
</table>
</body>
</html>`

const LOGIN_FORM_HTML = `<!doctype html>
<html>
<head><title>HD-Space :: Login</title></head>
<body>
<form action="index.php?page=login" method="post">
  <input type="text" name="uid" />
  <input type="password" name="pwd" />
  <input type="submit" value="Login" />
</form>
</body>
</html>`

const CF_HTML = `<html><head><title>Just a moment...</title></head><body>cf_chl_opt</body></html>`

function makeHeaders(init: Record<string, string> = {}): Headers {
  const lower: Record<string, string> = {}
  for (const [k, v] of Object.entries(init)) lower[k.toLowerCase()] = v
  return {
    get: (name: string) => lower[name.toLowerCase()] ?? null,
    getSetCookie: () => [],
  } as unknown as Headers
}

function loginResponse(
  cookies: string[] = ["uid=1001; expires=Wed, 01 Jan 2027 00:00:00 GMT; path=/", "pass=abc123hash; expires=Wed, 01 Jan 2027 00:00:00 GMT; path=/"],
  overrides: Partial<Response> = {}
): Response {
  return {
    ok: false,
    status: 302,
    statusText: "Found",
    headers: {
      getSetCookie: () => cookies,
      get: () => null,
    } as unknown as Headers,
    text: async () => "",
    ...overrides,
  } as Response
}

function pageResponse(html: string, overrides: Partial<Response> = {}): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: makeHeaders(),
    text: async () => html,
    ...overrides,
  } as Response
}

function headerResponse(
  status: number,
  headers: Record<string, string>,
  body: string
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 403 ? "Forbidden" : "OK",
    headers: makeHeaders(headers),
    text: async () => body,
  } as Response
}

describe("xbtit adapter — HD-Space", () => {
  const adapter = new XbtitAdapter()

  beforeEach(() => {
    resetXbtitCookieCache()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetXbtitCookieCache()
  })

  it("[HS-login] login POST carries Referer and Origin and the form fields", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))

    const stats = await adapter.fetchStats(BASE_URL, VALID_TOKEN, "")
    expect(stats.username).toBe("tester")

    expect(fetchSpy).toHaveBeenCalledTimes(2)

    const [loginUrl, loginInit] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(loginUrl).toBe("https://hd-space.org/index.php?page=login")
    expect(loginInit.method).toBe("POST")
    const loginHeaders = loginInit.headers as Record<string, string>
    expect(loginHeaders.Origin).toBe("https://hd-space.org")
    expect(loginHeaders.Referer.startsWith("https://hd-space.org/")).toBe(true)
    expect(loginHeaders["Content-Type"]).toBe("application/x-www-form-urlencoded")
    const loginBody = String(loginInit.body)
    expect(loginBody).toContain("uid=tester")
    expect(loginBody).toContain("pwd=s3cret")

    const [pageUrl, pageInit] = fetchSpy.mock.calls[1] as [string, RequestInit]
    expect(pageUrl).toContain("page=usercp")
    expect(pageUrl).toContain("uid=1001")
    expect(pageInit.method ?? "GET").toBe("GET")
    const pageHeaders = pageInit.headers as Record<string, string>
    expect(pageHeaders.Cookie).toContain("uid=1001")
    expect(pageHeaders.Cookie).toContain("pass=abc123hash")
  })

  it("[HS-login] cached uid/pass cookies are reused on the next poll", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))

    await adapter.fetchStats(BASE_URL, VALID_TOKEN, "")
    await adapter.fetchStats(BASE_URL, VALID_TOKEN, "")

    expect(fetchSpy).toHaveBeenCalledTimes(3)
    const methods = fetchSpy.mock.calls.map((call) => (call[1] as RequestInit | undefined)?.method)
    expect(methods[0]).toBe("POST")
    expect(methods[1] ?? "GET").toBe("GET")
    expect(methods[2] ?? "GET").toBe("GET")
    expect(methods.filter((m) => m === "POST")).toHaveLength(1)
  })

  it("[HS-login] expired session re-logs in once", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))
      .mockResolvedValueOnce(pageResponse(LOGIN_FORM_HTML))
      .mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))

    await adapter.fetchStats(BASE_URL, VALID_TOKEN, "")
    const stats = await adapter.fetchStats(BASE_URL, VALID_TOKEN, "")
    expect(stats.uploadedBytes).toBe(13421772800n)
    expect(fetchSpy).toHaveBeenCalledTimes(5)
    const methods = fetchSpy.mock.calls.map((call) => (call[1] as RequestInit | undefined)?.method)
    expect(methods.filter((m) => m === "POST")).toHaveLength(2)

    fetchSpy.mockReset()
    fetchSpy
      .mockResolvedValueOnce(pageResponse(LOGIN_FORM_HTML))
      .mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(pageResponse(LOGIN_FORM_HTML))

    await expect(adapter.fetchStats(BASE_URL, VALID_TOKEN, "")).rejects.toThrow("Session expired")
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })

  it("[HS-login] uid comes from the credentials or remoteUserId, never a constant", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(loginResponse(["uid=4242; path=/", "pass=hash4242; path=/"]))
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))

    await adapter.fetchStats(
      BASE_URL,
      JSON.stringify({ username: "tester", password: "s3cret", uid: "4242" }),
      ""
    )
    expect(fetchSpy.mock.calls[1][0]).toContain("uid=4242")

    fetchSpy.mockReset()
    resetXbtitCookieCache()
    fetchSpy
      .mockResolvedValueOnce(loginResponse(["uid=777; path=/", "pass=hash777; path=/"]))
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))

    await adapter.fetchStats(
      BASE_URL,
      JSON.stringify({ username: "tester", password: "s3cret" }),
      "",
      { remoteUserId: 777 }
    )
    expect(fetchSpy.mock.calls[1][0]).toContain("uid=777")

    fetchSpy.mockReset()
    resetXbtitCookieCache()
    await expect(
      adapter.fetchStats(BASE_URL, JSON.stringify({ username: "tester", password: "s3cret" }), "")
    ).rejects.toThrow("uid")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("[HS-parse] header and usercp stats are parsed", () => {
    const stats = parseXbtitPage(USERCP_HTML, "tester", "1001")
    expect(stats.uploadedBytes).toBe(13421772800n)
    expect(stats.downloadedBytes).toBe(3489660928n)
    expect(stats.ratio).toBeCloseTo(3.846, 3)
    expect(stats.seedbonus).toBeCloseTo(1234.5, 3)
    expect(stats.seedingCount).toBe(7)
    expect(stats.leechingCount).toBe(1)
    expect(stats.bufferBytes).toBe(13421772800n - 3489660928n)
    expect(stats.remoteUserId).toBe(1001)
    expect(stats.group).toBe("Members")
    expect(stats.hitAndRuns).toBeNull()
    expect(stats.requiredRatio).toBeNull()
    expect(stats.warned).toBeNull()
    expect(stats.freeleechTokens).toBeNull()
  })

  it("[HS-parse] unit suffixes are binary", () => {
    expect(parseXbtitSize("512 B")).toBe(512n)
    expect(parseXbtitSize("1.00 KB")).toBe(1024n)
    expect(parseXbtitSize("1.50 MB")).toBe(1572864n)
    expect(parseXbtitSize("2.00 GB")).toBe(2147483648n)
    expect(parseXbtitSize("1.00 TB")).toBe(1099511627776n)
    expect(parseXbtitSize("1,024.00 MB")).toBe(1073741824n)
  })

  it("[HS-parse] non-numeric ratio is computed from up/down", () => {
    const page = `<!doctype html><html><body>
      <a href="index.php?page=userdetails&amp;id=1001">tester</a> (Members)
      <a href="logout.php">Logout</a>
      <td>UP: 2.00 GB</td><td>DL: 1.00 GB</td><td>Ratio: ---</td>
    </body></html>`
    expect(parseXbtitPage(page, "tester", "1001").ratio).toBe(2)

    const zeroDown = `<!doctype html><html><body>
      <a href="index.php?page=userdetails&amp;id=1001">tester</a> (Members)
      <a href="logout.php">Logout</a>
      <td>UP: 2.00 GB</td><td>DL: 0 B</td><td>Ratio: ---</td>
    </body></html>`
    expect(parseXbtitPage(zeroDown, "tester", "1001").ratio).toBe(0)
  })

  it("[HS-parse] missing header stats throws", () => {
    const page = `<!doctype html><html><body>
      <a href="index.php?page=userdetails&amp;id=1001">tester</a> (Members)
      <a href="logout.php">Logout</a>
      <p>Nothing to see here</p>
    </body></html>`
    expect(() => parseXbtitPage(page, "tester", "1001")).toThrow("Could not find HD-Space header stats")
  })

  it("[HS-cf] Cloudflare challenge on login sets cloudflare challenge, one attempt", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(headerResponse(403, { "cf-mitigated": "challenge" }, CF_HTML))
      .mockResolvedValueOnce(headerResponse(403, { "cf-mitigated": "challenge" }, CF_HTML))

    await expect(adapter.fetchStats(BASE_URL, VALID_TOKEN, "")).rejects.toThrow(
      new Error(XBTIT_CF_ERROR)
    )
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    await expect(adapter.fetchStats(BASE_URL, VALID_TOKEN, "")).rejects.toThrow(
      new Error("cloudflare challenge")
    )
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it("[HS-cf] Cloudflare challenge on the page with cached cookies is not retried", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))
      .mockResolvedValueOnce(headerResponse(403, {}, CF_HTML))

    await adapter.fetchStats(BASE_URL, VALID_TOKEN, "")
    await expect(adapter.fetchStats(BASE_URL, VALID_TOKEN, "")).rejects.toThrow(
      new Error("cloudflare challenge")
    )
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[2][0]).toContain("page=usercp")
    expect((fetchSpy.mock.calls[2][1] as RequestInit | undefined)?.method ?? "GET").toBe("GET")
  })

  it("[HS-cf] 403 excessive requests is not retried", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(pageResponse(USERCP_HTML))
      .mockResolvedValueOnce(
        headerResponse(403, {}, "403 Forbidden - due to excessive requests")
      )

    await adapter.fetchStats(BASE_URL, VALID_TOKEN, "")
    await expect(adapter.fetchStats(BASE_URL, VALID_TOKEN, "")).rejects.toThrow(/excessive requests/)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })

  it("[HS-csrf] login without Referer/Origin is never sent", async () => {
    const fetchSpy = vi.spyOn(global, "fetch")

    const noReferer = buildLoginRequest(BASE_URL, "tester", "s3cret")
    delete noReferer.headers.Referer
    await expect(sendLogin(BASE_URL, noReferer)).rejects.toThrow("Referer and Origin")

    const noOrigin = buildLoginRequest(BASE_URL, "tester", "s3cret")
    delete noOrigin.headers.Origin
    await expect(sendLogin(BASE_URL, noOrigin)).rejects.toThrow("Referer and Origin")

    const evilOrigin = buildLoginRequest(BASE_URL, "tester", "s3cret")
    evilOrigin.headers.Origin = "https://evil.example"
    await expect(sendLogin(BASE_URL, evilOrigin)).rejects.toThrow("Referer and Origin")

    expect(fetchSpy).toHaveBeenCalledTimes(0)
  })

  it("[HS-csrf] buildLoginRequest output passes assertLoginHeaders", () => {
    expect(() =>
      assertLoginHeaders(buildLoginRequest("https://hd-space.org", "tester", "s3cret").headers, "https://hd-space.org")
    ).not.toThrow()
    expect(() =>
      assertLoginHeaders(
        buildLoginRequest("https://hd-space.org/", "tester", "s3cret").headers,
        "https://hd-space.org/"
      )
    ).not.toThrow()
  })

  it("[HS-reg] xbtit adapter and HD-Space registry entry are registered", () => {
    expect(getAdapter("xbtit")).toBeInstanceOf(XbtitAdapter)
    expect(VALID_PLATFORM_TYPES).toContain("xbtit")
    expect(DEFAULT_API_PATHS.xbtit).toBe("/index.php")

    const entry = findRegistryEntry("https://hd-space.org")
    expect(entry?.slug).toBe("hdspace")
    expect(entry?.platform).toBe("xbtit")
    expect(entry?.rules?.minimumRatio).toBe(1)

    const opts = buildFetchOptions("https://hd-space.org", { remoteUserId: 5 })
    expect(opts.remoteUserId).toBe(5)
  })
})

describe("xbtit helper functions", () => {
  it("parseXbtitCredentials validates the uid and never echoes the password", () => {
    expect(parseXbtitCredentials(VALID_TOKEN)).toEqual({
      username: "tester",
      password: "s3cret",
      uid: "1001",
    })
    expect(
      parseXbtitCredentials(JSON.stringify({ username: "tester", password: "s3cret", uid: 1001 }))
        .uid
    ).toBe("1001")
    expect(
      parseXbtitCredentials(JSON.stringify({ username: "tester", password: "s3cret" }), 55).uid
    ).toBe("55")
    expect(() =>
      parseXbtitCredentials(JSON.stringify({ username: "tester", password: "s3cret" }))
    ).toThrow("uid (numeric user id) is required")
    expect(() =>
      parseXbtitCredentials(JSON.stringify({ username: "tester", password: "s3cret", uid: "abc" }))
    ).toThrow("uid (numeric user id) is required")

    try {
      parseXbtitCredentials(JSON.stringify({ username: "", password: "s3cret", uid: "1001" }))
    } catch (err) {
      expect((err as Error).message).not.toContain("s3cret")
    }
    expect(() => parseXbtitCredentials("not-json")).toThrow("xbtit")
  })

  it("parseXbtitSize rejects unknown formats", () => {
    expect(() => parseXbtitSize("12.5 XB")).toThrow("Invalid xbtit size")
    expect(() => parseXbtitSize("n/a")).toThrow("Invalid xbtit size")
  })

  it("isCloudflareChallenge detects headers and body markers", () => {
    expect(isCloudflareChallenge(403, makeHeaders({ "cf-mitigated": "challenge" }), "")).toBe(true)
    expect(isCloudflareChallenge(200, undefined, "<title>Just a moment...</title>")).toBe(true)
    expect(isCloudflareChallenge(200, undefined, "var cf_chl_opt = {}")).toBe(true)
    expect(isCloudflareChallenge(200, undefined, "https://challenges.cloudflare.com/x")).toBe(true)
    expect(isCloudflareChallenge(200, undefined, "Attention Required! | Cloudflare")).toBe(true)
    expect(isCloudflareChallenge(200, makeHeaders(), "<html>ok</html>")).toBe(false)
  })

  it("isLoggedOutPage detects a login form or missing logout link", () => {
    expect(isLoggedOutPage(LOGIN_FORM_HTML)).toBe(true)
    expect(isLoggedOutPage(`<input name=pwd>`)).toBe(true)
    expect(isLoggedOutPage(`<html><body>hello</body></html>`)).toBe(true)
    expect(isLoggedOutPage(USERCP_HTML)).toBe(false)
  })

  it("parseXbtitPage throws on a Cloudflare challenge body", () => {
    expect(() => parseXbtitPage(CF_HTML, "tester", "1001")).toThrow("cloudflare challenge")
  })
})
