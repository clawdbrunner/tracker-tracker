// src/lib/adapters/unit3d.ts
import { computeBufferBytes, floatBytesToBigInt } from "@/lib/data-transforms"
import { parseBytes } from "@/lib/parser"
import { adapterFetch } from "./adapter-fetch"
import type { DebugApiCall, FetchOptions, TrackerAdapter, TrackerStats } from "./types"

interface Unit3dApiResponse {
  username: string
  group: string
  uploaded?: string | number | null
  downloaded?: string | number | null
  ratio?: string | number | null
  buffer?: string | number | null
  seeding: number
  leeching: number
  seedbonus?: string | number | null
  hit_and_runs: number
}

function toByteValue(value: unknown, field: "uploaded" | "downloaded", hostname: string): bigint {
  if (typeof value === "number" && Number.isFinite(value)) {
    return floatBytesToBigInt(value)
  }
  if (typeof value === "string") {
    return parseBytes(value)
  }
  throw new Error(
    `Unexpected response from ${hostname}: "${field}" is missing or not a byte value`
  )
}

function toBufferBytes(value: unknown, hostname: string): bigint {
  if (typeof value === "number") {
    if (Number.isFinite(value)) {
      return BigInt(Math.trunc(value))
    }
    throw new Error(`Unexpected response from ${hostname}: "buffer" is not a byte value`)
  }
  if (typeof value === "string") {
    return parseBytes(value)
  }
  throw new Error(`Unexpected response from ${hostname}: "buffer" is not a byte value`)
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function toRatio(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0
  }
  if (typeof value === "string") {
    return Number.parseFloat(value) || 0
  }
  return 0
}

export class Unit3dAdapter implements TrackerAdapter {
  async fetchStats(
    baseUrl: string,
    apiToken: string,
    apiPath: string,
    options?: FetchOptions
  ): Promise<TrackerStats> {
    const url = new URL(apiPath, baseUrl)
    const hostname = new URL(baseUrl).hostname

    const headers: Record<string, string> =
      options?.unit3dAuthStyle === "bearer" ? { Authorization: `Bearer ${apiToken}` } : {}

    if (options?.unit3dAuthStyle !== "bearer") {
      url.searchParams.set("api_token", apiToken)
    }

    const data = await adapterFetch<Unit3dApiResponse>(url.toString(), hostname, options, headers)

    const uploadedBytes = toByteValue(data.uploaded, "uploaded", hostname)
    const downloadedBytes = toByteValue(data.downloaded, "downloaded", hostname)

    let bufferBytes: bigint
    if (data.buffer === null || data.buffer === undefined) {
      // buffer null/absent: derive it under the app's own buffer definition (computeBufferBytes =
      // uploaded - downloaded, floored at 0n, as avistaz/btn/gazelle/ggn/mam/... do). A measured value,
      // not an invented 0. Maxwell ruling D, mission c0fc3a1f (MC 2026-12-22 21:19).
      bufferBytes = computeBufferBytes(uploadedBytes, downloadedBytes)
    } else {
      bufferBytes = toBufferBytes(data.buffer, hostname)
    }

    return {
      username: data.username,
      group: data.group,
      uploadedBytes,
      downloadedBytes,
      ratio: toRatio(data.ratio),
      bufferBytes,
      seedingCount: data.seeding,
      leechingCount: data.leeching,
      seedbonus: toNumber(data.seedbonus),
      hitAndRuns: data.hit_and_runs,
      requiredRatio: null,
      warned: null,
      freeleechTokens: null,
    }
  }

  async fetchRaw(
    baseUrl: string,
    apiToken: string,
    apiPath: string,
    options?: FetchOptions
  ): Promise<DebugApiCall[]> {
    const url = new URL(apiPath, baseUrl)
    const hostname = new URL(baseUrl).hostname

    const headers: Record<string, string> =
      options?.unit3dAuthStyle === "bearer" ? { Authorization: `Bearer ${apiToken}` } : {}

    if (options?.unit3dAuthStyle !== "bearer") {
      url.searchParams.set("api_token", apiToken)
    }

    try {
      const data = await adapterFetch<Record<string, unknown>>(
        url.toString(),
        hostname,
        options,
        headers
      )
      return [{ label: "User Stats", endpoint: apiPath, data, error: null }]
    } catch (err) {
      return [
        {
          label: "User Stats",
          endpoint: apiPath,
          data: null,
          error: err instanceof Error ? err.message : "Request failed",
        },
      ]
    }
  }
}
