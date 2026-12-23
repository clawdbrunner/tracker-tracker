// src/lib/adapters/rutracker.test.ts

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ALL_TRACKERS } from "@/data/trackers"
import {
  DEFAULT_API_PATHS,
  getAdapter,
  VALID_PLATFORM_TYPES,
} from "@/lib/adapters"
import { proxyFetch } from "@/lib/tunnel"
import {
  decodeRutrackerBody,
  encodeCp1251Form,
  isCaptchaPage,
  isLoggedOutPage,
  parseRutrackerCredentials,
  parseRutrackerProfile,
  parseRutrackerSize,
  RUTRACKER_CAPTCHA_ERROR,
  RutrackerAdapter,
  resetRutrackerSessionCache,
} from "./rutracker"

vi.mock("@/lib/tunnel", () => ({ proxyFetch: vi.fn() }))

beforeEach(() => {
  resetRutrackerSessionCache()
  vi.spyOn(global, "fetch").mockImplementation(() => Promise.reject(new Error("unstubbed fetch")))
})
afterEach(() => {
  vi.restoreAllMocks()
})

function cp1251(s: string): Uint8Array {
  const out: number[] = []
  for (const char of s) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x80) out.push(code)
    else if (code >= 0x0410 && code <= 0x044f) out.push(code - 0x350)
    else if (code === 0x0401) out.push(0xa8)
    else if (code === 0x0451) out.push(0xb8)
    else if (code === 0x00a0) out.push(0xa0)
    else throw new Error(`cp1251 test helper: unmapped char U+${code.toString(16)}`)
  }
  return Uint8Array.from(out)
}

const PROFILE_HTML = `<html><head><meta charset="windows-1251"><title>Профиль пользователя testuser :: RuTracker.org</title></head><body>
<div id="logged-in-username"><a href="profile.php?mode=viewprofile&u=1234567">testuser</a> <a href="login.php?logout=1">Выход</a></div>
<table class="user_details"><tr><th>Звание:</th><td><b>Пользователь</b></td></tr>
<tr><th>Рейтинг:</th><td id="u_ratio"><b class="gen">2.50</b></td></tr></table>
<table class="ratio"><tr><th></th><th>Скачано</th><th>Отдано</th></tr>
<tr><td>Всего</td><td id="u_down_total">10.00&nbsp;GB</td><td id="u_up_total">25.00&nbsp;GB</td></tr></table>
<div>Раздаёт: 10</div><div>Качает: 0</div></body></html>`

const LOGIN_PAGE = `<html><head><meta charset="windows-1251"><title>Вход :: RuTracker.org</title></head><body>
<form action="login.php" method="post"><input type="text" name="login_username"><input type="password" name="login_password"></form>
</body></html>`

const CAPTCHA_PAGE = `<html><head><meta charset="windows-1251"><title>Вход :: RuTracker.org</title></head><body>
<form action="login.php" method="post"><input type="text" name="login_username">
<input type="hidden" name="cap_sid" value="x"><p>Введите код подтверждения</p></form></body></html>`

function fetchMock() {
  vi.mocked(global.fetch).mockReset()
  return vi.mocked(global.fetch)
}

const BASE = "https://rutracker.org"
const PROFILE_URL = "https://rutracker.org/forum/profile.php?mode=viewprofile&u=1234567"
const LOGIN_URL = "https://rutracker.org/forum/login.php"

function creds(password = "s3cr&t pw", uid?: number | string): string {
  const obj: Record<string, unknown> = { username: "testuser", password }
  if (uid !== undefined) obj.uid = uid
  return JSON.stringify(obj)
}

function cp1251Response(body: string, status = 200): Response {
  return new Response(cp1251(body).slice(), {
    status,
    headers: { "content-type": "text/html; charset=windows-1251" },
  })
}

function utf8Response(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  })
}

function loginSuccessResponse(): Response {
  const headers = new Headers()
  headers.append("set-cookie", "bb_session=0-1234567-AbCdEfGh; path=/; HttpOnly")
  headers.append("set-cookie", "bb_ssl=1; path=/")
  return new Response(null, { status: 302, headers })
}

describe("parseRutrackerCredentials", () => {
  it("parses username/password and optional uid", () => {
    const c = parseRutrackerCredentials(JSON.stringify({ username: "u", password: "p", uid: 42 }))
    expect(c).toEqual({ username: "u", password: "p", uid: "42" })
  })

  it("accepts uid as numeric string and falls back to remoteUserId", () => {
    expect(
      parseRutrackerCredentials(JSON.stringify({ username: "u", password: "p", uid: "99" })).uid
    ).toBe("99")
    expect(
      parseRutrackerCredentials(JSON.stringify({ username: "u", password: "p" }), 777).uid
    ).toBe("777")
  })

  it("never leaks the password or raw token in errors", () => {
    const bad = [
      "not-json-secret-pw",
      JSON.stringify({ username: "u" }),
      JSON.stringify({ username: "", password: "s3cr&t pw" }),
      JSON.stringify({ username: "u", password: "   " }),
    ]
    for (const token of bad) {
      let message = ""
      try {
        parseRutrackerCredentials(token)
      } catch (err) {
        message = err instanceof Error ? err.message : String(err)
      }
      expect(message).toBeTruthy()
      expect(message).not.toContain("s3cr&t pw")
      expect(message).not.toContain(token)
    }
  })
})

describe("[RT-parse] parseRutrackerSize and decoding", () => {
  it("parses binary units and Russian units", () => {
    expect(parseRutrackerSize("1.5 KB")).toBe(1536n)
    expect(parseRutrackerSize("2 MB")).toBe(2n * 1024n ** 2n)
    expect(parseRutrackerSize("3.00 GB")).toBe(3n * 1024n ** 3n)
    expect(parseRutrackerSize("1 TB")).toBe(1024n ** 4n)
    expect(parseRutrackerSize("512 Б")).toBe(512n)
    expect(parseRutrackerSize("2 ГБ")).toBe(2n * 1024n ** 3n)
    expect(parseRutrackerSize("10.00\u00a0GB")).toBe(10n * 1024n ** 3n)
  })

  it("throws on an unknown unit", () => {
    expect(() => parseRutrackerSize("5 ZZ")).toThrow()
    expect(() => parseRutrackerSize("nonsense")).toThrow()
  })

  it("decodes hardcoded cp1251 bytes as Russian text", () => {
    expect(decodeRutrackerBody(Uint8Array.from([0xce, 0xf2, 0xe4, 0xe0, 0xed, 0xee]))).toBe(
      "Отдано"
    )
  })

  it("detects captcha and logged-out pages", () => {
    expect(isCaptchaPage(CAPTCHA_PAGE)).toBe(true)
    expect(isCaptchaPage(PROFILE_HTML)).toBe(false)
    expect(isLoggedOutPage(LOGIN_PAGE)).toBe(true)
    expect(isLoggedOutPage(PROFILE_HTML)).toBe(false)
  })
})

describe("[RT-parse] parseRutrackerProfile", () => {
  it("parses the fixture profile page", () => {
    const stats = parseRutrackerProfile(PROFILE_HTML, "testuser", "1234567")
    expect(stats.uploadedBytes).toBe(25n * 1024n ** 3n)
    expect(stats.downloadedBytes).toBe(10n * 1024n ** 3n)
    expect(stats.ratio).toBe(2.5)
    expect(stats.seedingCount).toBe(10)
    expect(stats.leechingCount).toBe(0)
    expect(stats.group).toBe("Пользователь")
    expect(stats.remoteUserId).toBe(1234567)
    expect(stats.bufferBytes).toBe(15n * 1024n ** 3n)
    expect(stats.seedbonus).toBeNull()
  })

  it("computes the ratio when it is missing", () => {
    const noRatio = PROFILE_HTML.replace(/<tr><th>Рейтинг:<\/th><td id="u_ratio">[\s\S]*?<\/tr>/, "")
    const stats = parseRutrackerProfile(noRatio, "testuser", "1234567")
    expect(stats.ratio).toBe(2.5)
  })

  it("throws instead of returning zeros when stats are missing", () => {
    const noStats = `<html><body><div id="logged-in-username"><a href="login.php?logout=1">Выход</a></div></body></html>`
    expect(() => parseRutrackerProfile(noStats, "testuser", "1234567")).toThrow(
      "Could not find RuTracker profile stats"
    )
  })
})

describe("[RT-login] login flow and session reuse", () => {
  const adapter = new RutrackerAdapter()

  it("logs in with cp1251 form body and reuses the session on the next poll", async () => {
    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))

    const stats = await adapter.fetchStats(BASE, creds(), "")
    expect(stats.uploadedBytes).toBe(25n * 1024n ** 3n)
    expect(stats.remoteUserId).toBe(1234567)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    const [loginUrl, loginInit] = fetchSpy.mock.calls[0]
    expect(loginUrl).toBe(LOGIN_URL)
    expect(loginInit?.method).toBe("POST")
    expect(loginInit?.redirect).toBe("manual")
    expect(loginInit?.body).toBe(
      "login_username=testuser&login_password=s3cr%26t+pw&login=%E2%F5%EE%E4"
    )

    const [profileUrl, profileInit] = fetchSpy.mock.calls[1]
    expect(profileUrl).toBe(PROFILE_URL)
    const profileHeaders = profileInit?.headers as Record<string, string>
    expect(profileHeaders.Cookie).toContain("bb_session=0-1234567-AbCdEfGh")

    fetchSpy.mockReset()
    fetchSpy.mockResolvedValueOnce(cp1251Response(PROFILE_HTML))
    const stats2 = await adapter.fetchStats(BASE, creds(), "")
    expect(stats2.ratio).toBe(2.5)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][1]?.method).toBeUndefined()
    expect(fetchSpy.mock.calls[0][0]).toBe(PROFILE_URL)
  })

  it("rejects wrong credentials without leaking the password", async () => {
    fetchMock()
      .mockResolvedValueOnce(cp1251Response(LOGIN_PAGE))
    let message = ""
    try {
      await adapter.fetchStats(BASE, creds(), "")
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain("Invalid RuTracker credentials")
    expect(message).not.toContain("s3cr&t pw")
    expect(message).not.toContain("s3cr%26t+pw")
  })

  it("encodes cp1251 form values", () => {
    expect(encodeCp1251Form("вход")).toBe("%E2%F5%EE%E4")
    expect(encodeCp1251Form("a b")).toBe("a+b")
    expect(encodeCp1251Form("Ёё")).toBe("%A8%B8")
    expect(encodeCp1251Form("A-Z_0.9*")).toBe("A-Z_0.9*")
    expect(encodeCp1251Form("a&b")).toBe("a%26b")
  })

  it("throws on characters that cannot be sent in windows-1251", () => {
    expect(() => encodeCp1251Form("abc€")).toThrow("cannot be sent in windows-1251")
  })

  it("rejects credentials containing an unmapped character without echoing the value", async () => {
    const token = JSON.stringify({ username: "testuser", password: "pw€secret" })
    const promise = adapter.fetchStats(BASE, token, "")
    await expect(promise).rejects.toThrow(/cannot be sent in windows-1251/)
    await expect(promise).rejects.not.toThrow("pw€secret")
  })

  it("takes uid from bb_session when omitted from credentials", async () => {
    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))

    const stats = await adapter.fetchStats(BASE, creds(), "")
    expect(fetchSpy.mock.calls[1][0]).toBe(PROFILE_URL)
    expect(stats.remoteUserId).toBe(1234567)
  })
})

describe("[RT-login] profile page served as UTF-8", () => {
  it("parses the same when content-type says utf-8", async () => {
    const adapter = new RutrackerAdapter()
    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(utf8Response(PROFILE_HTML))

    const stats = await adapter.fetchStats(BASE, creds(), "")
    expect(stats.uploadedBytes).toBe(25n * 1024n ** 3n)
    expect(stats.downloadedBytes).toBe(10n * 1024n ** 3n)
    expect(stats.group).toBe("Пользователь")
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})

describe("[RT-expire] expired session handling", () => {
  const adapter = new RutrackerAdapter()

  it("re-logs in exactly once when the cached session is expired", async () => {
    fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))
    await adapter.fetchStats(BASE, creds(), "")

    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(cp1251Response(LOGIN_PAGE))
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))

    const stats = await adapter.fetchStats(BASE, creds(), "")
    expect(stats.ratio).toBe(2.5)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[1][0]).toBe(LOGIN_URL)
    expect(fetchSpy.mock.calls[1][1]?.method).toBe("POST")
    expect(fetchSpy.mock.calls[2][0]).toBe(PROFILE_URL)
  })

  it("rejects when the session is still logged out after re-login", async () => {
    fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))
    await adapter.fetchStats(BASE, creds(), "")

    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(cp1251Response(LOGIN_PAGE))
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(LOGIN_PAGE))

    await expect(adapter.fetchStats(BASE, creds(), "")).rejects.toThrow("Session expired")
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls.filter((c) => c[1]?.method === "POST")).toHaveLength(1)
  })

  it("treats a 302 profile response as expired", async () => {
    fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))
    await adapter.fetchStats(BASE, creds(), "")

    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))

    const stats = await adapter.fetchStats(BASE, creds(), "")
    expect(stats.uploadedBytes).toBe(25n * 1024n ** 3n)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })
})

describe("[RT-captcha] captcha handling", () => {
  const adapter = new RutrackerAdapter()

  it("rejects with the captcha error on first login and never retries", async () => {
    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(cp1251Response(CAPTCHA_PAGE))
    let message = ""
    try {
      await adapter.fetchStats(BASE, creds(), "")
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toBe(RUTRACKER_CAPTCHA_ERROR)
    expect(message).not.toContain("s3cr&t pw")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("rejects with the captcha error when the re-login hits captcha", async () => {
    fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
      .mockResolvedValueOnce(cp1251Response(PROFILE_HTML))
    await adapter.fetchStats(BASE, creds(), "")

    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(cp1251Response(LOGIN_PAGE))
      .mockResolvedValueOnce(cp1251Response(CAPTCHA_PAGE))

    await expect(adapter.fetchStats(BASE, creds(), "")).rejects.toThrow(RUTRACKER_CAPTCHA_ERROR)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})

describe("[RT-parse] proxy path", () => {
  it("uses proxyFetch for the profile and fetch for login", async () => {
    const adapter = new RutrackerAdapter()
    const fetchSpy = fetchMock()
      .mockResolvedValueOnce(loginSuccessResponse())
    const proxyMock = vi.mocked(proxyFetch)
    proxyMock.mockReset()
    proxyMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({}),
      buffer: async () => Buffer.from(cp1251(PROFILE_HTML)),
    })

    const stats = await adapter.fetchStats(BASE, creds(), "", {
      proxyAgent: {} as never,
    })
    expect(stats.uploadedBytes).toBe(25n * 1024n ** 3n)
    expect(stats.ratio).toBe(2.5)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe(LOGIN_URL)
    expect(proxyMock).toHaveBeenCalledTimes(1)
    expect(proxyMock.mock.calls[0][0]).toBe(PROFILE_URL)
  })
})

describe("[RT-reg] registration", () => {
  it("wires the adapter, platform type, default path and registry entry", () => {
    expect(getAdapter("rutracker")).toBeInstanceOf(RutrackerAdapter)
    expect(VALID_PLATFORM_TYPES).toContain("rutracker")
    expect(DEFAULT_API_PATHS.rutracker).toBe("/forum/profile.php")
    const entry = ALL_TRACKERS.find((t) => t.slug === "rutracker")
    expect(entry).toBeDefined()
    expect(entry?.platform).toBe("rutracker")
    expect(entry?.apiPath).toBe("/forum/profile.php")
    expect(entry?.url).toBe("https://rutracker.org")
    expect(entry?.draft).toBe(false)
  })
})
