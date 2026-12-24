// src/lib/prewarn/unit3d-session.ts
//
// Functions: readLastLoginAt, armLoginCap, resetPrewarnSessionCache, fetchPrewarnPage
// Constants: PREWARN_LOGIN_INTERVAL_MS, PREWARN_LOGIN_LIMIT_ERROR, prewarnDeps

import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { trackerLoginState } from "@/lib/db/schema"

export const PREWARN_LOGIN_INTERVAL_MS = 24 * 60 * 60 * 1000
export const PREWARN_LOGIN_LIMIT_ERROR = "UNIT3D prewarn login limit reached (1 per 24 h)"
export interface Unit3dLoginCredentials { username: string; password: string }
export const prewarnDeps = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now: () => Date.now() }

const FETCH_TIMEOUT_MS = 15_000
const MIN_SUBMIT_WAIT_MS = 3000
const sessionCache = new Map<number, string>()

export async function readLastLoginAt(trackerId: number): Promise<Date | null> {
  const rows = await db
    .select({ lastLoginAt: trackerLoginState.lastLoginAt })
    .from(trackerLoginState)
    .where(eq(trackerLoginState.trackerId, trackerId))
    .limit(1)
  return rows[0]?.lastLoginAt ?? null
}

export async function armLoginCap(trackerId: number, at: Date): Promise<void> {
  await db
    .insert(trackerLoginState)
    .values({ trackerId, lastLoginAt: at })
    .onConflictDoUpdate({ target: trackerLoginState.trackerId, set: { lastLoginAt: at } })
}

export function resetPrewarnSessionCache(): void {
  sessionCache.clear()
}

function mergeCookies(base: string, extra: string): string {
  const pairs: Array<[string, string]> = []
  const index = new Map<string, number>()
  for (const part of `${base}; ${extra}`.split(";")) {
    const pair = part.trim()
    if (!pair) continue
    const eq = pair.indexOf("=")
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const existing = index.get(name)
    if (existing !== undefined) {
      pairs[existing] = [name, pair]
    } else {
      index.set(name, pairs.length)
      pairs.push([name, pair])
    }
  }
  return pairs.map(([, pair]) => pair).join("; ")
}

function cookiePairsFromResponse(res: Response): string[] {
  const setCookie = res.headers.getSetCookie?.() ?? []
  return setCookie
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))
}

interface ParsedInput {
  name: string
  type: string
  value: string
}

function readAttr(attrs: string, attr: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i")
  const m = attrs.match(re)
  if (!m) return undefined
  return m[1] ?? m[2] ?? m[3]
}

function hasInput(body: string, name: string): boolean {
  for (const m of body.matchAll(/<input\b([^>]*)>/gi)) {
    if (readAttr(m[1] ?? "", "name") === name) return true
  }
  return false
}

function hasPasswordInput(body: string): boolean {
  for (const m of body.matchAll(/<input\b([^>]*)>/gi)) {
    if ((readAttr(m[1] ?? "", "type") ?? "").toLowerCase() === "password") return true
  }
  return false
}

export function findLoginForm(html: string): string | null {
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const _openTag = m[1] ?? ""
    const body = m[2] ?? ""
    if (hasInput(body, "_token") && hasPasswordInput(body)) return body
  }
  return null
}

function parseLoginFormInputs(html: string): ParsedInput[] {
  const formHtml = findLoginForm(html)
  if (formHtml === null) return []

  const inputs: ParsedInput[] = []
  const inputRe = /<input\b([^>]*)>/gi
  for (const m of formHtml.matchAll(inputRe)) {
    const attrs = m[1] ?? ""
    const name = readAttr(attrs, "name")
    if (!name) continue
    const type = (readAttr(attrs, "type") ?? "text").toLowerCase()
    const value = readAttr(attrs, "value") ?? ""
    inputs.push({ name, type, value })
  }
  return inputs
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
}

function buildLoginBody(inputs: ParsedInput[], creds: Unit3dLoginCredentials): URLSearchParams {
  const params = new URLSearchParams()
  for (const input of inputs) {
    if (input.type === "hidden") {
      params.append(input.name, decodeBasicEntities(input.value))
      continue
    }
    if (input.type === "text" && input.name !== "username" && input.name !== "password") {
      params.append(input.name, decodeBasicEntities(input.value))
    }
  }
  params.set("username", creds.username)
  params.set("password", creds.password)
  params.set("remember", "on")
  return params
}

async function postLogin(
  origin: string,
  form: URLSearchParams,
  cookieHeader: string
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    Referer: `${origin}/login`,
    Origin: origin,
  }
  if (cookieHeader) headers.Cookie = cookieHeader
  return fetch(`${origin}/login`, {
    method: "POST",
    headers,
    body: form.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
}

async function freshSession(
  trackerId: number,
  origin: string,
  creds: Unit3dLoginCredentials
): Promise<string> {
  const last = await readLastLoginAt(trackerId)
  if (last && prewarnDeps.now() - last.getTime() < PREWARN_LOGIN_INTERVAL_MS) {
    throw new Error(PREWARN_LOGIN_LIMIT_ERROR)
  }

  const getRes = await fetch(`${origin}/login`, {
    method: "GET",
    headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const getCookies = cookiePairsFromResponse(getRes)
  const loginHtml = typeof getRes.text === "function" ? await getRes.text() : ""
  const inputs = parseLoginFormInputs(loginHtml)
  const hasToken = inputs.some((i) => i.type === "hidden" && i.name === "_token")
  if (!hasToken) {
    throw new Error("UNIT3D login form not found")
  }
  const form = buildLoginBody(inputs, creds)

  await prewarnDeps.sleep(MIN_SUBMIT_WAIT_MS)

  await armLoginCap(trackerId, new Date(prewarnDeps.now()))
  const loginRes = await postLogin(origin, form, getCookies.join("; "))

  const location = loginRes.headers.get("location") ?? ""
  const postCookies = cookiePairsFromResponse(loginRes)
  const okStatus = loginRes.status === 302 || loginRes.status === 303
  const redirectedToLogin = /\/login\/?$/i.test(location.split("?")[0] ?? "")
  if (!okStatus || redirectedToLogin || postCookies.length === 0) {
    throw new Error("UNIT3D login failed")
  }

  const merged = mergeCookies(getCookies.join("; "), postCookies.join("; "))
  sessionCache.set(trackerId, merged)
  return merged
}

function isLoggedOutResponse(status: number, html: string): boolean {
  if (status === 301 || status === 302 || status === 303) return true
  return findLoginForm(html) !== null
}

async function fetchPageWithCookies(url: string, cookies: string): Promise<Response> {
  return fetch(url, {
    method: "GET",
    headers: {
      Cookie: cookies,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
}

export async function fetchPrewarnPage(
  trackerId: number,
  baseUrl: string,
  creds: Unit3dLoginCredentials
): Promise<string> {
  const origin = new URL(baseUrl).origin
  const pageUrl = `${origin}/users/${encodeURIComponent(creds.username)}/torrents?prewarn=include`

  const cached = sessionCache.get(trackerId)
  const fromCache = cached !== undefined
  let cookies = cached
  if (!cookies) {
    cookies = await freshSession(trackerId, origin, creds)
  }

  let res = await fetchPageWithCookies(pageUrl, cookies)
  let html = typeof res.text === "function" ? await res.text() : ""

  if (isLoggedOutResponse(res.status, html)) {
    if (!fromCache) {
      throw new Error("UNIT3D session did not stick")
    }
    sessionCache.delete(trackerId)
    cookies = await freshSession(trackerId, origin, creds)
    res = await fetchPageWithCookies(pageUrl, cookies)
    html = typeof res.text === "function" ? await res.text() : ""
    if (isLoggedOutResponse(res.status, html)) {
      throw new Error("UNIT3D session did not stick")
    }
  }

  if (!res.ok) {
    throw new Error(`UNIT3D prewarn page HTTP ${res.status}`)
  }
  return html
}
