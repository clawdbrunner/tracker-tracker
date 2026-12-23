// src/lib/adapters/bitporn.ts
//
// Functions: parseBpCredentials, login, fetchMe, parseBpMe, BitpornAdapter

import { computeBufferBytes } from "@/lib/data-transforms"
import { classifyFetchError } from "@/lib/error-utils"
import { ADAPTER_FETCH_TIMEOUT_MS } from "@/lib/limits"
import type { DebugApiCall, FetchOptions, TrackerAdapter, TrackerStats } from "./types"

// ---------------------------------------------------------------------------
// Credential handling
// ---------------------------------------------------------------------------

export interface BpCredentials {
  username: string
  password: string
}

export type BpAuth =
  | { mode: "cookie"; credentials: BpCredentials }
  | { mode: "token"; token: string }

/**
 * Accepts either a JSON `{username, password}` blob (COOKIE mode) or a raw
 * account API token (TOKEN mode). Error messages never echo the raw input.
 */
export function parseBpCredentials(apiToken: string): BpAuth {
  const trimmed = apiToken.trim()
  if (!trimmed) throw new Error("BitPorn credentials: empty")

  if (trimmed.startsWith("{")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error(
        "BitPorn credentials must be a JSON object with username and password, or an API token"
      )
    }

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as Record<string, unknown>).username !== "string" ||
      typeof (parsed as Record<string, unknown>).password !== "string"
    ) {
      throw new Error(
        "BitPorn credentials must contain username (string) and password (string)"
      )
    }

    const { username, password } = parsed as Record<string, string>
    if (!username.trim()) throw new Error("BitPorn credentials: username cannot be empty")
    if (!password.trim()) throw new Error("BitPorn credentials: password cannot be empty")

    return { mode: "cookie", credentials: { username: username.trim(), password } }
  }

  return { mode: "token", token: trimmed }
}

// ---------------------------------------------------------------------------
// Login flow (cookie mode)
// ---------------------------------------------------------------------------

/**
 * Logs in and returns the Cookie header string built from Set-Cookie response
 * headers. tunnel.ts's proxyFetch is GET-only with no body support, so login
 * always goes through a direct fetch — only the subsequent /api/me fetch
 * honors proxyAgent.
 */
async function login(baseUrl: string, username: string, password: string): Promise<string> {
  const loginUrl = `${baseUrl}/api/auth/login`
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  }

  let response: Response
  try {
    response = await fetch(loginUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ username, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(ADAPTER_FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    throw classifyFetchError(err, new URL(baseUrl).hostname)
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(`BitPorn authentication failed: login rejected (HTTP ${response.status})`)
  }
  if (!response.ok) {
    throw new Error(`BitPorn login failed (HTTP ${response.status})`)
  }

  const setCookieHeaders = response.headers.getSetCookie?.() ?? []
  const cookiePairs = setCookieHeaders
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))

  const cookieString = cookiePairs.join("; ")
  if (!cookieString) {
    throw new Error("BitPorn authentication failed: login returned no session cookie")
  }

  return cookieString
}

// ---------------------------------------------------------------------------
// /api/me fetch — direct fetch or proxy
// ---------------------------------------------------------------------------

async function fetchMe(
  baseUrl: string,
  auth: BpAuth,
  proxyAgent?: FetchOptions["proxyAgent"]
): Promise<TrackerStats> {
  const url = `${baseUrl}/api/me`
  const headers: Record<string, string> = { Accept: "application/json" }
  let fallbackUsername = ""

  if (auth.mode === "cookie") {
    const cookies = await login(baseUrl, auth.credentials.username, auth.credentials.password)
    headers.Cookie = cookies
    fallbackUsername = auth.credentials.username
  } else {
    headers.Authorization = `Bearer ${auth.token}`
  }

  let status: number
  let ok: boolean
  let json: () => Promise<unknown>

  if (proxyAgent) {
    const { proxyFetch } = await import("@/lib/tunnel")
    let result: Awaited<ReturnType<typeof proxyFetch>>
    try {
      result = await proxyFetch(url, proxyAgent, { headers })
    } catch (err) {
      throw classifyFetchError(err, new URL(url).hostname)
    }
    status = result.status
    ok = result.ok
    json = result.json
  } else {
    let response: Response
    try {
      response = await fetch(url, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(ADAPTER_FETCH_TIMEOUT_MS),
      })
    } catch (err) {
      throw classifyFetchError(err, new URL(url).hostname)
    }
    status = response.status
    ok = response.ok
    json = () => response.json()
  }

  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    throw new Error(
      `BitPorn authentication failed: session expired or token rejected (HTTP ${status})`
    )
  }
  if (!ok) {
    throw new Error(`BitPorn API error (HTTP ${status})`)
  }

  const data = await json()
  return parseBpMe(data, fallbackUsername)
}

// ---------------------------------------------------------------------------
// /api/me parser
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Accepts a JSON number or a numeric string; returns null otherwise. */
function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function numOr(value: unknown, fallback: number): number {
  return num(value) ?? fallback
}

export function parseBpMe(data: unknown, fallbackUsername: string): TrackerStats {
  const root = asRecord(data)
  const user = asRecord(root?.user) ?? asRecord(root?.data) ?? root
  if (!user) {
    throw new Error("BitPorn /api/me response missing uploaded/downloaded")
  }

  const uploaded = num(user.uploaded)
  const downloaded = num(user.downloaded)
  if (uploaded === null || downloaded === null) {
    throw new Error("BitPorn /api/me response missing uploaded/downloaded")
  }

  const uploadedBytes = BigInt(Math.max(0, Math.floor(uploaded)))
  const downloadedBytes = BigInt(Math.max(0, Math.floor(downloaded)))

  const hnrPending = num(user.hnr_pending)
  const hnrOpen = num(user.hnr_open)

  const platformMeta: { hnrPending?: number; hnrOpen?: number } = {}
  if (hnrPending !== null) platformMeta.hnrPending = hnrPending
  if (hnrOpen !== null) platformMeta.hnrOpen = hnrOpen

  const username =
    typeof user.username === "string" && user.username.trim() ? user.username : fallbackUsername
  const group =
    typeof user.class === "string"
      ? user.class
      : typeof user.group === "string"
        ? user.group
        : ""

  return {
    username,
    group,
    uploadedBytes,
    downloadedBytes,
    ratio: numOr(user.ratio, 0),
    bufferBytes: computeBufferBytes(uploadedBytes, downloadedBytes),
    seedingCount: numOr(user.seeding, 0),
    leechingCount: numOr(user.leeching, 0),
    seedbonus: num(user.bon),
    hitAndRuns: hnrOpen,
    requiredRatio: null,
    warned: null,
    freeleechTokens: null,
    platformMeta,
  }
}

// ---------------------------------------------------------------------------
// Adapter class
// ---------------------------------------------------------------------------

export class BitpornAdapter implements TrackerAdapter {
  async fetchStats(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<TrackerStats> {
    const auth = parseBpCredentials(apiToken)
    return fetchMe(baseUrl, auth, options?.proxyAgent)
  }

  async fetchRaw(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<DebugApiCall[]> {
    const calls: DebugApiCall[] = []
    const endpoint = "/api/me"

    try {
      const auth = parseBpCredentials(apiToken)
      const stats = await fetchMe(baseUrl, auth, options?.proxyAgent)
      calls.push({ label: "Account (/api/me)", endpoint, data: stats, error: null })
    } catch (err) {
      calls.push({
        label: "Account (/api/me)",
        endpoint,
        data: null,
        error: err instanceof Error ? err.message : "Request failed",
      })
    }

    return calls
  }
}
