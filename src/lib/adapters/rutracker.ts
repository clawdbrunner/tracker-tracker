// src/lib/adapters/rutracker.ts
//
// Functions: parseRutrackerCredentials, encodeCp1251Form, decodeRutrackerBody, isCaptchaPage,
//   isLoggedOutPage, parseRutrackerSize, parseRutrackerProfile, login, fetchProfile,
//   resetRutrackerSessionCache, RutrackerAdapter

import { type HTMLElement as ParsedElement, parse as parseHtml } from "node-html-parser"
import { computeBufferBytes } from "@/lib/data-transforms"
import { classifyFetchError, sanitizeNetworkError } from "@/lib/error-utils"
import { ADAPTER_FETCH_TIMEOUT_MS } from "@/lib/limits"
import type { DebugApiCall, FetchOptions, TrackerAdapter, TrackerStats } from "./types"

export const RUTRACKER_SESSION_COOKIE = "bb_session"
export const RUTRACKER_CAPTCHA_ERROR = "RuTracker captcha required — log in once in a browser"

// ---------------------------------------------------------------------------
// Credential handling
// ---------------------------------------------------------------------------

export interface RutrackerCredentials {
  username: string
  password: string
  uid?: string
}

function normalizeUid(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? String(value) : undefined
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    return /^\d+$/.test(trimmed) ? trimmed : undefined
  }
  return undefined
}

export function parseRutrackerCredentials(
  apiToken: string,
  remoteUserId?: number
): RutrackerCredentials {
  let parsed: unknown
  try {
    parsed = JSON.parse(apiToken)
  } catch {
    throw new Error("RuTracker credentials must be a JSON object with username and password")
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).username !== "string" ||
    typeof (parsed as Record<string, unknown>).password !== "string"
  ) {
    throw new Error("RuTracker credentials must contain username (string) and password (string)")
  }

  const { username, password } = parsed as Record<string, string>
  if (!username.trim()) throw new Error("RuTracker credentials: username cannot be empty")
  if (!password.trim()) throw new Error("RuTracker credentials: password cannot be empty")

  const uid = normalizeUid((parsed as Record<string, unknown>).uid) ?? normalizeUid(remoteUserId)

  return { username: username.trim(), password, uid }
}

// ---------------------------------------------------------------------------
// windows-1251 helpers
// ---------------------------------------------------------------------------

function cp1251Byte(char: string): number {
  const code = char.codePointAt(0) ?? 0
  if (code < 0x80) return code
  if (code >= 0x0410 && code <= 0x044f) return code - 0x350
  if (code === 0x0401) return 0xa8
  if (code === 0x0451) return 0xb8
  throw new Error("RuTracker credentials contain a character that cannot be sent in windows-1251")
}

export function encodeCp1251Form(value: string): string {
  let out = ""
  for (const char of value) {
    if (/^[A-Za-z0-9\-_.*]$/.test(char)) {
      out += char
      continue
    }
    if (char === " ") {
      out += "+"
      continue
    }
    out += `%${cp1251Byte(char).toString(16).toUpperCase().padStart(2, "0")}`
  }
  return out
}

export function decodeRutrackerBody(
  bytes: ArrayBuffer | Uint8Array,
  contentType?: string | null
): string {
  if (contentType && /charset=\s*"?utf-?8/i.test(contentType)) {
    return new TextDecoder("utf-8").decode(bytes)
  }
  return new TextDecoder("windows-1251").decode(bytes)
}

// ---------------------------------------------------------------------------
// Page detection helpers
// ---------------------------------------------------------------------------

export function isCaptchaPage(html: string): boolean {
  return html.includes("cap_sid") || html.includes("cap_code") || html.includes("Введите код")
}

export function isLoggedOutPage(html: string): boolean {
  const hasLoginField = /name\s*=\s*['"]?login_username/i.test(html)
  const hasLogoutLink = html.includes("login.php?logout")
  return hasLoginField || !hasLogoutLink
}

// ---------------------------------------------------------------------------
// Login flow
// ---------------------------------------------------------------------------

/**
 * Logs in and returns the Cookie header string built from Set-Cookie response headers.
 * tunnel.ts's proxyFetch is GET-only with no body support, so login always goes
 * through a direct fetch — only the subsequent profile page fetch honors proxyAgent.
 */
async function login(origin: string, username: string, password: string): Promise<string> {
  const hostname = new URL(origin).hostname
  const body = `login_username=${encodeCp1251Form(username)}&login_password=${encodeCp1251Form(password)}&login=%E2%F5%EE%E4`
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Referer: `${origin}/forum/index.php`,
    Origin: origin,
  }

  let response: Response
  try {
    response = await fetch(`${origin}/forum/login.php`, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(ADAPTER_FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    throw classifyFetchError(err, hostname)
  }

  const bytes = await response.arrayBuffer()
  const html = decodeRutrackerBody(bytes, response.headers.get("content-type"))

  if (isCaptchaPage(html)) {
    throw new Error(RUTRACKER_CAPTCHA_ERROR)
  }

  const setCookieHeaders = response.headers.getSetCookie?.() ?? []
  const cookiePairs = setCookieHeaders
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))

  if (!cookiePairs.some((pair) => pair.startsWith(`${RUTRACKER_SESSION_COOKIE}=`))) {
    throw new Error("Invalid RuTracker credentials")
  }

  return cookiePairs.join("; ")
}

function uidFromSessionCookie(cookieHeader: string): string | undefined {
  for (const pair of cookieHeader.split(";")) {
    const trimmed = pair.trim()
    if (!trimmed.startsWith(`${RUTRACKER_SESSION_COOKIE}=`)) continue
    const value = trimmed.slice(RUTRACKER_SESSION_COOKIE.length + 1)
    const match = value.match(/^\d+-(\d+)-/)
    if (match) return match[1]
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Session cache
// ---------------------------------------------------------------------------

const sessionCache = new Map<string, string>()

export function resetRutrackerSessionCache(): void {
  sessionCache.clear()
}

// ---------------------------------------------------------------------------
// Size parsing
// ---------------------------------------------------------------------------

const RUTRACKER_UNITS: Record<string, string> = {
  B: "B",
  "Б": "B",
  KB: "KiB",
  КБ: "KiB",
  MB: "MiB",
  МБ: "MiB",
  GB: "GiB",
  ГБ: "GiB",
  TB: "TiB",
  ТБ: "TiB",
  PB: "PiB",
  ПБ: "PiB",
}

const RUTRACKER_UNIT_MULTIPLIERS: Record<string, bigint> = {
  B: 1n,
  KiB: 1024n,
  MiB: 1024n ** 2n,
  GiB: 1024n ** 3n,
  TiB: 1024n ** 4n,
  PiB: 1024n ** 5n,
}

export function parseRutrackerSize(text: string): bigint {
  const normalized = text.replace(/\u00a0/g, " ").trim()
  const match = normalized.match(/^([\d\s.,]+?)\s*([A-Za-zА-Яа-яЁё]+)$/)
  if (!match) {
    throw new Error(`Unknown RuTracker size format: "${normalized}"`)
  }

  const rawNumber = match[1].replace(/\s+/g, "")
  const unit = match[2].toUpperCase()
  const canonical = RUTRACKER_UNITS[unit] ?? RUTRACKER_UNITS[match[2]]
  if (!canonical) {
    throw new Error(`Unknown RuTracker size unit: "${match[2]}"`)
  }

  let valueStr = rawNumber
  if (valueStr.includes(",") && valueStr.includes(".")) {
    valueStr = valueStr.replace(/,/g, "")
  } else if (valueStr.includes(",")) {
    valueStr = /,\d{1,2}$/.test(valueStr) ? valueStr.replace(",", ".") : valueStr.replace(/,/g, "")
  }

  const decimalMatch = valueStr.match(/^\d+(?:\.\d+)?$/)
  if (!decimalMatch) {
    throw new Error(`Unknown RuTracker size format: "${normalized}"`)
  }

  const multiplier = RUTRACKER_UNIT_MULTIPLIERS[canonical]
  return multiplyDecimalString(valueStr, multiplier)
}

function multiplyDecimalString(valueStr: string, multiplier: bigint): bigint {
  const dotIndex = valueStr.indexOf(".")
  if (dotIndex === -1) {
    return BigInt(valueStr) * multiplier
  }
  const intPart = valueStr.slice(0, dotIndex)
  const fracPart = valueStr.slice(dotIndex + 1)
  const scale = 10n ** BigInt(fracPart.length)
  const scaledValue = BigInt(intPart) * scale + BigInt(fracPart)
  const raw = scaledValue * multiplier
  const quotient = raw / scale
  const remainder = raw % scale
  if (remainder * 2n >= scale) {
    return quotient + 1n
  }
  return quotient
}

// ---------------------------------------------------------------------------
// Profile page parser
// ---------------------------------------------------------------------------

function normalizeText(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
}

function elementText(root: ParsedElement, selector: string): string {
  return normalizeText(root.querySelector(selector)?.textContent ?? "")
}

function labelledSize(pageText: string, labels: string[]): string | undefined {
  for (const label of labels) {
    const match = pageText.match(
      new RegExp(`${label}\\s*:?\\s*([\\d][\\d\\s.,\\u00a0]*[A-Za-zА-Яа-яЁё]+)`)
    )
    if (match) return match[1]
  }
  return undefined
}

export function parseRutrackerProfile(html: string, username: string, uid: string): TrackerStats {
  const doc = parseHtml(html)
  const pageText = normalizeText(doc.textContent ?? "")

  const uploadedText =
    elementText(doc, "#u_up_total") || labelledSize(pageText, ["Отдано", "Uploaded"])
  const downloadedText =
    elementText(doc, "#u_down_total") || labelledSize(pageText, ["Скачано", "Downloaded"])

  if (!uploadedText || !downloadedText) {
    throw new Error(
      "Could not find RuTracker profile stats — the page may not be authenticated or the layout changed"
    )
  }

  const uploadedBytes = parseRutrackerSize(uploadedText)
  const downloadedBytes = parseRutrackerSize(downloadedText)

  let ratio: number | undefined
  const ratioEl = elementText(doc, "#u_ratio")
  const ratioSource =
    ratioEl || pageText.match(/(?:Рейтинг|Ratio)\s*:?\s*([\d]+(?:[.,]\d+)?)/)?.[1] || ""
  if (ratioSource) {
    const cleaned = ratioSource.replace(/,/g, "")
    const parsedRatio = Number.parseFloat(cleaned)
    if (Number.isFinite(parsedRatio)) ratio = parsedRatio
  }
  if (ratio === undefined) {
    if (downloadedBytes === 0n) {
      ratio = 0
    } else {
      ratio = Math.round((Number(uploadedBytes) / Number(downloadedBytes)) * 1000) / 1000
    }
  }

  const seedingMatch = pageText.match(/(?:Разда[её]т|Сидирует|Seeding)\s*:?\s*\(?\s*(\d+)/i)
  const seedingCount = seedingMatch ? Number.parseInt(seedingMatch[1], 10) : 0

  const leechingMatch = pageText.match(/(?:Кача[её]т|Leeching)\s*:?\s*\(?\s*(\d+)/i)
  const leechingCount = leechingMatch ? Number.parseInt(leechingMatch[1], 10) : 0

  let group = "User"
  const classLabel = doc
    .querySelectorAll("th, dt, label")
    .find((el) => /^(?:Звание|Статус|Class)\s*:?$/i.test(normalizeText(el.textContent ?? "")))
  const classValue = classLabel
    ? normalizeText(classLabel.nextElementSibling?.textContent ?? "")
    : ""
  const classMatch = pageText.match(
    /(?:Звание|Статус|Class)\s*:?\s*([A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё+ ]*)/
  )
  const candidate = classValue || (classMatch ? normalizeText(classMatch[1]) : "")
  if (candidate) group = candidate

  return {
    username,
    group,
    uploadedBytes,
    downloadedBytes,
    ratio,
    bufferBytes: computeBufferBytes(uploadedBytes, downloadedBytes),
    seedingCount,
    leechingCount,
    seedbonus: null,
    hitAndRuns: null,
    requiredRatio: null,
    warned: null,
    freeleechTokens: null,
    remoteUserId: Number(uid),
  }
}

// ---------------------------------------------------------------------------
// Profile fetcher — direct fetch or proxy
// ---------------------------------------------------------------------------

type ProfileFetchResult =
  | { kind: "ok"; html: string }
  | { kind: "expired" }
  | { kind: "error"; message: string }

async function fetchProfile(
  origin: string,
  uid: string,
  cookies: string,
  proxyAgent?: FetchOptions["proxyAgent"]
): Promise<ProfileFetchResult> {
  const url = `${origin}/forum/profile.php?mode=viewprofile&u=${encodeURIComponent(uid)}`
  const headers: Record<string, string> = {
    Cookie: cookies,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ru,en;q=0.8",
    Referer: `${origin}/forum/index.php`,
  }

  if (proxyAgent) {
    const { proxyFetch } = await import("@/lib/tunnel")
    const result = await proxyFetch(url, proxyAgent, { headers })
    if (result.status === 301 || result.status === 302 || result.status === 303) {
      return { kind: "expired" }
    }
    if (!result.ok) {
      return {
        kind: "error",
        message: sanitizeNetworkError(
          `${result.status} ${result.statusText}`,
          `RuTracker profile fetch failed: ${result.status}`
        ),
      }
    }
    const html = decodeRutrackerBody(await result.buffer())
    if (isCaptchaPage(html)) {
      return { kind: "error", message: RUTRACKER_CAPTCHA_ERROR }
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

  if (response.status === 301 || response.status === 302 || response.status === 303) {
    return { kind: "expired" }
  }

  if (!response.ok) {
    return {
      kind: "error",
      message: sanitizeNetworkError(
        `${response.status} ${response.statusText}`,
        `RuTracker profile fetch failed: ${response.status}`
      ),
    }
  }

  const html = decodeRutrackerBody(
    await response.arrayBuffer(),
    response.headers.get("content-type")
  )
  if (isCaptchaPage(html)) {
    return { kind: "error", message: RUTRACKER_CAPTCHA_ERROR }
  }
  if (isLoggedOutPage(html)) return { kind: "expired" }
  return { kind: "ok", html }
}

// ---------------------------------------------------------------------------
// Poll flow
// ---------------------------------------------------------------------------

async function pollProfile(
  origin: string,
  creds: RutrackerCredentials,
  options?: FetchOptions
): Promise<TrackerStats> {
  const key = `${origin}|${creds.username}`
  let cookies = sessionCache.get(key)
  const fromCache = cookies !== undefined
  let uid = creds.uid

  if (cookies === undefined) {
    cookies = await login(origin, creds.username, creds.password)
    sessionCache.set(key, cookies)
  }

  if (!uid) {
    uid = uidFromSessionCookie(cookies)
  }
  if (!uid) {
    throw new Error("RuTracker uid (numeric user id) is required")
  }

  let result = await fetchProfile(origin, uid, cookies, options?.proxyAgent)
  if (result.kind === "error") {
    throw new Error(result.message)
  }

  if (result.kind === "expired") {
    sessionCache.delete(key)
    if (fromCache) {
      cookies = await login(origin, creds.username, creds.password)
      sessionCache.set(key, cookies)
      if (!uid) {
        uid = uidFromSessionCookie(cookies)
      }
      if (!uid) {
        throw new Error("RuTracker uid (numeric user id) is required")
      }
      result = await fetchProfile(origin, uid, cookies, options?.proxyAgent)
      if (result.kind === "error") {
        throw new Error(result.message)
      }
    }
    if (result.kind !== "ok") {
      throw new Error("Session expired — RuTracker login did not stick")
    }
  }

  return parseRutrackerProfile(result.html, creds.username, uid)
}

// ---------------------------------------------------------------------------
// Adapter class
// ---------------------------------------------------------------------------

export class RutrackerAdapter implements TrackerAdapter {
  async fetchStats(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<TrackerStats> {
    const creds = parseRutrackerCredentials(apiToken, options?.remoteUserId)
    const origin = new URL(baseUrl).origin
    return pollProfile(origin, creds, options)
  }

  async fetchRaw(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<DebugApiCall[]> {
    const calls: DebugApiCall[] = []
    let endpoint = "/forum/profile.php"
    const origin = new URL(baseUrl).origin

    try {
      const creds = parseRutrackerCredentials(apiToken, options?.remoteUserId)
      endpoint = `/forum/profile.php?mode=viewprofile&u=${creds.uid ?? ""}`
      const stats = await pollProfile(origin, creds, options)
      calls.push({ label: "Profile", endpoint, data: stats, error: null })
    } catch (err) {
      calls.push({
        label: "Profile",
        endpoint,
        data: null,
        error: err instanceof Error ? err.message : "Request failed",
      })
    }

    return calls
  }
}
