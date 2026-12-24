// src/lib/adapters/xbtit.ts
//
// Functions: parseXbtitCredentials, parseXbtitSize, isCloudflareChallenge, buildLoginRequest,
//            assertLoginHeaders, sendLogin, resetXbtitCookieCache, isLoggedOutPage,
//            parseXbtitPage, fetchPage, login, getFlareSolverrUrl, mergeCookies, isCfError,
//            solveClearance, XbtitAdapter

import { parse as parseHtml } from "node-html-parser"
import { computeBufferBytes } from "@/lib/data-transforms"
import { classifyFetchError, sanitizeNetworkError } from "@/lib/error-utils"
import { ADAPTER_FETCH_TIMEOUT_MS } from "@/lib/limits"
import { parseBytes } from "@/lib/parser"
import type { DebugApiCall, FetchOptions, TrackerAdapter, TrackerStats } from "./types"

// ---------------------------------------------------------------------------
// Credential handling
// ---------------------------------------------------------------------------

export interface XbtitCredentials {
  username: string
  password: string
  uid: string
}

export function parseXbtitCredentials(apiToken: string, remoteUserId?: number): XbtitCredentials {
  let parsed: unknown
  try {
    parsed = JSON.parse(apiToken)
  } catch {
    throw new Error("xbtit credentials must be a JSON object with username, password and uid")
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).username !== "string" ||
    typeof (parsed as Record<string, unknown>).password !== "string"
  ) {
    throw new Error("xbtit credentials must contain username (string) and password (string)")
  }

  const { username, password } = parsed as Record<string, string>
  if (!username.trim()) throw new Error("xbtit credentials: username cannot be empty")
  if (!password.trim()) throw new Error("xbtit credentials: password cannot be empty")

  const rawUid = (parsed as Record<string, unknown>).uid
  let uid: string | undefined
  if (typeof rawUid === "number" && Number.isFinite(rawUid)) {
    uid = String(rawUid)
  } else if (typeof rawUid === "string") {
    uid = rawUid.trim()
  } else if (rawUid === undefined || rawUid === null || rawUid === "") {
    uid = remoteUserId !== undefined && remoteUserId !== null ? String(remoteUserId) : undefined
  }

  if (!uid || !/^\d+$/.test(uid)) {
    throw new Error("xbtit credentials: uid (numeric user id) is required")
  }

  return { username: username.trim(), password, uid }
}

// ---------------------------------------------------------------------------
// Size parsing — xbtit prints binary sizes with KB/MB/GB/TB labels
// ---------------------------------------------------------------------------

const XBTIT_BINARY_UNITS: Record<string, string> = {
  B: "B",
  KB: "KiB",
  MB: "MiB",
  GB: "GiB",
  TB: "TiB",
  PB: "PiB",
}

export function parseXbtitSize(text: string): bigint {
  const cleaned = text.replace(/,/g, "").trim()
  const match = cleaned.match(/^([\d.]+)\s*([KMGTP]?B)$/i)
  if (!match) {
    throw new Error(`Invalid xbtit size: ${text}`)
  }
  const value = match[1]
  const unit = match[2].toUpperCase()
  const mapped = XBTIT_BINARY_UNITS[unit]
  if (!mapped) {
    throw new Error(`Invalid xbtit size: ${text}`)
  }
  return parseBytes(`${value} ${mapped}`)
}

// ---------------------------------------------------------------------------
// Cloudflare challenge detection
// ---------------------------------------------------------------------------

export const XBTIT_CF_ERROR = "cloudflare challenge"

export function isCloudflareChallenge(
  _status: number,
  headers: Headers | undefined,
  body: string
): boolean {
  if (headers?.get?.("cf-mitigated")?.toLowerCase() === "challenge") return true
  if (body.includes("<title>Just a moment...</title>")) return true
  if (body.includes("cf_chl_opt")) return true
  if (body.includes("challenges.cloudflare.com")) return true
  if (body.includes("Attention Required! | Cloudflare")) return true
  return false
}

// ---------------------------------------------------------------------------
// Login flow
// ---------------------------------------------------------------------------

export interface LoginRequest {
  url: string
  headers: Record<string, string>
  body: string
}

export function buildLoginRequest(
  baseUrl: string,
  username: string,
  password: string
): LoginRequest {
  const origin = new URL(baseUrl).origin
  return {
    url: `${origin}/index.php?page=login`,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      Referer: `${origin}/index.php?page=login`,
      Origin: origin,
    },
    body: new URLSearchParams({ uid: username, pwd: password }).toString(),
  }
}

export function assertLoginHeaders(headers: Record<string, string>, baseUrl: string): void {
  const origin = new URL(baseUrl).origin
  const referer = headers.Referer
  if (
    headers.Origin !== origin ||
    typeof referer !== "string" ||
    !referer.startsWith(`${origin}/`)
  ) {
    throw new Error("xbtit login blocked: Referer and Origin headers are required")
  }
}

export async function sendLogin(baseUrl: string, req: LoginRequest): Promise<Response> {
  assertLoginHeaders(req.headers, baseUrl)
  try {
    return await fetch(req.url, {
      method: "POST",
      headers: req.headers,
      body: req.body,
      redirect: "manual",
      signal: AbortSignal.timeout(ADAPTER_FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    throw classifyFetchError(err, new URL(baseUrl).hostname)
  }
}

export function getFlareSolverrUrl(): string | undefined {
  return process.env.FLARESOLVERR_URL?.trim() || undefined
}

const XBTIT_LOGIN_INTERVAL_MS = 24 * 60 * 60 * 1000

export const XBTIT_LOGIN_LIMIT_ERROR = "HD-Space login limit reached (1 per 24 h)"

interface XbtitSession {
  cookies: string
  userAgent?: string
}

const sessionCache = new Map<string, XbtitSession>()
const lastLoginAt = new Map<string, number>()

export function resetXbtitCookieCache(): void {
  sessionCache.clear()
  lastLoginAt.clear()
}

function isCfError(err: unknown): boolean {
  return err instanceof Error && err.message === XBTIT_CF_ERROR
}

export function mergeCookies(base: string, extra: string): string {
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

async function solveClearance(solverUrl: string, origin: string): Promise<XbtitSession> {
  let response: Response
  try {
    response = await fetch(`${solverUrl.replace(/\/+$/, "")}/v1`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmd: "request.get",
        url: `${origin}/index.php?page=login`,
        maxTimeout: 60000,
      }),
      signal: AbortSignal.timeout(70000),
    })
  } catch (err) {
    throw classifyFetchError(err, new URL(solverUrl).hostname)
  }
  const data = (await response.json()) as {
    status?: unknown
    solution?: { cookies?: Array<{ name?: unknown; value?: unknown }>; userAgent?: unknown }
  }
  const userAgent = data?.solution?.userAgent
  if (!response.ok || data?.status !== "ok" || typeof userAgent !== "string" || !userAgent) {
    throw new Error("FlareSolverr did not return a clearance")
  }
  const cookies = (data.solution?.cookies ?? [])
    .filter(
      (c): c is { name: string; value: string } =>
        typeof c?.name === "string" && typeof c?.value === "string"
    )
    .map((c) => `${c.name}=${c.value}`)
    .join("; ")
  return { cookies, userAgent }
}

/**
 * Logs in and returns the Cookie header string built from Set-Cookie response headers.
 * tunnel.ts's proxyFetch is GET-only with no body support, so login always goes
 * through a direct fetch — only the subsequent page fetch honors proxyAgent.
 */
async function login(
  baseUrl: string,
  username: string,
  password: string,
  clearance?: XbtitSession
): Promise<string> {
  const req = buildLoginRequest(baseUrl, username, password)
  if (clearance?.userAgent) req.headers["User-Agent"] = clearance.userAgent
  if (clearance?.cookies) req.headers.Cookie = clearance.cookies
  const response = await sendLogin(baseUrl, req)

  let body = ""
  try {
    body = typeof response.text === "function" ? await response.text() : ""
  } catch {
    body = ""
  }

  const headers = response.headers
  if (isCloudflareChallenge(response.status, headers, body)) {
    throw new Error(XBTIT_CF_ERROR)
  }
  if (response.status === 403 && /excessive requests/i.test(body)) {
    throw new Error("rate limited by tracker (excessive requests)")
  }

  const setCookieHeaders = headers?.getSetCookie?.() ?? []
  const cookiePairs = setCookieHeaders
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))

  const hasUid = cookiePairs.some((pair) => pair.startsWith("uid="))
  const hasPass = cookiePairs.some((pair) => pair.startsWith("pass="))
  if (!hasUid || !hasPass) {
    throw new Error("Invalid xbtit credentials")
  }

  return cookiePairs.join("; ")
}

// ---------------------------------------------------------------------------
// Page fetcher — direct fetch or proxy
// ---------------------------------------------------------------------------

type PageResult = { kind: "ok"; html: string } | { kind: "expired" }

export function isLoggedOutPage(html: string): boolean {
  if (/name\s*=\s*["']?pwd["']?/i.test(html)) return true
  if (!/logout/i.test(html)) return true
  return false
}

async function fetchPage(
  url: string,
  cookies: string,
  proxyAgent?: FetchOptions["proxyAgent"],
  userAgent?: string
): Promise<PageResult> {
  const origin = new URL(url).origin
  const headers: Record<string, string> = {
    Cookie: cookies,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: `${origin}/index.php`,
  }
  if (userAgent) headers["User-Agent"] = userAgent

  if (proxyAgent) {
    const { proxyFetch } = await import("@/lib/tunnel")
    const result = await proxyFetch(url, proxyAgent, { headers })
    const html = (await result.buffer()).toString("utf8")
    if (isCloudflareChallenge(result.status, undefined, html)) {
      throw new Error(XBTIT_CF_ERROR)
    }
    if (result.status === 403 && /excessive requests/i.test(html)) {
      throw new Error("rate limited by tracker (excessive requests)")
    }
    if (result.status === 301 || result.status === 302 || result.status === 303) {
      return { kind: "expired" }
    }
    if (!result.ok) {
      throw new Error(
        sanitizeNetworkError(
          `${result.status} ${result.statusText}`,
          `HD-Space page fetch failed: ${result.status}`
        )
      )
    }
    if (isLoggedOutPage(html)) return { kind: "expired" }
    return { kind: "ok", html }
  }

  let response: Response
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(ADAPTER_FETCH_TIMEOUT_MS),
      redirect: "manual",
    })
  } catch (err) {
    throw classifyFetchError(err, new URL(url).hostname)
  }

  const html = typeof response.text === "function" ? await response.text() : ""

  if (isCloudflareChallenge(response.status, response.headers, html)) {
    throw new Error(XBTIT_CF_ERROR)
  }
  if (response.status === 403 && /excessive requests/i.test(html)) {
    throw new Error("rate limited by tracker (excessive requests)")
  }
  if (response.status === 301 || response.status === 302 || response.status === 303) {
    return { kind: "expired" }
  }
  if (!response.ok) {
    throw new Error(
      sanitizeNetworkError(
        `${response.status} ${response.statusText}`,
        `HD-Space page fetch failed: ${response.status}`
      )
    )
  }
  if (isLoggedOutPage(html)) return { kind: "expired" }
  return { kind: "ok", html }
}

// ---------------------------------------------------------------------------
// Page parser
// ---------------------------------------------------------------------------

export function parseXbtitPage(html: string, username: string, uid: string): TrackerStats {
  if (isCloudflareChallenge(200, undefined, html)) {
    throw new Error(XBTIT_CF_ERROR)
  }

  const doc = parseHtml(html)
  const text = (doc.textContent ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ")
  const normalized = text.replace(/([KMGTP]?B)(?=[A-Z])/g, "$1 ")

  const upMatch = normalized.match(/(?:\bUP\b|\bUL\b|Uploaded)\s*:?\s*([\d.,]+\s*[KMGTP]?B)/i)
  const downMatch = normalized.match(/(?:\bDL\b|\bDOWN\b|Downloaded)\s*:?\s*([\d.,]+\s*[KMGTP]?B)/i)

  if (!upMatch || !downMatch) {
    throw new Error(
      "Could not find HD-Space header stats — the page may not be authenticated or the layout changed"
    )
  }

  const uploadedBytes = parseXbtitSize(upMatch[1])
  const downloadedBytes = parseXbtitSize(downMatch[1])

  let ratio = 0
  const ratioMatch = text.match(/Ratio\s*:?\s*([\d.,]+)/i)
  if (ratioMatch) {
    ratio = Number.parseFloat(ratioMatch[1].replace(/,/g, "")) || 0
  } else {
    const up = Number(uploadedBytes)
    const down = Number(downloadedBytes)
    ratio = down > 0 ? Math.round((up / down) * 1000) / 1000 : 0
  }

  let seedbonus: number | null = null
  const bonusMatch = text.match(/\b(?:Seedbonus|Bonus|Points)\b\s*:?\s*([\d,]+(?:\.\d+)?)/i)
  if (bonusMatch) {
    const parsedBonus = Number.parseFloat(bonusMatch[1].replace(/,/g, ""))
    if (Number.isFinite(parsedBonus)) seedbonus = parsedBonus
  }

  const seedingMatch = normalized.match(/(?:^|[^A-Za-z])Seeding\b\s*[:(]?\s*(\d+)/i)
  const leechingMatch = normalized.match(/(?:^|[^A-Za-z])Leeching\b\s*[:(]?\s*(\d+)/i)
  const seedingCount = seedingMatch ? Number.parseInt(seedingMatch[1], 10) : 0
  const leechingCount = leechingMatch ? Number.parseInt(leechingMatch[1], 10) : 0

  let group = "User"
  const classMatch = text.match(/Class\s*:?\s*([A-Za-z][A-Za-z ]*)/i)
  if (classMatch) {
    group = classMatch[1].trim()
  } else {
    const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const nameGroup = text.match(new RegExp(`${escaped}\\s*\\(([A-Za-z][A-Za-z ]*)\\)`))
    if (nameGroup) group = nameGroup[1].trim()
  }

  return {
    username,
    group,
    uploadedBytes,
    downloadedBytes,
    ratio,
    bufferBytes: computeBufferBytes(uploadedBytes, downloadedBytes),
    seedingCount,
    leechingCount,
    seedbonus,
    hitAndRuns: null,
    requiredRatio: null,
    warned: null,
    freeleechTokens: null,
    remoteUserId: Number(uid),
  }
}

// ---------------------------------------------------------------------------
// Adapter class
// ---------------------------------------------------------------------------

export class XbtitAdapter implements TrackerAdapter {
  async fetchStats(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<TrackerStats> {
    const creds = parseXbtitCredentials(apiToken, options?.remoteUserId)
    const origin = new URL(baseUrl).origin
    const key = `${origin}|${creds.username}`
    const usercpUrl = `${origin}/index.php?page=usercp&uid=${encodeURIComponent(creds.uid)}`

    const solverUrl = getFlareSolverrUrl()
    if (!solverUrl) {
      let session = sessionCache.get(key)
      const fromCache = session !== undefined
      if (!session) {
        session = { cookies: await login(baseUrl, creds.username, creds.password) }
        sessionCache.set(key, session)
      }

      let result = await fetchPage(usercpUrl, session.cookies, options?.proxyAgent)
      if (result.kind === "expired") {
        sessionCache.delete(key)
        if (fromCache) {
          const freshCookies = await login(baseUrl, creds.username, creds.password)
          sessionCache.set(key, { cookies: freshCookies })
          result = await fetchPage(usercpUrl, freshCookies, options?.proxyAgent)
          if (result.kind === "expired") {
            throw new Error("Session expired — HD-Space login did not stick")
          }
        } else {
          throw new Error("Session expired — HD-Space login did not stick")
        }
      }

      return parseXbtitPage(result.html, creds.username, creds.uid)
    }

    const freshSession = async (): Promise<XbtitSession> => {
      const last = lastLoginAt.get(key)
      if (last !== undefined && Date.now() - last < XBTIT_LOGIN_INTERVAL_MS) {
        throw new Error(XBTIT_LOGIN_LIMIT_ERROR)
      }
      const clearance = await solveClearance(solverUrl, origin)
      lastLoginAt.set(key, Date.now())
      const loginCookies = await login(baseUrl, creds.username, creds.password, clearance)
      const fresh: XbtitSession = {
        cookies: mergeCookies(clearance.cookies, loginCookies),
        userAgent: clearance.userAgent,
      }
      sessionCache.set(key, fresh)
      return fresh
    }

    let session = sessionCache.get(key)
    const fromCache = session !== undefined
    if (!session) session = await freshSession()
    let result: PageResult
    try {
      result = await fetchPage(usercpUrl, session.cookies, options?.proxyAgent, session.userAgent)
    } catch (err) {
      if (fromCache && isCfError(err)) {
        // cached cf_clearance rejected: re-solve clearance (no creds), retry this GET once
        const clearance = await solveClearance(solverUrl, origin)
        session = {
          cookies: mergeCookies(session.cookies, clearance.cookies),
          userAgent: clearance.userAgent,
        }
        sessionCache.set(key, session)
        result = await fetchPage(usercpUrl, session.cookies, options?.proxyAgent, session.userAgent)
      } else throw err
    }
    if (result.kind === "expired") {
      sessionCache.delete(key)
      if (!fromCache) throw new Error("Session expired — HD-Space login did not stick")
      session = await freshSession()
      result = await fetchPage(usercpUrl, session.cookies, options?.proxyAgent, session.userAgent)
      if (result.kind === "expired") throw new Error("Session expired — HD-Space login did not stick")
    }
    return parseXbtitPage(result.html, creds.username, creds.uid)
  }

  async fetchRaw(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<DebugApiCall[]> {
    const calls: DebugApiCall[] = []
    const creds = parseXbtitCredentials(apiToken, options?.remoteUserId)
    const endpoint = `/index.php?page=usercp&uid=${creds.uid}`

    try {
      const stats = await this.fetchStats(baseUrl, apiToken, _apiPath, options)
      calls.push({ label: "User CP", endpoint, data: stats, error: null })
    } catch (err) {
      calls.push({
        label: "User CP",
        endpoint,
        data: null,
        error: err instanceof Error ? err.message : "Request failed",
      })
    }

    return calls
  }
}
