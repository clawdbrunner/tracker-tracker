// src/lib/__tests__/prewarn-session-shadow.test.ts

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const BASE_URL = "https://shadow.example.test"
const USERNAME = "fixture_user"
const PASSWORD = "Fixture-Pass-7f3a"
const CREDS = { username: USERNAME, password: PASSWORD }
const T0 = Date.UTC(2026, 11, 24, 12, 0, 0)

const fake = vi.hoisted(() => {
  const state = {
    loginState: new Map<number, Date>(),
    loginStateSelects: 0,
    updates: [] as Array<Record<string, unknown>>,
  }
  const trackerLoginState = { __name: "tracker_login_state" }
  const trackerPrewarns = { __name: "tracker_prewarns" }
  const notificationTargets = { __name: "notification_targets" }
  const db = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            if (table === trackerLoginState) {
              state.loginStateSelects++
              const rows: Array<{ lastLoginAt: Date }> = []
              for (const lastLoginAt of state.loginState.values()) rows.push({ lastLoginAt })
              return rows
            }
            return []
          }),
        })),
      })),
    })),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((vals: Record<string, unknown>) => ({
        onConflictDoUpdate: vi.fn(async () => {
          if (table === trackerLoginState) {
            state.loginState.set(vals.trackerId as number, vals.lastLoginAt as Date)
          }
        }),
        onConflictDoNothing: vi.fn(() => ({
          returning: vi.fn(async () => []),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((vals: Record<string, unknown>) => {
        state.updates.push(vals)
        return { where: vi.fn(async () => undefined) }
      }),
    })),
    delete: vi.fn(),
  }
  return { state, db, trackerLoginState, trackerPrewarns, notificationTargets }
})

vi.mock("@/lib/db", () => ({ db: fake.db }))
vi.mock("@/lib/db/schema", () => ({
  trackerLoginState: fake.trackerLoginState,
  trackerPrewarns: fake.trackerPrewarns,
  notificationTargets: fake.notificationTargets,
}))
const logger = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}))

vi.mock("@/lib/logger", () => ({ log: logger }))

const realFetch = globalThis.fetch

// Redacted live Shadow /login structure: classless POST form, _token twice on the page
// (a non-login search form first), _captcha, empty _username honeypot, random-name hidden
// timer field, multi-line input tags, single-quoted checkbox, no auth-form__form anywhere.
const SHADOW_LOGIN_HTML = `<!DOCTYPE html>
<html>
<head><title>Login - Shadow</title></head>
<body>
<form method="GET" action="${BASE_URL}/search">
  <input type="hidden" name="_token" value="other_form_token">
  <input type="text" name="q">
</form>
<form method="POST" action="${BASE_URL}/login">
  <input type="hidden" name="_token" value="csrf_shadow_token" autocomplete="off">
  <input type="hidden" name="_captcha" value="captcha_shadow_value" />
  <div style="display:none"><input id="_username" type="text" name="_username" value="" /></div>
  <input type="hidden" name="i2erymkljyyhSARZ" value="1798100000" />
  <input
    type="text"
    name="username"
    id="username"
    value=""
  />
  <input
    type="password"
    name="password"
    id="password"
  />
  <input type='checkbox' name='remember' id='remember'>
  <button type="submit">Sign in</button>
</form>
</body>
</html>`

const LEGACY_LOGIN_HTML = `<!DOCTYPE html>
<html>
<body>
<form class="auth-form__form" method="POST" action="${BASE_URL}/login">
  <input type="hidden" name="_token" value="csrf_legacy_token">
  <input type="hidden" name="_captcha" value="captcha_legacy_value">
  <input type="text" name="username" value="">
  <input type="password" name="password" value="">
  <input type="checkbox" name="remember" value="on">
  <button type="submit">Sign in</button>
</form>
</body>
</html>`

const NOPASSWORD_LOGIN_HTML = `<html><body><form class="auth-form__form" method="POST" action="${BASE_URL}/login"><input type="hidden" name="_token" value="csrf_nopassword_token"></form></body></html>`

const LOGIN_COOKIE = "shadow_session=LOGIN_SET_COOKIE_value_001; path=/"
const LOGIN_COOKIE_VALUE = "shadow_session=LOGIN_SET_COOKIE_value_001"
const PAGE_COOKIE = "shadow_session=PAGE_SET_COOKIE_value_002; path=/"
const PAGE_COOKIE_VALUE = "shadow_session=PAGE_SET_COOKIE_value_002"

const PAGE_HTML = `<html><body><h1>My Torrents</h1><a href="/logout">Logout</a>
<table><tr x-data="userHistory" data-history-id="6115"><td><a class="user-torrents__name" href="${BASE_URL}/torrents/6115">South.Park.S01.1080p &amp; Extras</a></td></tr></table>
</body></html>`

const PAGE_URL = `${BASE_URL}/users/${USERNAME}/torrents?prewarn=include`

function htmlResponse(html: string, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "text/html" })
  for (const c of cookies) headers.append("set-cookie", c)
  return new Response(html, { status, headers })
}

function redirectResponse(status: number, location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location })
  for (const c of cookies) headers.append("set-cookie", c)
  return new Response(null, { status, headers })
}

type CallLog = Array<{ kind: string; url?: string; method?: string; body?: string }>

function installFetch(
  log: CallLog,
  overrides: {
    loginHtml?: () => string
    post?: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
    page?: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
  } = {}
) {
  const handler = {
    loginHtml: overrides.loginHtml,
    post: overrides.post,
    page: overrides.page,
  }
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? "GET").toUpperCase()
    if (method === "GET" && url === `${BASE_URL}/login`) {
      log.push({ kind: "login-get", url, method })
      return htmlResponse(handler.loginHtml ? handler.loginHtml() : SHADOW_LOGIN_HTML, 200, [
        LOGIN_COOKIE,
      ])
    }
    if (method === "POST" && url === `${BASE_URL}/login`) {
      log.push({ kind: "login-post", url, method, body: String(init?.body ?? "") })
      if (handler.post) return await handler.post(url, init)
      return redirectResponse(302, `${BASE_URL}/`, [LOGIN_COOKIE])
    }
    if (method === "GET" && url === PAGE_URL) {
      log.push({ kind: "page-get", url, method })
      if (handler.page) return await handler.page(url, init)
      return htmlResponse(PAGE_HTML, 200, [PAGE_COOKIE])
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  vi.stubGlobal("fetch", fn)
  return Object.assign(fn, { handler })
}

function logText(): string {
  return JSON.stringify([
    ...logger.warn.mock.calls,
    ...logger.error.mock.calls,
    ...logger.info.mock.calls,
    ...logger.debug.mock.calls,
  ])
}

function assertNoSecretsInLogs() {
  const text = logText()
  expect(logger.warn.mock.calls.length + logger.error.mock.calls.length).toBeGreaterThanOrEqual(0)
  expect(text).not.toContain(PASSWORD)
  expect(text).not.toContain(USERNAME)
  expect(text).not.toContain("csrf_shadow_token")
  expect(text).not.toContain("captcha_shadow_value")
  expect(text).not.toContain("csrf_legacy_token")
  expect(text).not.toContain("LOGIN_SET_COOKIE_value_001")
  expect(text).not.toContain("PAGE_SET_COOKIE_value_002")
  expect(text).not.toContain(LOGIN_COOKIE_VALUE)
  expect(text).not.toContain(PAGE_COOKIE_VALUE)
}

function resetFake() {
  fake.state.loginState.clear()
  fake.state.loginStateSelects = 0
  fake.state.updates = []
  fake.db.select.mockClear()
  fake.db.insert.mockClear()
  fake.db.update.mockClear()
  logger.warn.mockClear()
  logger.error.mockClear()
  logger.info.mockClear()
  logger.debug.mockClear()
}

describe("[PW3B] UNIT3D login-form detection without the auth-form__form class", () => {
  beforeEach(() => {
    vi.resetModules()
    resetFake()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    globalThis.fetch = realFetch
  })

  it("[PW3B-parse] classless live Shadow form: fresh login GETs /login, POSTs every served field, then GETs the page", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    mod.prewarnDeps.now = () => T0
    const sleep = vi.fn(async () => {})
    mod.prewarnDeps.sleep = sleep

    const calls: CallLog = []
    const fetchMock = installFetch(calls)

    const html = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(html).toBe(PAGE_HTML)

    expect(calls.map((c) => c.kind)).toEqual(["login-get", "login-post", "page-get"])
    expect(fetchMock).toHaveBeenCalledTimes(3)

    const post = calls[1]
    const body = new URLSearchParams(post.body ?? "")
    expect(body.get("_token")).toBe("csrf_shadow_token")
    expect(body.get("_token")).not.toBe("other_form_token")
    expect(body.get("_captcha")).toBe("captcha_shadow_value")
    expect(body.get("_username")).toBe("")
    expect(body.get("i2erymkljyyhSARZ")).toBe("1798100000")
    expect(body.get("username")).toBe(USERNAME)
    expect(body.get("password")).toBe(PASSWORD)
    expect(body.get("remember")).toBe("on")
    expect(body.get("q")).toBeNull()

    expect(sleep).toHaveBeenCalledTimes(1)
    expect((sleep.mock.calls[0] as unknown[])[0] as number).toBeGreaterThanOrEqual(3000)
    expect(sleep.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[1])

    const postInit = fetchMock.mock.calls[1][1] as RequestInit
    expect(postInit.method).toBe("POST")
    expect(
      String(
        (postInit.headers as Record<string, string>)["Content-Type"] ??
          (postInit.headers as Record<string, string>)["content-type"]
      )
    ).toContain("application/x-www-form-urlencoded")

    assertNoSecretsInLogs()
  })

  it("[PW3B-loggedout] classless login form on a page GET with cached cookies triggers exactly one re-login; a logged-in user-torrents page does not", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    let now = T0
    mod.prewarnDeps.now = () => now
    mod.prewarnDeps.sleep = vi.fn(async () => {})

    const calls: CallLog = []
    let pageHits = 0
    let loggedOut = false
    const fetchMock = installFetch(calls, {
      page: () => {
        pageHits++
        if (loggedOut) return htmlResponse(SHADOW_LOGIN_HTML, 200, [])
        return htmlResponse(PAGE_HTML, 200, [PAGE_COOKIE])
      },
    })

    // prime the cache with a logged-in page
    await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(pageHits).toBe(1)
    expect(calls.map((c) => c.kind)).toEqual(["login-get", "login-post", "page-get"])

    // a logged-in user-torrents page is not treated as logged out: no re-login
    calls.length = 0
    const stillLoggedIn = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(stillLoggedIn).toBe(PAGE_HTML)
    expect(calls.map((c) => c.kind)).toEqual(["page-get"])
    expect(pageHits).toBe(2)

    // 25 h later the cap has expired and the page GET returns the classless login form
    now = T0 + 25 * 60 * 60 * 1000
    loggedOut = true
    calls.length = 0
    let reloginHits = 0
    fetchMock.handler.page = () => {
      pageHits++
      reloginHits++
      if (reloginHits === 1) return htmlResponse(SHADOW_LOGIN_HTML, 200, [])
      return htmlResponse(PAGE_HTML, 200, [PAGE_COOKIE])
    }
    const html = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(html).toBe(PAGE_HTML)
    expect(calls.map((c) => c.kind)).toEqual(["page-get", "login-get", "login-post", "page-get"])
    expect(calls.filter((c) => c.kind === "login-post")).toHaveLength(1)
    expect(calls.filter((c) => c.kind === "page-get")).toHaveLength(2)

    assertNoSecretsInLogs()
  })

  it("[PW3B-nopassword] a login form with a hidden _token but no password input rejects, 0 POSTs, no cap row", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    mod.prewarnDeps.now = () => T0
    mod.prewarnDeps.sleep = vi.fn(async () => {})

    const calls: CallLog = []
    const fetchMock = installFetch(calls, {
      loginHtml: () => NOPASSWORD_LOGIN_HTML,
    })

    await expect(mod.fetchPrewarnPage(7, BASE_URL, CREDS)).rejects.toThrow(
      "UNIT3D login form not found"
    )
    expect(calls.map((c) => c.kind)).toEqual(["login-get"])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fake.state.loginState.has(7)).toBe(false)

    assertNoSecretsInLogs()
  })

  it("[PW3B-legacy] regression: the upstream auth-form__form login form with a password input still logs in", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    mod.prewarnDeps.now = () => T0
    mod.prewarnDeps.sleep = vi.fn(async () => {})

    const calls: CallLog = []
    const fetchMock = installFetch(calls, {
      loginHtml: () => LEGACY_LOGIN_HTML,
    })

    const html = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(html).toBe(PAGE_HTML)
    expect(calls.map((c) => c.kind)).toEqual(["login-get", "login-post", "page-get"])
    expect(fetchMock).toHaveBeenCalledTimes(3)

    const body = new URLSearchParams(calls[1].body ?? "")
    expect(body.get("_token")).toBe("csrf_legacy_token")
    expect(body.get("_captcha")).toBe("captcha_legacy_value")
    expect(body.get("username")).toBe(USERNAME)
    expect(body.get("password")).toBe(PASSWORD)
    expect(body.get("remember")).toBe("on")
    expect(fake.state.loginState.get(7)?.getTime()).toBe(T0)

    assertNoSecretsInLogs()
  })
})
