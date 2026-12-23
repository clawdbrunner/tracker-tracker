// src/lib/adapters/pussytorrents.ts
//
// Functions: parsePtCredentials, login, parsePtProfile, fetchHtml, PussytorrentsAdapter

import { parse as parseHtml } from "node-html-parser"
import { computeBufferBytes } from "@/lib/data-transforms"
import { classifyFetchError } from "@/lib/error-utils"
import { ADAPTER_FETCH_TIMEOUT_MS } from "@/lib/limits"
import { parseBytes } from "@/lib/parser"
import type { DebugApiCall, FetchOptions, TrackerAdapter, TrackerStats } from "./types"

// ---------------------------------------------------------------------------
// Credential handling
// ---------------------------------------------------------------------------

export interface PtCredentials {
  username: string
  password: string
}

export function parsePtCredentials(apiToken: string): PtCredentials {
  let parsed: unknown
  try {
    parsed = JSON.parse(apiToken)
  } catch {
    throw new Error("PussyTorrents credentials must be a JSON object with username and password")
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).username !== "string" ||
    typeof (parsed as Record<string, unknown>).password !== "string"
  ) {
    throw new Error(
      "PussyTorrents credentials must contain username (string) and password (string)"
    )
  }

  const { username, password } = parsed as Record<string, string>
  if (!username.trim()) throw new Error("PussyTorrents credentials: username cannot be empty")
  if (!password.trim()) throw new Error("PussyTorrents credentials: password cannot be empty")

  return { username: username.trim(), password }
}

// ---------------------------------------------------------------------------
// Login flow
// ---------------------------------------------------------------------------

/**
 * Logs in and returns the Cookie header string built from Set-Cookie response headers.
 * tunnel.ts's proxyFetch is GET-only with no body support, so login always goes
 * through a direct fetch — only the subsequent profile page fetch honors proxyAgent.
 */
async function login(baseUrl: string, username: string, password: string): Promise<string> {
  const origin = new URL(baseUrl).origin
  const loginUrl = `${origin}/user/account/login/`
  const body = new URLSearchParams({ username, password, remember_me: "on" }).toString()
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  }

  let response: Response
  try {
    response = await fetch(loginUrl, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(ADAPTER_FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    throw classifyFetchError(err, new URL(baseUrl).hostname)
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(`PussyTorrents login rejected (HTTP ${response.status})`)
  }
  if (response.status < 200 || response.status > 399) {
    throw new Error(`PussyTorrents login failed (HTTP ${response.status})`)
  }

  let responseBody = ""
  try {
    responseBody = typeof response.text === "function" ? await response.text() : ""
  } catch {
    responseBody = ""
  }
  if (responseBody.includes("alert-error")) {
    throw new Error("PussyTorrents login rejected: invalid credentials")
  }

  const setCookieHeaders = response.headers.getSetCookie?.() ?? []
  const cookiePairs = setCookieHeaders
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))

  const cookieString = cookiePairs.join("; ")
  if (!cookieString) {
    throw new Error("PussyTorrents login rejected: invalid credentials (no session cookie)")
  }

  return cookieString
}

// ---------------------------------------------------------------------------
// Profile page parser
// ---------------------------------------------------------------------------

const PT_HNR_RE = /(?:Hit\s*(?:&amp;|&|and)\s*Runs?|H(?:&amp;|&)R|HnR)\s*:?\s*(\d+)/i

export function parsePtProfile(html: string, username: string): TrackerStats {
  if (html.includes("/user/account/login") || !html.includes("/user/account/logout")) {
    throw new Error("Session expired — PussyTorrents login did not stick")
  }

  if (
    html.includes("<title>Just a moment...</title>") ||
    html.includes("cf_chl_opt") ||
    html.includes("challenges.cloudflare.com/turnstile")
  ) {
    throw new Error("Cloudflare challenge detected — PussyTorrents session needs refreshing")
  }

  const doc = parseHtml(html)
  const text = (doc.textContent ?? "").replace(/\u00a0/g, " ")

  const uploadedText = doc.querySelector(".profile-uploaded-details")?.textContent?.trim() ?? ""
  const downloadedText = doc.querySelector(".profile-downloaded-details")?.textContent?.trim() ?? ""
  const uploadedRaw =
    uploadedText || text.match(/Uploaded\s*:?\s*([\d.,]+\s*[KMGTP]?i?B)\b/i)?.[1] || ""
  const downloadedRaw =
    downloadedText || text.match(/Downloaded\s*:?\s*([\d.,]+\s*[KMGTP]?i?B)\b/i)?.[1] || ""

  if (!uploadedRaw || !downloadedRaw) {
    throw new Error(
      "Could not find PussyTorrents profile stats — the page may not be authenticated or the layout changed"
    )
  }

  const uploadedBytes = parseBytes(uploadedRaw.replace(/,/g, ""))
  const downloadedBytes = parseBytes(downloadedRaw.replace(/,/g, ""))

  const ratioText = doc.querySelector(".profile-ratio-details")?.textContent?.trim() ?? ""
  const ratioRaw = ratioText || text.match(/Ratio\s*:?\s*([\d.,]+|∞|Inf\w*)/i)?.[1] || ""
  let ratio = 0
  if (ratioRaw && !ratioRaw.includes("∞") && !/^inf/i.test(ratioRaw)) {
    ratio = parseFloat(ratioRaw.replace(/,/g, "")) || 0
  }

  // Active seeding/leeching counts appear as header menu items with tooltip
  // titles ("Uploaded (Seeding)" / "Downloaded (Leeching)").
  let seedingCount = 0
  let leechingCount = 0
  let foundCounts = false
  for (const item of doc.querySelectorAll(".div-menu-item")) {
    const title = item.getAttribute("title") ?? ""
    const numMatch = item.textContent?.match(/[\d,]+/)
    const count = numMatch ? parseInt(numMatch[0].replace(/,/g, ""), 10) : 0
    if (/seeding/i.test(title)) {
      seedingCount = count
      foundCounts = true
    } else if (/leeching/i.test(title)) {
      leechingCount = count
      foundCounts = true
    }
  }
  if (!foundCounts) {
    const seedingMatch = text.match(/Seeding\s*:?\s*\(?\s*(\d+)/i)
    if (seedingMatch) seedingCount = parseInt(seedingMatch[1], 10)
    const leechingMatch = text.match(/Leeching\s*:?\s*\(?\s*(\d+)/i)
    if (leechingMatch) leechingCount = parseInt(leechingMatch[1], 10)
  }

  const bonusMatch = text.match(/(?:Bonus(?:\s*Points)?|Points)\s*:?\s*([\d,]+(?:\.\d+)?)/i)
  const seedbonus = bonusMatch ? parseFloat(bonusMatch[1].replace(/,/g, "")) : null

  const hnrMatch = text.match(PT_HNR_RE)
  const hitAndRuns = hnrMatch ? parseInt(hnrMatch[1], 10) : null

  let group = "User"
  const classMatch = text.match(/Class:?\s*\n?\s*([A-Za-z][A-Za-z ]*)/)
  if (classMatch) group = classMatch[1].trim()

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
    hitAndRuns,
    requiredRatio: null,
    warned: null,
    freeleechTokens: null,
  }
}

// ---------------------------------------------------------------------------
// HTML fetcher — direct fetch or proxy
// ---------------------------------------------------------------------------

async function fetchHtml(
  url: string,
  cookies: string,
  proxyAgent?: FetchOptions["proxyAgent"]
): Promise<string> {
  const headers: Record<string, string> = {
    Cookie: cookies,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  }

  if (proxyAgent) {
    const { proxyFetch } = await import("@/lib/tunnel")
    const result = await proxyFetch(url, proxyAgent, { headers })
    if (result.status === 301 || result.status === 302 || result.status === 303 || result.status === 307 || result.status === 308) {
      throw new Error("Session expired — PussyTorrents login did not stick")
    }
    if (result.status === 401 || result.status === 403) {
      throw new Error(`PussyTorrents profile fetch rejected (HTTP ${result.status})`)
    }
    if (!result.ok) {
      throw new Error(`PussyTorrents profile fetch failed (HTTP ${result.status})`)
    }
    return (await result.buffer()).toString("utf8")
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

  const status = response.status
  if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
    throw new Error("Session expired — PussyTorrents login did not stick")
  }
  if (status === 401 || status === 403) {
    throw new Error(`PussyTorrents profile fetch rejected (HTTP ${status})`)
  }
  if (!response.ok) {
    throw new Error(`PussyTorrents profile fetch failed (HTTP ${status})`)
  }

  return response.text()
}

// ---------------------------------------------------------------------------
// Adapter class
// ---------------------------------------------------------------------------

export class PussytorrentsAdapter implements TrackerAdapter {
  async fetchStats(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<TrackerStats> {
    const creds = parsePtCredentials(apiToken)
    const cookies = await login(baseUrl, creds.username, creds.password)
    const origin = new URL(baseUrl).origin
    const profileUrl = `${origin}/profile/${encodeURIComponent(creds.username)}`
    const html = await fetchHtml(profileUrl, cookies, options?.proxyAgent)
    return parsePtProfile(html, creds.username)
  }

  async fetchRaw(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<DebugApiCall[]> {
    const calls: DebugApiCall[] = []
    const creds = parsePtCredentials(apiToken)
    const endpoint = `/profile/${creds.username}`

    try {
      const cookies = await login(baseUrl, creds.username, creds.password)
      const origin = new URL(baseUrl).origin
      const profileUrl = `${origin}${endpoint}`
      const html = await fetchHtml(profileUrl, cookies, options?.proxyAgent)
      const stats = parsePtProfile(html, creds.username)
      calls.push({ label: "Profile Page", endpoint, data: stats, error: null })
    } catch (err) {
      calls.push({
        label: "Profile Page",
        endpoint,
        data: null,
        error: err instanceof Error ? err.message : "Request failed",
      })
    }

    return calls
  }
}
