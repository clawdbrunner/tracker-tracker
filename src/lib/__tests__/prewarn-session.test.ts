// src/lib/__tests__/prewarn-session.test.ts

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

const LOGIN_HTML = `<!DOCTYPE html>
<html>
<body>
<form class="auth-form__form" method="POST" action="${BASE_URL}/login">
  <input type="hidden" name="_token" value="csrf_fixture_token">
  <input type="hidden" name="_captcha" value="captcha_fixture_value">
  <div style="display:none"><input id="_username" type="text" name="_username" value="" /></div>
  <input type="hidden" name="aB3dE5fG7hJ9kL1m" value="1798000000" />
  <input type="text" name="username" value="">
  <input type="password" name="password" value="">
  <input type="checkbox" name="remember" value="on">
  <button type="submit">Sign in</button>
</form>
</body>
</html>`

const LOGIN_COOKIE = "shadow_session=LOGIN_SET_COOKIE_value_001; path=/"
const LOGIN_COOKIE_VALUE = "shadow_session=LOGIN_SET_COOKIE_value_001"
const PAGE_COOKIE = "shadow_session=PAGE_SET_COOKIE_value_002; path=/"
const PAGE_COOKIE_VALUE = "shadow_session=PAGE_SET_COOKIE_value_002"

const PAGE_HTML = `<html><body><h1>My Torrents</h1><a href="/logout">Logout</a>
<table><tr x-data="userHistory" data-history-id="6115"><td><a class="user-torrents__name" href="${BASE_URL}/torrents/6115">South.Park.S01.1080p &amp; Extras</a></td></tr></table>
</body></html>`

const LOGGED_OUT_HTML = `<html><body><form class="auth-form__form" method="POST" action="${BASE_URL}/login"><input type="hidden" name="_token" value="csrf_logged_out_token"><input type="password" name="password"></form></body></html>`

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
    post?: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
    page?: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
  } = {}
) {
  const handler = {
    post: overrides.post,
    page: overrides.page,
  }
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? "GET").toUpperCase()
    if (method === "GET" && url === `${BASE_URL}/login`) {
      log.push({ kind: "login-get", url, method })
      return htmlResponse(LOGIN_HTML, 200, [LOGIN_COOKIE])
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
  expect(text).not.toContain("csrf_fixture_token")
  expect(text).not.toContain("csrf_logged_out_token")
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

describe("[PW-session] UNIT3D session login", () => {
  beforeEach(() => {
    vi.resetModules()
    resetFake()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    globalThis.fetch = realFetch
  })

  it("[PW-session] fresh login GETs the form, sleeps >= 3000 ms, POSTs every served field, then GETs the page", async () => {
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
    expect(body.get("_token")).toBe("csrf_fixture_token")
    expect(body.get("_captcha")).toBe("captcha_fixture_value")
    expect(body.get("_username")).toBe("")
    expect(body.get("aB3dE5fG7hJ9kL1m")).toBe("1798000000")
    expect(body.get("username")).toBe(USERNAME)
    expect(body.get("password")).toBe(PASSWORD)
    expect(body.get("remember")).toBe("on")

    expect(sleep).toHaveBeenCalledTimes(1)
    expect((sleep.mock.calls[0] as unknown[])[0] as number).toBeGreaterThanOrEqual(3000)
    expect(sleep.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[1])

    const postInit = fetchMock.mock.calls[1][1] as RequestInit
    expect(postInit.method).toBe("POST")
    expect(String((postInit.headers as Record<string, string>)["Content-Type"] ?? (postInit.headers as Record<string, string>)["content-type"])).toContain("application/x-www-form-urlencoded")

    assertNoSecretsInLogs()
  })

  it("[PW-session] POST carries the GET cookies; cached cookies: a second call makes only one page GET", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    mod.prewarnDeps.now = () => T0
    mod.prewarnDeps.sleep = vi.fn(async () => {})

    const calls: CallLog = []
    const fetchMock = installFetch(calls)

    const first = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(first).toBe(PAGE_HTML)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const postHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<
      string,
      string
    >
    expect(String(postHeaders.Cookie ?? postHeaders.cookie)).toContain(LOGIN_COOKIE_VALUE)

    calls.length = 0
    const second = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(second).toBe(PAGE_HTML)
    expect(calls.map((c) => c.kind)).toEqual(["page-get"])
    expect(fetchMock).toHaveBeenCalledTimes(4)
    const pageHeaders = (fetchMock.mock.calls[3][1] as RequestInit).headers as Record<
      string,
      string
    >
    expect(String(pageHeaders.Cookie ?? pageHeaders.cookie)).toContain("shadow_session=")

    assertNoSecretsInLogs()
  })

  it("[PW-session] logged-out page with cached cookies triggers exactly one re-login then the page", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    let now = T0
    mod.prewarnDeps.now = () => now
    mod.prewarnDeps.sleep = vi.fn(async () => {})

    const calls: CallLog = []
    let pageHits = 0
    const fetchMock = installFetch(calls, {
      page: () => {
        pageHits++
        if (pageHits === 1) return htmlResponse(PAGE_HTML, 200, [PAGE_COOKIE])
        if (pageHits === 2) return htmlResponse(LOGGED_OUT_HTML, 200, [])
        return htmlResponse(PAGE_HTML, 200, [PAGE_COOKIE])
      },
    })

    // prime the cache
    await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(pageHits).toBe(1)

    // the re-login happens 25 h later: the 24 h cap has expired
    now = T0 + 25 * 60 * 60 * 1000
    calls.length = 0
    const html = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(html).toBe(PAGE_HTML)
    expect(calls.map((c) => c.kind)).toEqual(["page-get", "login-get", "login-post", "page-get"])
    expect(pageHits).toBe(3)
    expect(fetchMock).toHaveBeenCalledTimes(7)

    assertNoSecretsInLogs()
  })
})

describe("[PW-cap] persisted 1/24 h login cap", () => {
  beforeEach(() => {
    vi.resetModules()
    resetFake()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    globalThis.fetch = realFetch
  })

  it("[PW-cap] arms the cap in the DB before the login POST", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    mod.prewarnDeps.now = () => T0
    mod.prewarnDeps.sleep = vi.fn(async () => {})

    const order: string[] = []
    const origImpl = fake.db.insert.getMockImplementation()
    if (!origImpl) throw new Error("fake db.insert has no implementation")
    fake.db.insert.mockImplementation(((table: unknown) => {
      const built = origImpl(table) as { values: (vals: Record<string, unknown>) => unknown }
      const values = built.values
      return {
        values: (vals: Record<string, unknown>) => {
          const inner = values(vals) as {
            onConflictDoUpdate: (arg?: unknown) => Promise<void>
          }
          return {
            ...inner,
            onConflictDoUpdate: async (arg?: unknown) => {
              if (table === fake.trackerLoginState) order.push("arm")
              return await inner.onConflictDoUpdate(arg)
            },
          }
        },
      }
    }) as unknown as typeof fake.db.insert)
    const calls: CallLog = []
    const fetchMock = installFetch(calls)
    fetchMock.handler.post = () => {
      order.push("post")
      return redirectResponse(302, `${BASE_URL}/`, [LOGIN_COOKIE])
    }

    const html = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(html).toBe(PAGE_HTML)
    expect(order).toEqual(["arm", "post"])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fake.state.loginState.get(7)?.getTime()).toBe(T0)
    expect(fake.db.insert).toHaveBeenCalled()
    fake.db.insert.mockImplementation(origImpl)
  })

  it("[PW-cap] a rejected POST still counts: cap row exists, second call is blocked with 0 fetches, 25 h later allowed", async () => {
    const mod = await import("@/lib/prewarn/unit3d-session")
    mod.resetPrewarnSessionCache()
    let now = T0
    mod.prewarnDeps.now = () => now
    mod.prewarnDeps.sleep = vi.fn(async () => {})

    const calls: CallLog = []
    let failPost = true
    const fetchMock = installFetch(calls, {
      post: () => {
        if (failPost) throw new Error("socket hang up")
        return redirectResponse(302, `${BASE_URL}/`, [LOGIN_COOKIE])
      },
    })

    await expect(mod.fetchPrewarnPage(7, BASE_URL, CREDS)).rejects.toThrow()
    expect(fake.state.loginState.get(7)?.getTime()).toBe(T0)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const afterFail = fetchMock.mock.calls.length
    await expect(mod.fetchPrewarnPage(7, BASE_URL, CREDS)).rejects.toThrow(
      mod.PREWARN_LOGIN_LIMIT_ERROR
    )
    expect(fetchMock.mock.calls.length).toBe(afterFail)

    now = T0 + 25 * 60 * 60 * 1000
    failPost = false
    calls.length = 0
    const html = await mod.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(html).toBe(PAGE_HTML)
    expect(calls.map((c) => c.kind)).toEqual(["login-get", "login-post", "page-get"])
    expect(fake.state.loginState.has(7)).toBe(true)

    assertNoSecretsInLogs()
  })

  it("[PW-restart] cap survives a simulated container restart (in-memory cache gone, DB keeps last_login_at)", async () => {
    vi.resetModules()
    const mod1 = await import("@/lib/prewarn/unit3d-session")
    mod1.resetPrewarnSessionCache()
    mod1.prewarnDeps.now = () => T0
    mod1.prewarnDeps.sleep = vi.fn(async () => {})

    const calls1: CallLog = []
    const fetchMock1 = installFetch(calls1)
    const html = await mod1.fetchPrewarnPage(7, BASE_URL, CREDS)
    expect(html).toBe(PAGE_HTML)
    expect(fake.state.loginState.get(7)?.getTime()).toBe(T0)
    expect(fetchMock1).toHaveBeenCalledTimes(3)

    vi.resetModules()
    const selectsBefore = fake.state.loginStateSelects
    const calls2: CallLog = []
    const fetchMock2 = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? "GET").toUpperCase()
      calls2.push({ kind: "fetch", url, method })
      if (method === "GET" && url === `${BASE_URL}/login`) {
        return htmlResponse(LOGIN_HTML, 200, [LOGIN_COOKIE])
      }
      if (method === "POST" && url === `${BASE_URL}/login`) {
        return redirectResponse(302, `${BASE_URL}/`, [LOGIN_COOKIE])
      }
      if (method === "GET" && url === PAGE_URL) {
        return htmlResponse(PAGE_HTML, 200, [PAGE_COOKIE])
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock2)

    const mod2 = await import("@/lib/prewarn/unit3d-session")
    mod2.prewarnDeps.now = () => T0 + 60 * 60 * 1000
    mod2.prewarnDeps.sleep = vi.fn(async () => {})

    await expect(mod2.fetchPrewarnPage(7, BASE_URL, CREDS)).rejects.toThrow(
      mod2.PREWARN_LOGIN_LIMIT_ERROR
    )
    expect(calls2.filter((c) => c.method === "POST")).toHaveLength(0)
    expect(fetchMock2).not.toHaveBeenCalled()
    expect(fake.state.loginStateSelects).toBeGreaterThan(selectsBefore)
    expect(fake.state.loginState.get(7)?.getTime()).toBe(T0)
  })
})
